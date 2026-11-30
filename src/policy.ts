import { CliError, EXIT } from "./exit-codes.js";

/**
 * Process-wide switches for unattended use (an agent gateway). Each is an
 * environment variable the gateway sets per agent; none is stored in config.
 *
 *   EVO_VOICE_READ_ONLY=1       refuse every write request (exit 15)
 *   EVO_VOICE_REQUIRE_TENANT=1  every account-scoped command must name its tenant
 *   EVO_VOICE_LOCK=1            EVO_VOICE_ENV (required) and EVO_VOICE_ACCOUNT (if set)
 *                               can't be overridden, and context commands are refused
 *   EVO_VOICE_APPROVAL=<ref>    recorded with every write in the audit log
 */

function flag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return !!value && ["1", "true", "yes", "on"].includes(value);
}

export function isReadOnly(): boolean {
  return flag("EVO_VOICE_READ_ONLY");
}

export function requiresPinnedTenant(): boolean {
  return flag("EVO_VOICE_REQUIRE_TENANT");
}

export function isContextLocked(): boolean {
  return flag("EVO_VOICE_LOCK");
}

export function approvalRef(): string | undefined {
  const value = process.env.EVO_VOICE_APPROVAL?.trim();
  return value ? value : undefined;
}

export function lockedAccountRequest(): string | undefined {
  if (!isContextLocked()) return undefined;
  const value = process.env.EVO_VOICE_ACCOUNT?.trim();
  return value ? value : undefined;
}

/** Throws before anything is sent or a confirm token is created. */
export function assertWritable(what: string): void {
  if (!isReadOnly()) return;
  throw new CliError(
    EXIT.READ_ONLY,
    `Read-only mode (EVO_VOICE_READ_ONLY): refused ${what}. Nothing was sent. ` +
      "Describe the change instead (for example in a ticket); `--dry-run` shows the exact request.",
  );
}

export function policySummary(): Record<string, unknown> {
  return {
    readOnly: isReadOnly(),
    requireTenant: requiresPinnedTenant(),
    locked: isContextLocked(),
    lockedEnv: isContextLocked() ? process.env.EVO_VOICE_ENV?.trim() || null : null,
    lockedAccount: lockedAccountRequest() ?? null,
    approval: approvalRef() ?? null,
  };
}
