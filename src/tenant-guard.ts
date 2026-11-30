import { Command } from "commander";

import { resolvePinnedTenant } from "./accounts.js";
import {
  authModeOf,
  defaultEnvName,
  hasCredentials,
  loadConfig,
  requireAuthenticated,
  resolveActiveEnv,
  setPinnedTenant,
  updateConfig,
  type ConfigFile,
  type EnvName,
  type EnvProfile,
  type ResolvedEnv,
} from "./config.js";
import { CliError, EXIT } from "./exit-codes.js";
import { emit, type GlobalFlags } from "./output.js";
import { isContextLocked, policySummary, requiresPinnedTenant } from "./policy.js";

export const DEFAULT_TENANT_IDLE_MINUTES = 15;

export interface TenantGuardStatus {
  enabled: boolean;
  idleMinutes: number | null;
  env: EnvName;
  accountId?: string;
  accountName?: string;
  tenantConfirmedAt?: string;
  lastTenantActivityAt?: string;
  idleForMinutes?: number;
  confirmationRequired: boolean;
  reason?: "never-confirmed" | "idle" | "pending-account-mismatch";
  /** Set when this call names its tenant explicitly; the idle guard does not apply. */
  pinnedBy?: string;
}

export function effectiveTenantIdleMinutes(cfg: ConfigFile): number | null {
  const override = process.env.EVO_VOICE_TENANT_IDLE_MINUTES;
  if (override !== undefined && override.trim() !== "") {
    if (["off", "disabled", "0"].includes(override.trim().toLowerCase())) return null;
    const value = Number(override);
    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      throw new CliError(EXIT.CONFIG, "EVO_VOICE_TENANT_IDLE_MINUTES must be 1..1440, 0, or off.");
    }
    return value;
  }
  return cfg.tenantGuardIdleMinutes === undefined ? DEFAULT_TENANT_IDLE_MINUTES : cfg.tenantGuardIdleMinutes;
}

export function tenantGuardStatus(
  cfg: ConfigFile,
  envName: EnvName,
  profile: EnvProfile,
  now = Date.now(),
): TenantGuardStatus {
  const idleMinutes = effectiveTenantIdleMinutes(cfg);
  const base = {
    enabled: idleMinutes !== null,
    idleMinutes,
    env: envName,
    accountId: profile.accountId,
    accountName: profile.accountName,
    tenantConfirmedAt: profile.tenantConfirmedAt,
    lastTenantActivityAt: profile.lastTenantActivityAt,
  };
  if (idleMinutes === null || !profile.accountId) return { ...base, confirmationRequired: false };
  if (!profile.tenantConfirmedAt || !profile.lastTenantActivityAt) {
    return { ...base, confirmationRequired: true, reason: "never-confirmed" };
  }
  const activityTime = new Date(profile.lastTenantActivityAt).getTime();
  const idleForMinutes = Number.isFinite(activityTime) ? Math.max(0, (now - activityTime) / 60_000) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(activityTime) || idleForMinutes >= idleMinutes) {
    return { ...base, idleForMinutes, confirmationRequired: true, reason: "idle" };
  }
  return { ...base, idleForMinutes, confirmationRequired: false };
}

export function configureTenantGuard(value: number | null): { idleMinutes: number | null; enabled: boolean } {
  if (value !== null && (!Number.isInteger(value) || value < 1 || value > 1440)) {
    throw new CliError(EXIT.USAGE, "Tenant idle timeout must be an integer from 1 to 1440 minutes, or off.");
  }
  updateConfig((cfg) => {
    cfg.tenantGuardIdleMinutes = value;
  });
  return { idleMinutes: value, enabled: value !== null };
}

export function confirmTenantContext(
  envOverride: EnvName | undefined,
  nameOrId: string,
): TenantGuardStatus {
  const cfg = loadConfig();
  const name = envOverride ?? defaultEnvName(cfg);
  // The saved profile, never a pinned overlay: confirmation is about the saved active tenant.
  const env: ResolvedEnv = { name, profile: cfg.envs[name] ?? resolveActiveEnv(cfg, name).profile };
  const profile = requireAuthenticated(env);
  if (!profile.accountId || !profile.accountName) {
    throw new CliError(EXIT.USAGE, "No active tenant is selected. Run `evov account list` and `evov account use <nameOrId>` first.");
  }
  const matches = nameOrId === profile.accountId || nameOrId.trim().toLowerCase() === profile.accountName.trim().toLowerCase();
  if (!matches) {
    throw new CliError(
      EXIT.USAGE,
      `"${nameOrId}" does not match the active tenant ${profile.accountName} (${profile.accountId}). ` +
      "Run `evov account use <nameOrId>` first if you intend to switch.",
    );
  }
  const now = new Date().toISOString();
  const saved = updateConfig((latest) => {
    const current = latest.envs[env.name];
    if (current) latest.envs[env.name] = { ...current, tenantConfirmedAt: now, lastTenantActivityAt: now };
  });
  return tenantGuardStatus(saved, env.name, saved.envs[env.name] ?? profile);
}

/**
 * Runs before every command.
 *
 * A tenant named on the call itself (--account-id, --account-name or
 * EVO_VOICE_ACCOUNT) is explicit, so it is not stale: it skips the idle
 * confirmation, applies to this process only, and leaves the saved active
 * tenant and its activity clock alone. That is what lets a delegated agent
 * work in a pre-chosen tenant without stopping to ask, and lets parallel
 * agents work in different tenants without overwriting each other.
 *
 * Without one, the command uses the saved active tenant, which must be
 * confirmed and inside its idle window.
 */
export async function enforceTenantGuard(command: Command): Promise<void> {
  setPinnedTenant(undefined);
  enforceContextLock(command);
  const exempt = isTenantGuardExempt(command);
  if (exempt && !acceptsPinnedTenant(command)) return;

  const globals = command.optsWithGlobals<GlobalFlags>();
  const pinned = await resolvePinnedTenant(globals);
  if (pinned) {
    setPinnedTenant(pinned);
    return;
  }
  if (exempt) return;
  if (requiresPinnedTenant()) {
    // Unattended (gateway) use: nobody is there to answer a tenant confirmation.
    throw new CliError(
      EXIT.USAGE,
      "This process requires every command to name its tenant (EVO_VOICE_REQUIRE_TENANT). " +
        "Pass --account-name \"<tenant>\" or --account-id <id>, or set EVO_VOICE_ACCOUNT.",
    );
  }

  const cfg = loadConfig();
  const env = resolveActiveEnv(cfg, globals.env as EnvName | undefined);
  const profile = requireAuthenticated(env);
  const status = tenantGuardStatus(cfg, env.name, profile);
  if (status.confirmationRequired) requireTenantConfirmation(status, globals);
  touchTenantActivity(env.name);
}

export function enforcePendingTenantGuard(
  envName: EnvName,
  expectedAccountId: string | undefined,
  globals: GlobalFlags,
  pinned = false,
): void {
  // A token created under a pinned tenant already binds env + account, and a
  // human confirmed its summary, which names that tenant.
  if (pinned) return;
  const cfg = loadConfig();
  const env = resolveActiveEnv(cfg, envName);
  const profile = requireAuthenticated(env);
  if (expectedAccountId && profile.accountId !== expectedAccountId && effectiveTenantIdleMinutes(cfg) !== null) {
    requireTenantConfirmation({
      ...tenantGuardStatus(cfg, env.name, profile),
      accountId: expectedAccountId,
      accountName: undefined,
      confirmationRequired: true,
      reason: "pending-account-mismatch",
    }, globals, "The pending write belongs to a different tenant. Switch to that tenant and reconfirm before executing it.");
  }
  const status = tenantGuardStatus(cfg, env.name, profile);
  if (status.confirmationRequired) requireTenantConfirmation(status, globals);
  touchTenantActivity(env.name);
}

const LOCKED_COMMANDS = new Set(["env use", "account use", "account confirm", "account guard", "auth login", "auth logout"]);

/**
 * EVO_VOICE_LOCK: the gateway fixed this process's env (EVO_VOICE_ENV) and,
 * optionally, its tenant (EVO_VOICE_ACCOUNT, checked in resolvePinnedTenant).
 * Refuse --env overrides and the commands that change saved context.
 */
function enforceContextLock(command: Command): void {
  if (!isContextLocked()) return;
  const lockedEnv = process.env.EVO_VOICE_ENV?.trim();
  if (!lockedEnv) {
    throw new CliError(EXIT.CONFIG, "EVO_VOICE_LOCK needs EVO_VOICE_ENV (prod or staging) to say which env to lock to.");
  }
  const key = commandPath(command).slice(0, 2).join(" ");
  if (LOCKED_COMMANDS.has(key)) {
    throw new CliError(EXIT.USAGE, `\`evov ${key}\` is disabled: this process's env and tenant are locked (EVO_VOICE_LOCK).`);
  }
  const globals = command.optsWithGlobals<GlobalFlags>();
  if (globals.env && globals.env !== lockedEnv) {
    throw new CliError(EXIT.USAGE, `This process is locked to ${lockedEnv} (EVO_VOICE_LOCK); --env ${globals.env} refused.`);
  }
}

/** whoami is guard-exempt but should show what a pinned tenant resolves to. */
function acceptsPinnedTenant(command: Command): boolean {
  const names = commandPath(command);
  return names[0] === "whoami" || (names[0] === "auth" && names[1] === "whoami");
}

/** Shared payload for `evov whoami` and `evov auth whoami`. */
export function whoamiPayload(cfg: ConfigFile, env: ResolvedEnv): Record<string, unknown> {
  const guard: TenantGuardStatus = env.pinned
    ? {
        enabled: effectiveTenantIdleMinutes(cfg) !== null,
        idleMinutes: effectiveTenantIdleMinutes(cfg),
        env: env.name,
        accountId: env.pinned.accountId,
        accountName: env.pinned.accountName,
        confirmationRequired: false,
        pinnedBy: env.pinned.source,
      }
    : tenantGuardStatus(cfg, env.name, env.profile);
  return {
    env: env.name,
    baseUrl: env.profile.baseUrl,
    user: env.profile.user ?? null,
    authMode: authModeOf(env.profile),
    accountId: env.profile.accountId ?? null,
    accountName: env.profile.accountName ?? null,
    pinnedBy: env.pinned?.source ?? null,
    accountChangedAt: env.profile.accountChangedAt ?? null,
    authenticated: hasCredentials(env.profile, env.name),
    tenantGuard: guard,
    policy: policySummary(),
  };
}

export function isTenantGuardExempt(command: Command): boolean {
  const names = commandPath(command);
  const root = names[0];
  const sub = names[1];
  if (["auth", "env", "whoami", "schema", "exit-codes"].includes(root)) return true;
  if (root === "confirm") return true; // Checked against the pending action's own env/account in confirm.ts.
  if (root === "account" && ["list", "use", "confirm", "guard"].includes(sub)) return true;
  if (root === "flow" && ["logic", "validate"].includes(sub) && !!command.opts().file) return true;
  if (root === "flow" && sub === "diff" && !!command.opts().leftFile && !!command.opts().rightFile) return true;
  if (root === "flow" && sub === "blueprint" && ["list", "add", "show", "remove"].includes(names[2])) return true;
  return false;
}

function commandPath(command: Command): string[] {
  const values: string[] = [];
  let current: Command | null = command;
  while (current?.parent) {
    values.unshift(current.name());
    current = current.parent;
  }
  return values;
}

function touchTenantActivity(envName: EnvName): void {
  updateConfig((cfg) => {
    const profile: EnvProfile | undefined = cfg.envs[envName];
    if (profile) cfg.envs[envName] = { ...profile, lastTenantActivityAt: new Date().toISOString() };
  });
}

function requireTenantConfirmation(status: TenantGuardStatus, globals: GlobalFlags, detail?: string): never {
  const idle = status.idleForMinutes === undefined || !Number.isFinite(status.idleForMinutes)
    ? undefined
    : Math.floor(status.idleForMinutes);
  const account = status.accountName
    ? { id: status.accountId, name: status.accountName }
    : status.accountId ? { id: status.accountId } : null;
  emit({
    requiresTenantConfirmation: true,
    env: status.env,
    account,
    idleMinutes: status.idleMinutes,
    idleForMinutes: idle,
    lastTenantActivityAt: status.lastTenantActivityAt,
    reason: status.reason,
    instruction: "Ask the user which tenant they intend, wait for their reply, then run `evov account confirm <exact-name-or-id>`.",
    delegatedInstruction: "If your task already names its tenant, do not ask: re-run the command with --account-name \"<that tenant>\" (or --account-id).",
  }, { ...globals, out: undefined, plain: false, select: undefined }); // --select is for the command's result, not this reply
  if (!globals.quiet) {
    process.stderr.write(
      `${detail ? `${detail}\n` : ""}` +
      `Tenant confirmation required for ${status.accountName ?? status.accountId ?? "the active tenant"}.\n` +
      "Ask the user to confirm the intended tenant, then run:\n" +
      `    evov account confirm "${status.accountName ?? status.accountId ?? "<nameOrId>"}"\n` +
      "If the task already names its tenant, re-run with --account-name \"<tenant>\" instead of asking.\n",
    );
  }
  throw new CliError(EXIT.TENANT_CONFIRMATION_REQUIRED, "");
}
