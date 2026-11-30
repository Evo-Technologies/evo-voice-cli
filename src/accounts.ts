import { requireSession } from "./auth-session.js";
import {
  loadConfig,
  requireAuthenticated,
  resolveActiveEnv,
  updateConfig,
  type AccountRef,
  type EnvName,
  type EnvProfile,
  type PinnedTenant,
} from "./config.js";
import { CliError, EXIT } from "./exit-codes.js";
import { accountsFromStatus, getAuthStatus } from "./http.js";
import type { GlobalFlags } from "./output.js";
import { lockedAccountRequest } from "./policy.js";

/** Cached account lists older than this are refetched before resolving a tenant. */
const ACCOUNT_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;

export function cachedAccounts(profile: EnvProfile, now = Date.now()): AccountRef[] | undefined {
  if (!profile.accounts || !profile.accountsFetchedAt) return undefined;
  const age = now - new Date(profile.accountsFetchedAt).getTime();
  if (!Number.isFinite(age) || age < 0 || age > ACCOUNT_CACHE_MAX_AGE_MS) return undefined;
  return profile.accounts;
}

export function saveAccountsCache(envName: EnvName, accounts: AccountRef[]): void {
  updateConfig((cfg) => {
    const profile = cfg.envs[envName];
    if (!profile) return;
    cfg.envs[envName] = { ...profile, accounts, accountsFetchedAt: new Date().toISOString() };
  });
}

/** Fetches the accounts this user can access (renewing the session if needed) and refreshes the cache. */
export async function refreshAccounts(envName: EnvName, flags: { quiet?: boolean } = {}): Promise<AccountRef[]> {
  const env = resolveActiveEnv(loadConfig(), envName);
  const { auth, baseUrl } = requireSession(env, flags);
  const status = await getAuthStatus(baseUrl, auth);
  if (!status.isAuthenticated) {
    throw new CliError(EXIT.AUTH, `The ${auth.describe()} is not signed in.`);
  }
  const accounts = accountsFromStatus(status);
  saveAccountsCache(envName, accounts);
  return accounts;
}

type AccountQuery = { by: "id" | "name" | "either"; value: string };

export function findAccounts(accounts: AccountRef[], query: AccountQuery): AccountRef[] {
  const value = query.value.trim();
  if (query.by !== "name") {
    const byId = accounts.filter((a) => a.id === value);
    if (byId.length > 0 || query.by === "id") return byId;
  }
  const lowered = value.toLowerCase();
  return accounts.filter((a) => a.name.trim().toLowerCase() === lowered);
}

export function describeNoMatch(accounts: AccountRef[], value: string): string {
  const lowered = value.trim().toLowerCase();
  const close = accounts.filter((a) => a.name.toLowerCase().includes(lowered)).slice(0, 8);
  const hint = close.length > 0
    ? `Close matches:\n${close.map((a) => `  - ${a.name}  (${a.id})`).join("\n")}`
    : `Run \`evov account list\` to see the ${accounts.length} accessible account(s).`;
  return `"${value}" is not one of this user's accessible accounts. ${hint}`;
}

function requestedTenant(globals: GlobalFlags):
  | { query: AccountQuery; source: PinnedTenant["source"] }
  | undefined {
  if (globals.accountId) return { query: { by: "id", value: globals.accountId }, source: "--account-id" };
  if (globals.accountName) return { query: { by: "name", value: globals.accountName }, source: "--account-name" };
  const fromEnv = process.env.EVO_VOICE_ACCOUNT?.trim();
  if (fromEnv) return { query: { by: "either", value: fromEnv }, source: "EVO_VOICE_ACCOUNT" };
  return undefined;
}

/** Resolves one tenant query against the cached account list, refetching once on a miss. */
async function resolveTenantQuery(
  envName: EnvName,
  query: AccountQuery,
  source: PinnedTenant["source"],
  flags: { quiet?: boolean } = {},
): Promise<PinnedTenant> {
  const env = resolveActiveEnv(loadConfig(), envName);
  requireAuthenticated(env);
  let accounts = cachedAccounts(env.profile);
  let matches = accounts ? findAccounts(accounts, query) : [];
  if (matches.length === 0) {
    accounts = await refreshAccounts(env.name, flags);
    matches = findAccounts(accounts, query);
  }
  if (matches.length === 0) {
    throw new CliError(EXIT.USAGE, describeNoMatch(accounts ?? [], query.value));
  }
  if (matches.length > 1) {
    throw new CliError(
      EXIT.USAGE,
      `"${query.value}" matches ${matches.length} accounts; pass --account-id instead:\n` +
        matches.map((a) => `  - ${a.name}  (${a.id})`).join("\n"),
    );
  }
  return { env: env.name, accountId: matches[0].id, accountName: matches[0].name, source };
}

/** The tenant a locked process (EVO_VOICE_LOCK + EVO_VOICE_ACCOUNT) is confined to, if any. */
export async function resolveLockedTenant(envName: EnvName, flags: { quiet?: boolean } = {}): Promise<PinnedTenant | undefined> {
  const value = lockedAccountRequest();
  if (!value) return undefined;
  return resolveTenantQuery(envName, { by: "either", value }, "EVO_VOICE_ACCOUNT", flags);
}

/**
 * Resolves a tenant named explicitly for this call (--account-id,
 * --account-name, or EVO_VOICE_ACCOUNT) against the user's accessible
 * accounts. Under EVO_VOICE_LOCK, a flag naming a different tenant than
 * EVO_VOICE_ACCOUNT is refused.
 */
export async function resolvePinnedTenant(globals: GlobalFlags): Promise<PinnedTenant | undefined> {
  const requested = requestedTenant(globals);
  if (!requested) return undefined;
  const envName = resolveActiveEnv(loadConfig(), globals.env as EnvName | undefined).name;
  const tenant = await resolveTenantQuery(envName, requested.query, requested.source, globals);

  if (globals.accountId && globals.accountName && tenant.accountName.trim().toLowerCase() !== globals.accountName.trim().toLowerCase()) {
    throw new CliError(
      EXIT.USAGE,
      `--account-id ${globals.accountId} is "${tenant.accountName}", which does not match --account-name "${globals.accountName}".`,
    );
  }

  if (requested.source !== "EVO_VOICE_ACCOUNT") {
    const locked = await resolveLockedTenant(envName, globals);
    if (locked && locked.accountId !== tenant.accountId) {
      throw new CliError(
        EXIT.USAGE,
        `This process is locked to tenant ${locked.accountName} (EVO_VOICE_LOCK); ${requested.source} names ${tenant.accountName}.`,
      );
    }
  }
  return tenant;
}
