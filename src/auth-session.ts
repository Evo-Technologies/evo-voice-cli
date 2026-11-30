import {
  authModeOf,
  loginInstruction,
  loginUserOf,
  requireAuthenticated,
  updateConfig,
  type AuthMode,
  type EnvName,
  type EnvProfile,
  type ResolvedEnv,
} from "./config.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  basicAuthHeader,
  basicSignIn,
  cookieHeader,
  postCredentials,
  probeAuthStatus,
  type RequestAuth,
} from "./http.js";
import { envCredentials, lookupPassword } from "./secrets.js";

export interface AuthSessionOptions {
  env: EnvName;
  baseUrl: string;
  mode: AuthMode;
  /** Username used to sign in (and for Basic auth). */
  loginUser?: string;
  cookies?: Record<string, string>;
  /** Known password (during login). Otherwise EVO_VOICE_PASSWORD, then the OS credential store. */
  password?: string;
  /** Write renewed cookies back to credentials.json. */
  persist: boolean;
  quiet?: boolean;
  /** Basic mode: `cookies` already came from /auth/basic, so no session needs opening. */
  sessionOpen?: boolean;
}

/**
 * Credentials for one CLI invocation.
 *
 * cookie mode: sends the saved session cookies. On a 401 it asks /auth/status
 *   whether the session is still alive. Alive → permission refusal ("denied").
 *   Dead → signs in again with the saved password, saves the new cookies and
 *   has the request resent ("retry"), at most once per process.
 *
 * basic mode: sends `Authorization: Basic` on every request and keeps any
 *   session cookies the server hands back in memory only. Endpoints that don't
 *   apply Basic auth (no [Authenticate]) get a session opened via /auth/basic.
 */
export class AuthSession implements RequestAuth {
  private jar: Record<string, string>;
  private renewed = false;
  private basicSessionOpen = false;
  private password: string | undefined;
  private passwordLoaded: boolean;

  constructor(private readonly opts: AuthSessionOptions) {
    this.jar = { ...(opts.cookies ?? {}) };
    this.password = opts.password;
    this.passwordLoaded = opts.password !== undefined;
    this.basicSessionOpen = opts.mode === "basic" && !!opts.sessionOpen;
  }

  get mode(): AuthMode {
    return this.opts.mode;
  }

  /** Current session cookies (renewed ones included). */
  get cookies(): Record<string, string> {
    return { ...this.jar };
  }

  /** True when this process signed in again after the saved session expired. */
  get wasRenewed(): boolean {
    return this.renewed;
  }

  describe(): string {
    return `${this.opts.env} session for ${this.opts.loginUser ?? "this user"}`;
  }

  headers(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.opts.mode === "basic") {
      headers.Authorization = basicAuthHeader(this.requireLoginUser(), this.requirePassword());
    }
    const cookie = cookieHeader(this.jar);
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  absorbCookies(cookies: Record<string, string>): void {
    if (this.opts.mode === "basic") Object.assign(this.jar, cookies);
  }

  async ensureSession(): Promise<void> {
    if (this.opts.mode === "basic" && !this.basicSessionOpen) await this.openBasicSession();
  }

  /**
   * Before the first request: in cookie mode with no saved session but a
   * password at hand (environment-supplied credentials on a gateway), sign in
   * up front rather than spending a request on a guaranteed 401.
   */
  async prepare(): Promise<void> {
    if (this.opts.mode !== "cookie" || this.renewed || Object.keys(this.jar).length > 0) return;
    if (!this.opts.loginUser || !this.savedPassword()) return;
    await this.signIn(false);
  }

  async onUnauthorized(): Promise<"retry" | "denied"> {
    return this.opts.mode === "basic" ? this.recoverBasic() : this.recoverCookie();
  }

  private savedPassword(): string | undefined {
    if (!this.passwordLoaded) {
      this.password = this.opts.loginUser ? lookupPassword(this.opts.env, this.opts.loginUser) : undefined;
      this.passwordLoaded = true;
    }
    return this.password;
  }

  private requireLoginUser(): string {
    if (!this.opts.loginUser) {
      throw new CliError(EXIT.AUTH, `No username is saved for ${this.opts.env}. ${loginInstruction(this.opts.env)}`);
    }
    return this.opts.loginUser;
  }

  private requirePassword(): string {
    const password = this.savedPassword();
    if (!password) {
      throw new CliError(
        EXIT.AUTH,
        `Basic auth for ${this.opts.env} needs the password, but none is saved in the OS credential store ` +
          `and EVO_VOICE_PASSWORD is not set. ${loginInstruction(this.opts.env)}`,
      );
    }
    return password;
  }

  private async recoverCookie(): Promise<"retry" | "denied"> {
    const env = this.opts.env;
    const status = await probeAuthStatus(this.opts.baseUrl, this.jar).catch(() => undefined);
    if (status?.isAuthenticated) return "denied";
    if (this.renewed) {
      throw new CliError(
        EXIT.AUTH,
        `Signed in to ${env} again, but the server still rejects the new session. ${loginInstruction(env)}`,
      );
    }
    await this.signIn(true);
    return "retry";
  }

  /** Sign in with the saved password and adopt (and save) the new session. */
  private async signIn(expired: boolean): Promise<void> {
    const env = this.opts.env;
    const password = this.savedPassword();
    if (!password || !this.opts.loginUser) {
      throw new CliError(
        EXIT.AUTH,
        `The ${this.describe()} has expired and no saved password is available to renew it. ${loginInstruction(env)}`,
      );
    }
    let cookies: Record<string, string>;
    try {
      cookies = await postCredentials(this.opts.baseUrl, this.opts.loginUser, password);
    } catch (err) {
      if (err instanceof CliError && err.code === EXIT.AUTH) {
        throw new CliError(
          EXIT.AUTH,
          `Signing in to ${env} as ${this.opts.loginUser} failed: the saved password was rejected (was it changed?). ${loginInstruction(env)}`,
        );
      }
      throw err;
    }
    if (!cookies["ss-id"] && !cookies["ss-pid"]) {
      throw new CliError(EXIT.AUTH, `Signing in to ${env} returned no session cookies. ${loginInstruction(env)}`);
    }
    this.jar = cookies;
    this.renewed = true;
    if (this.opts.persist) persistSessionCookies(env, this.opts.baseUrl, this.opts.loginUser, cookies);
    if (expired && !this.opts.quiet) {
      process.stderr.write(`Note: the ${env} session had expired; signed in again with the saved password.\n`);
    }
  }

  private async recoverBasic(): Promise<"retry" | "denied"> {
    // Password already proven and a session already open: the 401 is a permission refusal.
    if (this.basicSessionOpen) return "denied";
    await this.openBasicSession();
    return "retry";
  }

  private async openBasicSession(): Promise<void> {
    let cookies: Record<string, string>;
    try {
      cookies = await basicSignIn(this.opts.baseUrl, this.requireLoginUser(), this.requirePassword());
    } catch (err) {
      if (err instanceof CliError && err.code === EXIT.AUTH) {
        throw new CliError(
          EXIT.AUTH,
          `Basic auth for ${this.opts.env} rejected the password for ${this.opts.loginUser} (was it changed?). ` +
            loginInstruction(this.opts.env),
        );
      }
      throw err;
    }
    Object.assign(this.jar, cookies);
    this.basicSessionOpen = true;
  }
}

/**
 * Saves a new session's cookies so the next process reuses it, changing nothing
 * else. With environment-supplied credentials there may be no profile yet, or
 * one for a different user: the environment is authoritative, so the profile
 * is created or switched to that user (dropping the old user's tenant state).
 */
function persistSessionCookies(env: EnvName, baseUrl: string, loginUser: string, cookies: Record<string, string>): void {
  try {
    updateConfig((cfg) => {
      const profile = cfg.envs[env];
      if (profile && authModeOf(profile) !== "cookie") return;
      if (profile && loginUserOf(profile)?.toLowerCase() === loginUser.toLowerCase()) {
        cfg.envs[env] = { ...profile, cookies };
        return;
      }
      cfg.envs[env] = { baseUrl: profile?.baseUrl ?? baseUrl, user: loginUser, loginUser, authMode: "cookie", cookies };
    });
  } catch {
    // The session still works for this process; the next one signs in again.
  }
}

/** Credentials for a resolved env, failing with a login instruction when there are none. */
export function sessionFor(env: ResolvedEnv, flags: { quiet?: boolean } = {}): AuthSession {
  const profile = requireAuthenticated(env);
  const mode = authModeOf(profile);
  const fromEnv = envCredentials(env.name);
  // A complete user + password in the environment (gateway) decides who signs in.
  const envUser = fromEnv.user && fromEnv.password ? fromEnv.user : undefined;
  const savedUser = loginUserOf(profile);
  const loginUser = envUser ?? savedUser;
  const sameUser = !envUser || savedUser?.toLowerCase() === envUser.toLowerCase();
  return new AuthSession({
    env: env.name,
    baseUrl: profile.baseUrl,
    mode,
    loginUser,
    cookies: mode === "cookie" && sameUser ? profile.cookies : undefined,
    persist: true,
    quiet: flags.quiet,
  });
}

export function requireSession(
  env: ResolvedEnv,
  flags: { quiet?: boolean } = {},
): EnvProfile & { auth: AuthSession } {
  const profile = requireAuthenticated(env);
  return { ...profile, auth: sessionFor(env, flags) };
}
