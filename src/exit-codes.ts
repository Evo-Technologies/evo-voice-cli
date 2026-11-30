export const EXIT = {
  OK: 0,
  ERR: 1,
  USAGE: 2,
  EMPTY: 3,
  AUTH: 4,
  NOT_FOUND: 5,
  FORBIDDEN: 6,
  RATE_LIMIT: 7,
  RETRYABLE: 8,
  NOT_IMPLEMENTED: 9,
  CONFIG: 10,
  CONFIRMATION_REQUIRED: 11,
  CONFLICT: 12,
  TENANT_CONFIRMATION_REQUIRED: 13,
  CONFIRM_TOKEN_INVALID: 14,
  READ_ONLY: 15,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const EXIT_DESCRIPTIONS: Record<ExitCode, string> = {
  [EXIT.OK]: "success",
  [EXIT.ERR]: "generic error",
  [EXIT.USAGE]: "usage error (bad flags or args)",
  [EXIT.EMPTY]: "empty result set",
  [EXIT.AUTH]: "not signed in, or the session expired and could not be renewed with a saved password; the user must run `evov auth login` in their own terminal",
  [EXIT.NOT_FOUND]: "resource not found",
  [EXIT.FORBIDDEN]: "the session is valid but lacks permission for this endpoint or tenant (includes the server's 401 \"Not authorized\" refusals); signing in again will not help",
  [EXIT.RATE_LIMIT]: "rate limited",
  [EXIT.RETRYABLE]: "transient upstream error, safe to retry",
  [EXIT.NOT_IMPLEMENTED]: "command not implemented in this phase",
  [EXIT.CONFIG]: "config error",
  [EXIT.CONFIRMATION_REQUIRED]: "prod write requires two-phase confirmation; show summary, then run `evov confirm <token>`",
  [EXIT.CONFLICT]: "resource changed concurrently or post-write verification failed; refetch and retry",
  [EXIT.TENANT_CONFIRMATION_REQUIRED]: "tenant context is unconfirmed or idle; ask the user, then run `evov account confirm <nameOrId>` (or pin the tenant per call with --account-name/--account-id)",
  [EXIT.CONFIRM_TOKEN_INVALID]: "`evov confirm` token is unknown, expired (5 min) or already used; re-run the original command for a fresh token",
  [EXIT.READ_ONLY]: "write refused: this process runs read-only (EVO_VOICE_READ_ONLY); nothing was sent",
};

export class CliError extends Error {
  constructor(public readonly code: ExitCode, message: string) {
    super(message);
  }
}
