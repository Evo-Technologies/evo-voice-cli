import fs from "node:fs";
import readline from "node:readline";
import { Command, Option } from "commander";

import { describeNoMatch, findAccounts, saveAccountsCache } from "../accounts.js";
import { AuthSession, sessionFor } from "../auth-session.js";
import {
  ENV_DEFAULTS,
  authModeOf,
  credentialsPath,
  hasCredentials,
  loadConfig,
  loginInstruction,
  loginUserOf,
  redactCookies,
  resolveActiveEnv,
  defaultEnvName,
  updateConfig,
  type AccountRef,
  type AuthMode,
  type EnvName,
  type EnvProfile,
} from "../config.js";
import { CliError, EXIT } from "../exit-codes.js";
import { addGlobalFlags } from "../global-flags.js";
import { accountsFromStatus, basicSignIn, getAuthStatus, postCredentials, type AuthStatusResponse } from "../http.js";
import { emit, type GlobalFlags } from "../output.js";
import { passwordStore } from "../secrets.js";
import { whoamiPayload } from "../tenant-guard.js";

interface LoginOpts {
  user?: string;
  password?: string;
  mode?: AuthMode;
  savePassword?: boolean;
}

type TenantFields = Pick<
  EnvProfile,
  "accountId" | "accountName" | "accountChangedAt" | "tenantConfirmedAt" | "lastTenantActivityAt"
>;

export function buildAuthCommand(): Command {
  const cmd = new Command("auth").description("Sign in to Evo Voice (cookie or Basic auth; password kept in the OS credential store)");

  addGlobalFlags(cmd.command("login"))
    .description(
      "Sign in to an env (prod|staging). Saves the password in the OS credential store so expired sessions renew themselves. " +
        "Never requires picking a tenant: keeps the previous one, or none.",
    )
    .option("--user <email>", "Email address / username (default: the user saved for this env)")
    .option("--password <pw>", "Password. Prefer the prompt or `-` (stdin): a flag value lands in shell history and process lists")
    .addOption(
      new Option("--mode <mode>", "cookie: session cookies, renewed automatically (default). basic: Basic auth header on every request")
        .choices(["cookie", "basic"]),
    )
    .option("--no-save-password", "Don't save the password; expired sessions then need a manual login")
    .action(async (opts: LoginOpts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags & LoginOpts>();
      const cfg = loadConfig();
      const envName = (globals.env as EnvName | undefined) ?? defaultEnvName(cfg);
      assertEnvName(envName);
      const existing = cfg.envs[envName];
      const baseUrl = ENV_DEFAULTS[envName].baseUrl;
      const mode: AuthMode = opts.mode ?? (existing ? authModeOf(existing) : "cookie");

      const store = passwordStore();
      const wantSave = opts.savePassword !== false;
      const canSave = wantSave && store.available();
      if (mode === "basic" && !canSave && !process.env.EVO_VOICE_PASSWORD) {
        throw new CliError(
          EXIT.CONFIG,
          "Basic mode sends the password with every request, so it has to be stored, but " +
            (wantSave ? "the OS credential store is not available here" : "--no-save-password was given") +
            ". Set EVO_VOICE_PASSWORD for this environment, or use --mode cookie.",
        );
      }

      const user = await resolveUser(opts.user, existing ? loginUserOf(existing) : undefined, !!globals.noInput);
      const password = await resolvePassword(opts.password, !!globals.noInput);

      const cookies = mode === "basic"
        ? await basicSignIn(baseUrl, user, password)
        : await postCredentials(baseUrl, user, password);
      if (mode === "cookie" && !cookies["ss-id"] && !cookies["ss-pid"]) {
        throw new CliError(EXIT.AUTH, "Login did not return ss-id/ss-pid cookies. Check credentials.");
      }

      const auth = new AuthSession({
        env: envName, baseUrl, mode, loginUser: user, cookies, password, persist: false, quiet: true,
        sessionOpen: mode === "basic",
      });
      const status = await getAuthStatus(baseUrl, auth);
      if (!status.isAuthenticated) {
        throw new CliError(EXIT.AUTH, "Login appeared to succeed but /auth/status reports unauthenticated.");
      }
      const accounts = accountsFromStatus(status);
      const now = new Date().toISOString();
      const { tenant, source } = chooseTenant(accounts, existing, globals, now);

      let passwordSaved = false;
      if (canSave) {
        try {
          store.set(envName, user, password);
          passwordSaved = true;
        } catch {
          passwordSaved = false;
        }
      } else if (!wantSave) {
        store.remove(envName, user);
      }
      const previousUser = existing ? loginUserOf(existing) : undefined;
      if (previousUser && previousUser.toLowerCase() !== user.toLowerCase()) store.remove(envName, previousUser);
      if (mode === "basic" && !passwordSaved && !process.env.EVO_VOICE_PASSWORD) {
        throw new CliError(EXIT.CONFIG, "Could not save the password in the OS credential store, which Basic mode needs. Use --mode cookie or set EVO_VOICE_PASSWORD.");
      }

      const profile: EnvProfile = {
        ...(existing ?? {}),
        baseUrl,
        user: status.emailAddress ?? user,
        loginUser: user,
        authMode: mode,
        accounts,
        accountsFetchedAt: now,
        ...tenant,
      };
      if (mode === "cookie") profile.cookies = auth.cookies;
      else delete profile.cookies;
      updateConfig((latest) => {
        latest.envs[envName] = profile;
      });

      emit({
        authenticated: true,
        env: envName,
        baseUrl,
        user: profile.user,
        authMode: mode,
        passwordSaved,
        account: tenant.accountId ? { id: tenant.accountId, name: tenant.accountName } : null,
        tenantSource: source,
        accountCount: accounts.length,
        next: loginNextStep(source, tenant, accounts.length, mode, passwordSaved),
        path: credentialsPath(),
      }, globals);
    });

  addGlobalFlags(cmd.command("status"))
    .description("Verify the session works (renewing it with the saved password if it expired)")
    .action(async (_opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const cfg = loadConfig();
      const env = resolveActiveEnv(cfg, globals.env as EnvName | undefined);
      const profile = env.profile;
      const mode = authModeOf(profile);
      const loginUser = loginUserOf(profile);
      const passwordSaved = loginUser ? passwordStore().get(env.name, loginUser) !== undefined : false;

      if (!hasCredentials(profile, env.name)) {
        emit({
          authenticated: false,
          env: env.name,
          baseUrl: profile.baseUrl,
          authMode: mode,
          passwordSaved,
          error: `Not signed in to ${env.name}. ${loginInstruction(env.name)}`,
        }, globals);
        throw new CliError(EXIT.AUTH, "");
      }

      const auth = sessionFor(env, globals);
      let status: AuthStatusResponse | undefined;
      let error: string | undefined;
      try {
        status = await getAuthStatus(profile.baseUrl, auth);
        if (!status.isAuthenticated) error = `Session is not valid. ${loginInstruction(env.name)}`;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const ok = !error;
      if (ok && status) saveAccountsCache(env.name, accountsFromStatus(status));

      emit({
        authenticated: ok,
        env: env.name,
        baseUrl: profile.baseUrl,
        user: profile.user,
        authMode: mode,
        passwordSaved,
        passwordFromEnv: !!process.env.EVO_VOICE_PASSWORD,
        renewed: auth.wasRenewed,
        accountId: profile.accountId ?? null,
        accountName: profile.accountName ?? null,
        accountCount: status?.accountIds?.length ?? null,
        ...(mode === "cookie" ? { cookies: redactCookies(auth.cookies) } : {}),
        ...(error ? { error } : {}),
      }, globals);
      if (!ok) throw new CliError(EXIT.AUTH, "");
    });

  addGlobalFlags(cmd.command("whoami"))
    .description("Print the active env + tenant + user (no API call unless a tenant is pinned). Run this often.")
    .action((_opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const cfg = loadConfig();
      emit(whoamiPayload(cfg, resolveActiveEnv(cfg, globals.env as EnvName | undefined)), globals);
    });

  addGlobalFlags(cmd.command("logout"))
    .description("Clear stored cookies and the saved password for an env (default: active env)")
    .action((_opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const envName = (globals.env as EnvName | undefined) ?? defaultEnvName(loadConfig());
      assertEnvName(envName);

      let passwordRemoved = false;
      updateConfig((cfg) => {
        const prof = cfg.envs[envName];
        const loginUser = prof ? loginUserOf(prof) : undefined;
        passwordRemoved = loginUser ? passwordStore().remove(envName, loginUser) : false;
        const newProf: EnvProfile = { ...(prof ?? { baseUrl: ENV_DEFAULTS[envName].baseUrl }) };
        delete newProf.cookies;
        delete newProf.loginUser; // Basic mode counts as signed in while loginUser is set.
        cfg.envs[envName] = newProf;
      });

      emit({ loggedOut: true, env: envName, passwordRemoved }, globals);
    });

  return cmd;
}

/**
 * Tenant after login: an explicit --account-name/--account-id, else the
 * previous active tenant if this user can still access it, else the only
 * account, else none. Never fails because several accounts are accessible;
 * tenants are picked per command or with `evov account use`.
 */
function chooseTenant(
  accounts: AccountRef[],
  existing: EnvProfile | undefined,
  globals: GlobalFlags,
  now: string,
): { tenant: TenantFields; source: "flag" | "kept" | "only-account" | "none" } {
  const requested = globals.accountId
    ? { by: "id" as const, value: globals.accountId }
    : globals.accountName
      ? { by: "name" as const, value: globals.accountName }
      : undefined;
  if (requested) {
    const matches = findAccounts(accounts, requested);
    if (matches.length === 0) throw new CliError(EXIT.USAGE, describeNoMatch(accounts, requested.value));
    if (matches.length > 1) {
      throw new CliError(
        EXIT.USAGE,
        `"${requested.value}" matches ${matches.length} accounts; use --account-id:\n` +
          matches.map((a) => `  - ${a.name}  (${a.id})`).join("\n"),
      );
    }
    const pick = matches[0];
    return {
      tenant: { accountId: pick.id, accountName: pick.name, accountChangedAt: now, tenantConfirmedAt: now, lastTenantActivityAt: now },
      source: "flag",
    };
  }
  const previous = existing?.accountId ? accounts.find((a) => a.id === existing.accountId) : undefined;
  if (previous && existing) {
    return {
      tenant: {
        accountId: previous.id,
        accountName: previous.name,
        accountChangedAt: existing.accountChangedAt,
        tenantConfirmedAt: existing.tenantConfirmedAt,
        lastTenantActivityAt: existing.lastTenantActivityAt,
      },
      source: "kept",
    };
  }
  if (accounts.length === 1) {
    const only = accounts[0];
    return {
      tenant: { accountId: only.id, accountName: only.name, accountChangedAt: now, tenantConfirmedAt: now, lastTenantActivityAt: now },
      source: "only-account",
    };
  }
  return {
    tenant: { accountId: undefined, accountName: undefined, accountChangedAt: undefined, tenantConfirmedAt: undefined, lastTenantActivityAt: undefined },
    source: "none",
  };
}

function loginNextStep(
  source: "flag" | "kept" | "only-account" | "none",
  tenant: TenantFields,
  accountCount: number,
  mode: AuthMode,
  passwordSaved: boolean,
): string {
  const parts: string[] = [];
  if (source === "none") {
    parts.push(
      `No active tenant selected (${accountCount} accessible). Pass --account-name "<name>" on each command, ` +
        "or run `evov account use \"<name>\"` to set one.",
    );
  } else if (source === "kept") {
    parts.push(`Kept the previous active tenant ${tenant.accountName}.`);
  }
  if (mode === "cookie" && !passwordSaved) {
    parts.push("Password not saved: when this session expires you will need to run `evov auth login` again.");
  }
  return parts.join(" ") || "Ready.";
}

function assertEnvName(name: string): asserts name is EnvName {
  if (name !== "prod" && name !== "staging") {
    throw new CliError(EXIT.USAGE, `Unknown env "${name}". Valid: prod, staging.`);
  }
}

async function resolveUser(flag: string | undefined, saved: string | undefined, noInput: boolean): Promise<string> {
  if (flag && flag.trim().length > 0) return flag.trim();
  if (process.env.EVO_VOICE_USER) return process.env.EVO_VOICE_USER;
  if (noInput || !process.stdin.isTTY) {
    if (saved) return saved;
    throw new CliError(EXIT.USAGE, noInput
      ? "No --user provided and --no-input set"
      : "No --user provided; stdin is not a TTY for prompting");
  }
  const answer = await promptLine(saved ? `Email / username [${saved}]: ` : "Email / username: ");
  if (answer) return answer;
  if (saved) return saved;
  throw new CliError(EXIT.USAGE, "A username is required");
}

async function resolvePassword(flag: string | undefined, noInput: boolean): Promise<string> {
  if (flag === "-") {
    const buf = fs.readFileSync(0, "utf8").trim();
    if (buf.length === 0) throw new CliError(EXIT.USAGE, "Empty password on stdin");
    return buf;
  }
  if (flag && flag.length > 0) return flag;
  if (process.env.EVO_VOICE_PASSWORD) return process.env.EVO_VOICE_PASSWORD;
  if (noInput) throw new CliError(EXIT.USAGE, "No --password provided and --no-input set");
  if (!process.stdin.isTTY) {
    throw new CliError(
      EXIT.USAGE,
      "No password provided and stdin is not a TTY. Run `evov auth login` in a normal terminal window so it can prompt.",
    );
  }
  return promptLineHidden("Password: ");
}

function promptLine(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(prompt, (a) => { rl.close(); resolve(a.trim()); });
  });
}

function promptLineHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    const origRaw = stdin.isRaw ?? false;
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          stdin.removeListener("data", onData);
          if (typeof stdin.setRawMode === "function") stdin.setRawMode(origRaw);
          stdin.pause();
          process.stderr.write("\n");
          resolve(buf);
          return;
        } else if (c === "\u0003") {
          process.exit(EXIT.USAGE);
        } else if (c === "\u007f" || c === "\b") {
          buf = buf.slice(0, -1);
        } else {
          buf += c;
        }
      }
    };
    stdin.on("data", onData);
  });
}
