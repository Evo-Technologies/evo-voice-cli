import { CliError, EXIT, type ExitCode } from "./exit-codes.js";
import { assertWritable } from "./policy.js";

const VERSION = "0.2.0";

const SIGN_IN_PATHS = new Set(["/auth/credentials", "/auth/basic"]);

/**
 * Credentials for a command's requests (implemented by AuthSession). The HTTP
 * layer asks it for headers and, on a 401, what the 401 means.
 */
export interface RequestAuth {
  headers(): Record<string, string>;
  /** Receives Set-Cookie values from every response (sessions kept in memory). */
  absorbCookies?(cookies: Record<string, string>): void;
  /** Make sure a server session exists before calling endpoints that only read cookies (/auth/status). */
  ensureSession?(): Promise<void>;
  /** Called before every request; signs in up front when there's a password but no session yet. */
  prepare?(): Promise<void>;
  /**
   * "retry": credentials were renewed, send the request again.
   * "denied": the session is valid and the server refused permission.
   * Throws CliError(EXIT.AUTH) when the session is gone and cannot be renewed.
   */
  onUnauthorized(): Promise<"retry" | "denied">;
  /** e.g. "staging session for mike@evo.tech", used in error messages. */
  describe(): string;
}

export interface SsFetchOptions {
  baseUrl: string;
  /** Session-aware credentials with 401 diagnosis and renewal (normal commands). */
  auth?: RequestAuth;
  /** Raw cookies, no 401 handling (login and recovery probes). */
  cookies?: Record<string, string>;
  /** Raw extra headers, no 401 handling. */
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | string[] | undefined>;
  body?: unknown;
  retry?: boolean;
  /** When true, capture Set-Cookie headers from the response. Used by `auth login`. */
  captureCookies?: boolean;
}

/** Serializable multipart payload so production confirmations bind exact file bytes. */
export interface MultipartRequestBody {
  __evovBodyType: "multipart";
  fields: Record<string, string>;
  file: {
    fieldName: string;
    fileName: string;
    contentType: string;
    dataBase64: string;
  };
}

export interface SsFetchResult<T> {
  data: T;
  status: number;
  cookies?: Record<string, string>;
}

export interface PlannedRequest {
  method: string;
  url: string;
  body: unknown;
}

export interface DownloadResult {
  data: Uint8Array;
  status: number;
  contentType?: string;
  fileName?: string;
}

export function buildUrl(
  baseUrl: string,
  resourcePath: string,
  query?: SsFetchOptions["query"],
): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const url = new URL(resourcePath.replace(/^\//, ""), base);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        // ServiceStack accepts comma-joined or repeated keys; comma is shorter.
        if (v.length === 0) continue;
        url.searchParams.set(k, v.join(","));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

export function planRequest(
  method: string,
  baseUrl: string,
  resourcePath: string,
  opts: Pick<SsFetchOptions, "query" | "body">,
): PlannedRequest {
  return {
    method,
    url: buildUrl(baseUrl, resourcePath, opts.query),
    body: opts.body ?? null,
  };
}

export function cookieHeader(cookies?: Record<string, string>): string | undefined {
  if (!cookies || Object.keys(cookies).length === 0) return undefined;
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
}

function parseSetCookie(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  // Node 18.14+ exposes getSetCookie(); fall back to raw if not available
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[]; raw?: () => Record<string, string[]> };
  const raw: string[] = typeof anyHeaders.getSetCookie === "function"
    ? anyHeaders.getSetCookie()
    : typeof anyHeaders.raw === "function"
      ? (anyHeaders.raw()["set-cookie"] ?? [])
      : [];
  for (const line of raw) {
    const firstSemi = line.indexOf(";");
    const pair = firstSemi === -1 ? line : line.slice(0, firstSemi);
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

function buildInit(
  method: string,
  opts: Pick<SsFetchOptions, "auth" | "cookies" | "headers" | "body">,
  accept: string,
  redirect: RequestRedirect,
): RequestInit {
  const headers: Record<string, string> = {
    "User-Agent": `evo-voice-cli/${VERSION}`,
    Accept: accept,
    ...(opts.headers ?? {}),
  };
  const cookieStr = cookieHeader(opts.cookies);
  if (cookieStr) headers.Cookie = cookieStr;
  if (opts.auth) Object.assign(headers, opts.auth.headers());

  const init: RequestInit = { method, headers, redirect };
  if (opts.body !== undefined && opts.body !== null) {
    if (isMultipartBody(opts.body)) {
      const form = new FormData();
      for (const [key, value] of Object.entries(opts.body.fields)) form.append(key, value);
      const bytes = Buffer.from(opts.body.file.dataBase64, "base64");
      form.append(
        opts.body.file.fieldName,
        new Blob([bytes], { type: opts.body.file.contentType }),
        opts.body.file.fileName,
      );
      init.body = form;
    } else {
      headers["Content-Type"] = "application/json";
      init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
  }
  return init;
}

/**
 * Sends a request; on a 401 lets the auth session decide whether the session
 * died (renew and resend once) or the server refused permission (return the
 * 401 untouched so the caller reports it as FORBIDDEN).
 */
async function sendWithAuth(
  url: string,
  makeInit: () => RequestInit,
  opts: Pick<SsFetchOptions, "auth" | "retry">,
): Promise<Response> {
  const shouldRetry = opts.retry !== false;
  await opts.auth?.prepare?.();
  let res = await doFetch(url, makeInit(), shouldRetry);
  opts.auth?.absorbCookies?.(parseSetCookie(res));
  if (res.status !== 401 || !opts.auth) return res;
  if ((await opts.auth.onUnauthorized()) !== "retry") return res;
  await res.body?.cancel().catch(() => undefined);
  res = await doFetch(url, makeInit(), shouldRetry);
  opts.auth.absorbCookies?.(parseSetCookie(res));
  return res;
}

export async function ssFetch<T = unknown>(
  method: string,
  resourcePath: string,
  opts: SsFetchOptions,
): Promise<SsFetchResult<T>> {
  // Backstop for read-only mode: the write gate refuses writes earlier, but no
  // code path may send anything other than a GET (or a sign-in) while read-only.
  if (method.toUpperCase() !== "GET" && !SIGN_IN_PATHS.has(resourcePath)) assertWritable(`${method} ${resourcePath}`);
  const url = buildUrl(opts.baseUrl, resourcePath, opts.query);
  const res = await sendWithAuth(url, () => buildInit(method, opts, "application/json", "manual"), opts);

  const setCookies = opts.captureCookies ? parseSetCookie(res) : undefined;

  if (res.status === 204) {
    return { data: undefined as T, status: 204, cookies: setCookies };
  }

  const text = await res.text();
  const data = text.length > 0 ? safeJson(text) : undefined;

  if (!res.ok) throw httpError(method, url, res.status, data, text, opts.auth);
  return { data: data as T, status: res.status, cookies: setCookies };
}

/**
 * A 401 that survives the auth session's diagnosis is a permission refusal:
 * the Voice API answers 401 "Not authorized" for missing roles and for records
 * outside the caller's tenant, not only for dead sessions.
 */
function httpError(
  method: string,
  url: string,
  status: number,
  data: unknown,
  rawText: string,
  auth: RequestAuth | undefined,
): CliError {
  const base = formatHttpError(method, url, status, data, rawText);
  if (status === 401 && auth) {
    return new CliError(
      EXIT.FORBIDDEN,
      `${base}\nThe server refused this request, but the ${auth.describe()} is still valid: ` +
        "this user lacks permission for this endpoint, or the record belongs to another tenant. " +
        "Signing in again will not help. Check the tenant with `evov whoami`.",
    );
  }
  return new CliError(statusToExit(status), base);
}

export function isMultipartBody(body: unknown): body is MultipartRequestBody {
  return !!body && typeof body === "object" &&
    (body as { __evovBodyType?: unknown }).__evovBodyType === "multipart";
}

export async function ssDownload(
  resourcePath: string,
  opts: Pick<SsFetchOptions, "baseUrl" | "auth" | "cookies" | "query" | "retry">,
): Promise<DownloadResult> {
  const url = buildUrl(opts.baseUrl, resourcePath, opts.query);
  const response = await sendWithAuth(url, () => buildInit("GET", opts, "*/*", "follow"), opts);
  if (!response.ok) {
    const text = await response.text();
    const data = text.length > 0 ? safeJson(text) : undefined;
    throw httpError("GET", url, response.status, data, text, opts.auth);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const nameMatch = /filename\*?=(?:UTF-8''|\")?([^\";]+)/i.exec(disposition);
  return {
    data: new Uint8Array(await response.arrayBuffer()),
    status: response.status,
    contentType: response.headers.get("content-type") ?? undefined,
    fileName: nameMatch ? decodeURIComponent(nameMatch[1].trim()) : undefined,
  };
}

async function doFetch(url: string, init: RequestInit, shouldRetry: boolean): Promise<Response> {
  const res = await fetch(url, init);
  if (shouldRetry && (res.status === 429 || res.status >= 500)) {
    await sleep(1000);
    return fetch(url, init);
  }
  return res;
}

function statusToExit(status: number): ExitCode {
  if (status === 401) return EXIT.AUTH;
  if (status === 403) return EXIT.FORBIDDEN;
  if (status === 404) return EXIT.NOT_FOUND;
  if (status === 429) return EXIT.RATE_LIMIT;
  if (status >= 500) return EXIT.RETRYABLE;
  return EXIT.ERR;
}

function formatHttpError(
  method: string,
  url: string,
  status: number,
  data: unknown,
  rawText: string,
): string {
  const detail = data && typeof data === "object" ? JSON.stringify(data) : rawText.slice(0, 500);
  return `${method} ${url} → ${status}\n${detail}`;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Auth helpers - reused by `evov auth login`

export interface AuthenticateBody {
  provider: "credentials";
  userName: string;
  password: string;
  rememberMe: boolean;
}

export async function postCredentials(
  baseUrl: string,
  userName: string,
  password: string,
): Promise<Record<string, string>> {
  const body: AuthenticateBody = { provider: "credentials", userName, password, rememberMe: true };
  const res = await ssFetch("POST", "/auth/credentials", {
    baseUrl, body, captureCookies: true, retry: false,
  });
  return res.cookies ?? {};
}

export function basicAuthHeader(userName: string, password: string): string {
  return `Basic ${Buffer.from(`${userName}:${password}`, "utf8").toString("base64")}`;
}

/**
 * Authenticates through ServiceStack's BasicAuthProvider (POST /auth/basic with
 * the Authorization header). Validates the password and opens a server session,
 * whose cookies let Basic mode reach endpoints that ignore the Basic header.
 */
export async function basicSignIn(
  baseUrl: string,
  userName: string,
  password: string,
): Promise<Record<string, string>> {
  const res = await ssFetch("POST", "/auth/basic", {
    baseUrl,
    headers: { Authorization: basicAuthHeader(userName, password) },
    body: {},
    captureCookies: true,
    retry: false,
  });
  return res.cookies ?? {};
}

export interface AuthStatusResponse {
  id?: string;
  isAuthenticated?: boolean;
  firstName?: string;
  lastName?: string;
  name?: string;
  emailAddress?: string;
  roles?: string[];
  accountIds?: string[];
  accountNames?: string[];
  avatarUrl?: string;
  // ...there are more fields but these are what the CLI needs
}

/** /auth/status with raw cookies and no renewal (recovery probes). */
export async function probeAuthStatus(
  baseUrl: string,
  cookies: Record<string, string>,
): Promise<AuthStatusResponse> {
  const res = await ssFetch<AuthStatusResponse>("GET", "/auth/status", { baseUrl, cookies, retry: false });
  return res.data ?? { isAuthenticated: false };
}

/**
 * /auth/status answers 200 {isAuthenticated:false} for a dead session instead
 * of 401, so renewal is triggered here explicitly.
 */
export async function getAuthStatus(baseUrl: string, auth: RequestAuth): Promise<AuthStatusResponse> {
  await auth.ensureSession?.();
  const first = await ssFetch<AuthStatusResponse>("GET", "/auth/status", { baseUrl, auth });
  if (first.data?.isAuthenticated) return first.data;
  if ((await auth.onUnauthorized()) !== "retry") return first.data ?? { isAuthenticated: false };
  const second = await ssFetch<AuthStatusResponse>("GET", "/auth/status", { baseUrl, auth });
  return second.data ?? { isAuthenticated: false };
}

export function accountsFromStatus(status: AuthStatusResponse): { id: string; name: string }[] {
  const ids = status.accountIds ?? [];
  const names = status.accountNames ?? [];
  return ids.map((id, i) => ({ id, name: names[i] ?? "(unnamed)" }));
}
