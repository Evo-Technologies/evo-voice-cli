import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthSession } from "../src/auth-session.js";
import { buildProgram } from "../src/cli.js";
import {
  ENV_DEFAULTS,
  loadConfig,
  saveConfig,
  setPinnedTenant,
  type EnvProfile,
} from "../src/config.js";
import { EXIT } from "../src/exit-codes.js";
import { getAuthStatus } from "../src/http.js";
import { setPasswordStoreForTests, type PasswordStore } from "../src/secrets.js";

const BASE = ENV_DEFAULTS.staging.baseUrl;
const fetchMock = vi.fn();
let tmpRoot: string;
let stdoutSpy: any;
let stderrSpy: any;
let saved: Map<string, string>;

function memoryStore(): PasswordStore {
  const key = (env: string, user: string) => `${env}:${user.toLowerCase()}`;
  return {
    available: () => true,
    get: (env, user) => saved.get(key(env, user)),
    set: (env, user, password) => { saved.set(key(env, user), password); },
    remove: (env, user) => saved.delete(key(env, user)),
  };
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evov-auth-session-"));
  process.env.EVO_VOICE_CONFIG_DIR = path.join(tmpRoot, "config");
  process.env.EVO_VOICE_CACHE_DIR = path.join(tmpRoot, "cache");
  process.env.EVO_VOICE_NO_BANNER = "1";
  delete process.env.EVO_VOICE_PASSWORD;
  delete process.env.EVO_VOICE_USER;
  saved = new Map();
  setPasswordStoreForTests(memoryStore());
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  delete process.env.EVO_VOICE_CONFIG_DIR;
  delete process.env.EVO_VOICE_CACHE_DIR;
  delete process.env.EVO_VOICE_NO_BANNER;
  setPasswordStoreForTests(undefined);
  setPinnedTenant(undefined);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200, setCookies: string[] = []): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(body), { status, headers });
}

type Handler = (init: RequestInit & { headers: Record<string, string> }, url: URL) => Response;

function route(handlers: Record<string, Handler>): void {
  fetchMock.mockImplementation(async (input: unknown, init: RequestInit & { headers: Record<string, string> }) => {
    const url = new URL(String(input));
    const key = `${init.method} ${url.pathname}`;
    const handler = handlers[key];
    if (!handler) throw new Error(`unexpected request ${key}`);
    return handler(init, url);
  });
}

function calls(): string[] {
  return fetchMock.mock.calls.map((call: unknown[]) => `${(call[1] as RequestInit).method} ${new URL(String(call[0])).pathname}`);
}

function lastJson(): any {
  const out = stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("").trim().split("\n");
  return JSON.parse(out[out.length - 1]);
}

function seed(profile: Partial<EnvProfile> = {}): void {
  saveConfig({
    activeEnv: "staging",
    tenantGuardIdleMinutes: null,
    envs: {
      staging: {
        baseUrl: BASE,
        user: "mike@evo.tech",
        loginUser: "mike@evo.tech",
        authMode: "cookie",
        cookies: { "ss-id": "old", "ss-pid": "oldp" },
        accountId: "acc-1",
        accountName: "Acme",
        ...profile,
      },
    },
  });
}

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  await program.parseAsync(args, { from: "user" });
}

const notAuthorized = () => json({ responseStatus: { errorCode: "Unauthorized", message: "Not authorized" } }, 401);

describe("cookie mode: what a 401 means", () => {
  it("reports a 401 on a live session as a permission refusal and does not sign in again", async () => {
    seed();
    saved.set("staging:mike@evo.tech", "pw");
    route({
      "GET /accounts": notAuthorized,
      "GET /auth/status": () => json({ isAuthenticated: true }),
    });

    await expect(run(["account", "search", "--quiet"])).rejects.toMatchObject({
      code: EXIT.FORBIDDEN,
      message: expect.stringContaining("still valid"),
    });
    expect(calls()).toEqual(["GET /accounts", "GET /auth/status"]);
  });

  it("signs in again with the saved password when the session expired, retries, and saves the new cookies", async () => {
    seed();
    saved.set("staging:mike@evo.tech", "pw");
    route({
      "GET /accounts": (init) => (init.headers.Cookie?.includes("ss-id=new") ? json({ items: [{ id: "a" }] }) : notAuthorized()),
      "GET /auth/status": () => json({ isAuthenticated: false }),
      "POST /auth/credentials": (init) => {
        expect(JSON.parse(String(init.body))).toMatchObject({ userName: "mike@evo.tech", password: "pw" });
        return json({}, 200, ["ss-id=new; Path=/; HttpOnly", "ss-pid=newp; Path=/; HttpOnly"]);
      },
    });

    await run(["account", "search"]);

    expect(calls()).toEqual(["GET /accounts", "GET /auth/status", "POST /auth/credentials", "GET /accounts"]);
    expect(loadConfig().envs.staging!.cookies).toEqual({ "ss-id": "new", "ss-pid": "newp" });
    expect(lastJson()).toEqual({ items: [{ id: "a" }] });
    const err = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("");
    expect(err).toContain("signed in again with the saved password");
  });

  it("asks for a manual login when the session expired and no password is saved", async () => {
    seed();
    route({
      "GET /accounts": notAuthorized,
      "GET /auth/status": () => json({ isAuthenticated: false }),
    });

    await expect(run(["account", "search", "--quiet"])).rejects.toMatchObject({
      code: EXIT.AUTH,
      message: expect.stringContaining("evov auth login --env staging"),
    });
    expect(calls()).not.toContain("POST /auth/credentials");
  });

  it("renews through /auth/status, which answers 200 rather than 401 for a dead session", async () => {
    route({
      "GET /auth/status": (init) => (init.headers.Cookie?.includes("ss-id=new")
        ? json({ isAuthenticated: true, accountIds: ["a"], accountNames: ["A"] })
        : json({ isAuthenticated: false })),
      "POST /auth/credentials": () => json({}, 200, ["ss-id=new", "ss-pid=newp"]),
    });
    const auth = new AuthSession({
      env: "staging", baseUrl: BASE, mode: "cookie", loginUser: "mike@evo.tech",
      cookies: { "ss-id": "old" }, password: "pw", persist: false, quiet: true,
    });

    const status = await getAuthStatus(BASE, auth);
    expect(status.isAuthenticated).toBe(true);
    expect(auth.wasRenewed).toBe(true);
  });
});

describe("basic mode", () => {
  const expectedHeader = `Basic ${Buffer.from("mike@evo.tech:pw").toString("base64")}`;

  it("sends Basic auth on every request and opens a session for endpoints that ignore it", async () => {
    seed({ authMode: "basic", cookies: undefined });
    saved.set("staging:mike@evo.tech", "pw");
    route({
      "GET /accounts": (init) => {
        expect(init.headers.Authorization).toBe(expectedHeader);
        return init.headers.Cookie?.includes("ss-id=b1") ? json({ items: [{ id: "a" }] }) : notAuthorized();
      },
      "POST /auth/basic": (init) => {
        expect(init.headers.Authorization).toBe(expectedHeader);
        return json({ userName: "mike@evo.tech" }, 200, ["ss-id=b1; Path=/"]);
      },
    });

    await run(["account", "search", "--quiet"]);
    expect(calls()).toEqual(["GET /accounts", "POST /auth/basic", "GET /accounts"]);
    expect(lastJson()).toEqual({ items: [{ id: "a" }] });
    expect(loadConfig().envs.staging!.cookies).toBeUndefined();
  });

  it("treats a 401 once a session is open as a permission refusal", async () => {
    seed({ authMode: "basic", cookies: undefined });
    saved.set("staging:mike@evo.tech", "pw");
    route({
      "GET /accounts": notAuthorized,
      "POST /auth/basic": () => json({}, 200, ["ss-id=b1"]),
    });

    await expect(run(["account", "search", "--quiet"])).rejects.toMatchObject({ code: EXIT.FORBIDDEN });
    expect(calls()).toEqual(["GET /accounts", "POST /auth/basic", "GET /accounts"]);
  });

  it("asks for a new login when the server rejects the saved password", async () => {
    seed({ authMode: "basic", cookies: undefined });
    saved.set("staging:mike@evo.tech", "stale");
    route({
      "GET /accounts": notAuthorized,
      "POST /auth/basic": () => json({ responseStatus: { message: "Invalid UserName or Password" } }, 401),
    });

    await expect(run(["account", "search", "--quiet"])).rejects.toMatchObject({
      code: EXIT.AUTH,
      message: expect.stringContaining("rejected the password"),
    });
  });
});

describe("auth login", () => {
  const status = {
    isAuthenticated: true,
    emailAddress: "mike@evo.tech",
    accountIds: ["acc-1", "acc-2", "acc-3"],
    accountNames: ["Acme", "Beta", "Gamma"],
  };

  it("does not make the user pick a tenant when several are accessible, and keeps the previous one", async () => {
    const confirmedAt = "2026-11-01T10:00:00.000Z";
    seed({ accountId: "acc-2", accountName: "Beta", tenantConfirmedAt: confirmedAt, lastTenantActivityAt: confirmedAt });
    route({
      "POST /auth/credentials": () => json({}, 200, ["ss-id=n1", "ss-pid=n2"]),
      "GET /auth/status": () => json(status),
    });

    await run(["auth", "login", "--user", "mike@evo.tech", "--password", "pw", "--no-input", "--quiet"]);

    expect(lastJson()).toMatchObject({
      authenticated: true,
      account: { id: "acc-2", name: "Beta" },
      tenantSource: "kept",
      accountCount: 3,
      passwordSaved: true,
      authMode: "cookie",
    });
    const profile = loadConfig().envs.staging!;
    expect(profile.cookies).toEqual({ "ss-id": "n1", "ss-pid": "n2" });
    expect(profile.tenantConfirmedAt).toBe(confirmedAt);
    expect(profile.accounts).toHaveLength(3);
    expect(saved.get("staging:mike@evo.tech")).toBe("pw");
  });

  it("leaves no tenant selected, instead of failing, on a first login with several accounts", async () => {
    route({
      "POST /auth/credentials": () => json({}, 200, ["ss-id=n1", "ss-pid=n2"]),
      "GET /auth/status": () => json(status),
    });

    await run(["auth", "login", "--user", "mike@evo.tech", "--password", "pw", "--no-input", "--quiet"]);

    const out = lastJson();
    expect(out).toMatchObject({ authenticated: true, account: null, tenantSource: "none" });
    expect(out.next).toContain("--account-name");
    expect(loadConfig().envs.staging!.accountId).toBeUndefined();
  });

  it("selects and confirms a tenant named at login", async () => {
    route({
      "POST /auth/credentials": () => json({}, 200, ["ss-id=n1"]),
      "GET /auth/status": () => json(status),
    });

    await run(["auth", "login", "--user", "mike@evo.tech", "--password", "pw", "--account-name", "gamma", "--no-input", "--quiet"]);

    const profile = loadConfig().envs.staging!;
    expect(profile.accountId).toBe("acc-3");
    expect(profile.tenantConfirmedAt).toEqual(expect.any(String));
  });

  it("logs in with --mode basic and keeps no cookies on disk", async () => {
    route({
      "POST /auth/basic": () => json({}, 200, ["ss-id=b1"]),
      "GET /auth/status": (init) => {
        expect(init.headers.Cookie).toContain("ss-id=b1");
        return json(status);
      },
    });

    await run(["auth", "login", "--mode", "basic", "--user", "mike@evo.tech", "--password", "pw", "--no-input", "--quiet"]);

    expect(calls()).toEqual(["POST /auth/basic", "GET /auth/status"]);
    const profile = loadConfig().envs.staging!;
    expect(profile.authMode).toBe("basic");
    expect(profile.cookies).toBeUndefined();
    expect(profile.loginUser).toBe("mike@evo.tech");
    expect(saved.get("staging:mike@evo.tech")).toBe("pw");
  });

  it("does not store the password with --no-save-password", async () => {
    route({
      "POST /auth/credentials": () => json({}, 200, ["ss-id=n1"]),
      "GET /auth/status": () => json(status),
    });

    await run(["auth", "login", "--user", "mike@evo.tech", "--password", "pw", "--no-save-password", "--no-input", "--quiet"]);

    expect(lastJson()).toMatchObject({ passwordSaved: false });
    expect(lastJson().next).toContain("Password not saved");
    expect(saved.size).toBe(0);
  });

  it("logout clears the cookies and the saved password", async () => {
    seed();
    saved.set("staging:mike@evo.tech", "pw");

    await run(["auth", "logout", "--quiet"]);

    expect(lastJson()).toEqual({ loggedOut: true, env: "staging", passwordRemoved: true });
    expect(saved.size).toBe(0);
    expect(loadConfig().envs.staging!.cookies).toBeUndefined();
  });
});
