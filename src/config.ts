import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CliError, EXIT } from "./exit-codes.js";
import { hasEnvCredentials } from "./secrets.js";

export type EnvName = "prod" | "staging";

export const ENV_DEFAULTS: Record<EnvName, { baseUrl: string }> = {
  prod: { baseUrl: "https://evovoice.io" },
  staging: { baseUrl: "https://team.evovoice.io" },
};

/**
 * cookie: sign in once, send the session cookies, sign in again with the saved
 *         password when the session really expires.
 * basic:  send `Authorization: Basic` on every request; nothing session-shaped
 *         is persisted, so there is nothing to expire.
 */
export type AuthMode = "cookie" | "basic";

export interface AccountRef {
  id: string;
  name: string;
}

export interface EnvProfile {
  baseUrl: string;
  /** Email reported by /auth/status (display). */
  user?: string;
  /** Username typed at login; used to sign in again and for Basic auth. */
  loginUser?: string;
  authMode?: AuthMode;
  cookies?: Record<string, string>;
  /** Accounts this user can access, cached to resolve per-call tenants without an API call. */
  accounts?: AccountRef[];
  accountsFetchedAt?: string;
  accountId?: string;
  accountName?: string;
  accountChangedAt?: string;
  tenantConfirmedAt?: string;
  lastTenantActivityAt?: string;
}

export interface ConfigFile {
  activeEnv: EnvName;
  envs: Partial<Record<EnvName, EnvProfile>>;
  tenantGuardIdleMinutes?: number | null;
}

/**
 * A tenant named explicitly for this invocation (--account-id, --account-name
 * or EVO_VOICE_ACCOUNT). It applies to this process only and is never saved.
 */
export interface PinnedTenant {
  env: EnvName;
  accountId: string;
  accountName: string;
  source: "--account-id" | "--account-name" | "EVO_VOICE_ACCOUNT";
}

export interface ResolvedEnv {
  name: EnvName;
  /** Saved profile, with the pinned tenant overlaid when one is set. Never save this object back. */
  profile: EnvProfile;
  pinned?: PinnedTenant;
}

let pinnedTenant: PinnedTenant | undefined;

export function setPinnedTenant(tenant: PinnedTenant | undefined): void {
  pinnedTenant = tenant;
}

export function getPinnedTenant(): PinnedTenant | undefined {
  return pinnedTenant;
}

export function configDir(): string {
  if (process.env.EVO_VOICE_CONFIG_DIR) return process.env.EVO_VOICE_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "evo-voice");
}

export function cacheDir(): string {
  if (process.env.EVO_VOICE_CACHE_DIR) return process.env.EVO_VOICE_CACHE_DIR;
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".cache");
  return path.join(base, "evo-voice");
}

export function credentialsPath(): string {
  return path.join(configDir(), "credentials.json");
}

export function pendingPath(): string {
  return path.join(cacheDir(), "pending.json");
}

function blankConfig(): ConfigFile {
  return {
    activeEnv: "staging",
    tenantGuardIdleMinutes: 15,
    envs: {
      staging: { baseUrl: ENV_DEFAULTS.staging.baseUrl },
    },
  };
}

export function loadConfig(): ConfigFile {
  const file = credentialsPath();
  if (!fs.existsSync(file)) return blankConfig();
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<ConfigFile>;
    if (!parsed.activeEnv || !parsed.envs) return blankConfig();
    return parsed as ConfigFile;
  } catch (err) {
    throw new CliError(
      EXIT.CONFIG,
      `Failed to read ${file}: ${(err as Error).message}`,
    );
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write to a temp file, then rename over the target, so a concurrent reader
 * never sees a half-written file.
 */
export function writeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows refuses to replace a file another process has open for a moment; retry briefly.
      if (attempt < 20 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        sleepSync(10 + attempt * 5);
        continue;
      }
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

/**
 * Cross-process lock around a read-modify-write of `file`, so concurrent CLI
 * processes (parallel agents behind a gateway) can't lose each other's updates.
 * `fn` must be synchronous.
 */
export function withFileLock<T>(file: string, fn: () => T, opts: { waitMs?: number; staleMs?: number } = {}): T {
  const lock = `${file}.lock`;
  const waitMs = opts.waitMs ?? 10_000;
  const staleMs = opts.staleMs ?? 30_000;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let ageMs: number;
      try {
        ageMs = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        continue; // Released between our open and stat: try again at once.
      }
      if (ageMs > staleMs) {
        fs.rmSync(lock, { force: true }); // Left behind by a crashed process.
        continue;
      }
      if (Date.now() > deadline) {
        throw new CliError(EXIT.CONFIG, `Timed out waiting for ${lock}. If no other evov is running, delete that file.`);
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(lock, { force: true });
  }
}

export function saveConfig(cfg: ConfigFile): string {
  const file = credentialsPath();
  writeFileAtomic(file, JSON.stringify(cfg, null, 2));
  return file;
}

/** Load, change and save credentials.json under the cross-process lock. */
export function updateConfig(mutate: (cfg: ConfigFile) => void): ConfigFile {
  return withFileLock(credentialsPath(), () => {
    const cfg = loadConfig();
    mutate(cfg);
    saveConfig(cfg);
    return cfg;
  });
}

/** The env a command uses when it doesn't pass --env: EVO_VOICE_ENV, else the saved active env. */
export function defaultEnvName(cfg: ConfigFile): EnvName {
  const fromEnv = process.env.EVO_VOICE_ENV?.trim();
  if (fromEnv) {
    if (fromEnv !== "prod" && fromEnv !== "staging") {
      throw new CliError(EXIT.CONFIG, `EVO_VOICE_ENV must be prod or staging, not "${fromEnv}".`);
    }
    return fromEnv;
  }
  return cfg.activeEnv;
}

export function resolveActiveEnv(cfg: ConfigFile, override?: EnvName): ResolvedEnv {
  const name = override ?? defaultEnvName(cfg);
  const stored = cfg.envs[name] ?? { baseUrl: ENV_DEFAULTS[name].baseUrl };
  if (pinnedTenant && pinnedTenant.env === name) {
    return {
      name,
      profile: {
        ...stored,
        accountId: pinnedTenant.accountId,
        accountName: pinnedTenant.accountName,
        accountChangedAt: undefined,
      },
      pinned: pinnedTenant,
    };
  }
  return { name, profile: stored };
}

export function authModeOf(profile: Pick<EnvProfile, "authMode">): AuthMode {
  return profile.authMode ?? "cookie";
}

export function loginUserOf(profile: Pick<EnvProfile, "loginUser" | "user">): string | undefined {
  return profile.loginUser ?? profile.user;
}

/**
 * True when there is something to authenticate with: credentials in the
 * environment for `envName`, saved cookies, or a Basic-mode user.
 */
export function hasCredentials(profile: EnvProfile | undefined, envName?: EnvName): boolean {
  if (envName && hasEnvCredentials(envName)) return true;
  if (!profile) return false;
  if (authModeOf(profile) === "basic") return !!profile.loginUser;
  return !!profile.cookies && Object.keys(profile.cookies).length > 0;
}

export function loginInstruction(env: EnvName): string {
  return `Ask the user to run \`evov auth login --env ${env}\` in their own terminal (it prompts for the password; never pass it through the agent).`;
}

export function requireAuthenticated(env: ResolvedEnv): EnvProfile {
  if (!hasCredentials(env.profile, env.name)) {
    throw new CliError(EXIT.AUTH, `Not signed in to ${env.name}. ${loginInstruction(env.name)}`);
  }
  return env.profile;
}

export function setEnvProfile(cfg: ConfigFile, name: EnvName, profile: EnvProfile): ConfigFile {
  return { ...cfg, envs: { ...cfg.envs, [name]: profile } };
}

export function redactCookies(cookies?: Record<string, string>): string {
  if (!cookies || Object.keys(cookies).length === 0) return "(none)";
  return Object.keys(cookies).map((k) => `${k}=…`).join("; ");
}

export function isProd(env: ResolvedEnv): boolean {
  return env.name === "prod";
}

// Pending action store (phase-1/phase-2 confirmation)

export interface PendingAction {
  token: string;
  env: EnvName;
  baseUrl: string;
  accountId?: string;
  accountName?: string;
  method: "POST" | "PATCH" | "DELETE" | "PUT";
  path: string;
  query?: Record<string, string | number | string[]>;
  body?: unknown;
  precondition?: RequestStateCheck;
  verification?: RequestStateCheck;
  responseFields?: string[];
  /** Send it once: a server error is reported, never retried, because the write may have happened. */
  once?: boolean;
  /** Created with an explicitly pinned tenant; the token itself binds env + account. */
  pinned?: boolean;
  /** EVO_VOICE_APPROVAL at phase 1 (e.g. "ticket:EVO-123"), carried into the audit log. */
  approval?: string;
  action: string;          // e.g. "DELETE /sessions"
  summary: string;         // human-readable
  createdAt: string;
  expiresAt: string;
  consumed?: boolean;
}

export interface RequestStateCheck {
  method: "GET";
  path: string;
  query?: Record<string, string | number | string[]>;
  fields?: string[];
  expectedHash: string;
  description: string;
}

interface PendingFile {
  actions: Record<string, PendingAction>;
}

function loadPending(): PendingFile {
  const file = pendingPath();
  if (!fs.existsSync(file)) return { actions: {} };
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as PendingFile;
  } catch {
    return { actions: {} };
  }
}

function savePending(p: PendingFile): void {
  writeFileAtomic(pendingPath(), JSON.stringify(p, null, 2));
}

function updatePending<T>(fn: (p: PendingFile) => T): T {
  return withFileLock(pendingPath(), () => {
    const p = loadPending();
    const result = fn(p);
    savePending(p);
    return result;
  });
}

export function recordPending(action: PendingAction): void {
  updatePending((p) => {
    gcPending(p);
    p.actions[action.token] = action;
  });
}

function checkUsable(token: string, a: PendingAction | undefined): PendingAction {
  if (!a) throw new CliError(EXIT.CONFIRM_TOKEN_INVALID, `Unknown confirm token "${token}". Re-run the original command to get a fresh token. (This is not a login problem.)`);
  if (a.consumed) throw new CliError(EXIT.CONFIRM_TOKEN_INVALID, `Confirm token "${token}" was already used. Re-run the original command for a fresh token. (This is not a login problem.)`);
  if (new Date(a.expiresAt).getTime() < Date.now()) {
    throw new CliError(EXIT.CONFIRM_TOKEN_INVALID, `Confirm token "${token}" expired (5-minute limit). Re-run the original command for a fresh token. (This is not a login problem.)`);
  }
  return a;
}

export function getPending(token: string): PendingAction {
  return checkUsable(token, loadPending().actions[token]);
}

/**
 * Atomically checks a token is still usable and marks it used. Two processes
 * confirming the same token at once can't both get it.
 */
export function claimPending(token: string): PendingAction {
  return updatePending((p) => {
    const action = checkUsable(token, p.actions[token]);
    action.consumed = true;
    return action;
  });
}

export function consumePending(token: string): void {
  updatePending((p) => {
    if (p.actions[token]) p.actions[token].consumed = true;
  });
}

function gcPending(p: PendingFile): void {
  const now = Date.now();
  for (const [tok, a] of Object.entries(p.actions)) {
    const exp = new Date(a.expiresAt).getTime();
    // Drop anything more than an hour past expiry to keep the file small
    if (exp + 3600_000 < now) delete p.actions[tok];
  }
}
