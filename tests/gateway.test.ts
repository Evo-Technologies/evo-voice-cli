import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildProgram } from "../src/cli.js";
import {
  ENV_DEFAULTS,
  claimPending,
  getPending,
  loadConfig,
  recordPending,
  resolveActiveEnv,
  saveConfig,
  setPinnedTenant,
  withFileLock,
  type ConfigFile,
  type EnvProfile,
  type PendingAction,
} from "../src/config.js";
import { EXIT } from "../src/exit-codes.js";
import { ssFetch } from "../src/http.js";

const STAGING = ENV_DEFAULTS.staging.baseUrl;
const PROD = ENV_DEFAULTS.prod.baseUrl;
const ENV_KEYS = [
  "EVO_VOICE_ENV", "EVO_VOICE_LOCK", "EVO_VOICE_ACCOUNT", "EVO_VOICE_READ_ONLY", "EVO_VOICE_REQUIRE_TENANT",
  "EVO_VOICE_APPROVAL", "EVO_VOICE_AUDIT_LOG", "EVO_VOICE_USER", "EVO_VOICE_PASSWORD", "EVO_VOICE_PASSWORD_FILE",
  "EVO_VOICE_STAGING_USER", "EVO_VOICE_STAGING_PASSWORD", "EVO_VOICE_STAGING_PASSWORD_FILE",
  "EVO_VOICE_PROD_USER", "EVO_VOICE_PROD_PASSWORD",
];

const fetchMock = vi.fn();
let tmpRoot: string;
let stdoutSpy: any;
let stderrSpy: any;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evov-gateway-"));
  process.env.EVO_VOICE_CONFIG_DIR = path.join(tmpRoot, "config");
  process.env.EVO_VOICE_CACHE_DIR = path.join(tmpRoot, "cache");
  process.env.EVO_VOICE_NO_BANNER = "1";
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.EVO_VOICE_AUDIT_LOG = path.join(tmpRoot, "audit.jsonl");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  for (const key of [...ENV_KEYS, "EVO_VOICE_CONFIG_DIR", "EVO_VOICE_CACHE_DIR", "EVO_VOICE_NO_BANNER"]) delete process.env[key];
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
    const handler = handlers[`${init.method} ${url.pathname}`];
    if (!handler) throw new Error(`unexpected request ${init.method} ${url.pathname}`);
    return handler(init, url);
  });
}

function calls(): string[] {
  return fetchMock.mock.calls.map((call: unknown[]) => `${(call[1] as RequestInit).method} ${new URL(String(call[0])).pathname}`);
}

function stdout(): string {
  return stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("");
}

function lastJson(): any {
  const lines = stdout().trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

function audit(): any[] {
  const file = process.env.EVO_VOICE_AUDIT_LOG!;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const ACCOUNTS = [
  { id: "acc-1", name: "Acme" },
  { id: "acc-2", name: "Beta" },
];

function profile(extra: Partial<EnvProfile> = {}, baseUrl = STAGING): EnvProfile {
  return {
    baseUrl,
    user: "mike@evo.tech",
    loginUser: "mike@evo.tech",
    authMode: "cookie",
    cookies: { "ss-id": "mike" },
    accounts: ACCOUNTS,
    accountsFetchedAt: new Date().toISOString(),
    accountId: "acc-1",
    accountName: "Acme",
    tenantConfirmedAt: new Date().toISOString(),
    lastTenantActivityAt: new Date().toISOString(),
    ...extra,
  };
}

function seed(cfg: Partial<ConfigFile> = {}): void {
  saveConfig({
    activeEnv: "staging",
    tenantGuardIdleMinutes: 15,
    envs: { staging: profile(), prod: profile({}, PROD) },
    ...cfg,
  });
}

function bodyFile(body: unknown = { name: "New" }): string {
  const file = path.join(tmpRoot, "body.json");
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  await program.parseAsync(args, { from: "user" });
}

describe("credentials from the environment (gateway)", () => {
  it("signs in with no prior login, reading the password from a secret file, then reuses the saved session", async () => {
    const secret = path.join(tmpRoot, "staging-password");
    fs.writeFileSync(secret, "s3cret\n");
    process.env.EVO_VOICE_STAGING_USER = "svc@evo.tech";
    process.env.EVO_VOICE_STAGING_PASSWORD_FILE = secret;
    route({
      "POST /auth/credentials": (init) => {
        expect(JSON.parse(String(init.body))).toMatchObject({ userName: "svc@evo.tech", password: "s3cret" });
        return json({}, 200, ["ss-id=svc1", "ss-pid=svc2"]);
      },
      "GET /auth/status": (init) => {
        expect(init.headers.Cookie).toContain("ss-id=svc1");
        return json({ isAuthenticated: true, accountIds: ["acc-1"], accountNames: ["Acme"] });
      },
      "GET /sessions": (init) => {
        expect(init.headers.Cookie).toContain("ss-id=svc1");
        return json({ items: [{ id: "s1" }] });
      },
    });

    await run(["session", "list", "--account-id", "acc-1", "--quiet"]);
    expect(calls()).toEqual(["POST /auth/credentials", "GET /auth/status", "GET /sessions"]);
    const saved = loadConfig().envs.staging!;
    expect(saved).toMatchObject({ loginUser: "svc@evo.tech", cookies: { "ss-id": "svc1", "ss-pid": "svc2" } });

    fetchMock.mockClear();
    await run(["session", "list", "--account-id", "acc-1", "--quiet"]);
    expect(calls()).toEqual(["GET /sessions"]);
  });

  it("never sends another user's saved cookies when the environment names the gateway user", async () => {
    seed();
    process.env.EVO_VOICE_STAGING_USER = "svc@evo.tech";
    process.env.EVO_VOICE_STAGING_PASSWORD = "s3cret";
    route({
      "POST /auth/credentials": () => json({}, 200, ["ss-id=svc1"]),
      "GET /sessions": () => json({ items: [{ id: "s1" }] }),
    });

    await run(["session", "list", "--account-id", "acc-1", "--quiet"]);

    for (const call of fetchMock.mock.calls) {
      expect(String((call[1] as { headers: Record<string, string> }).headers.Cookie ?? "")).not.toContain("ss-id=mike");
    }
    expect(loadConfig().envs.staging!.loginUser).toBe("svc@evo.tech");
  });

  it("EVO_VOICE_ENV picks the env for the process, and rejects anything but prod or staging", () => {
    seed();
    process.env.EVO_VOICE_ENV = "prod";
    expect(resolveActiveEnv(loadConfig()).name).toBe("prod");
    process.env.EVO_VOICE_ENV = "dev";
    expect(() => resolveActiveEnv(loadConfig())).toThrow(/prod or staging/);
  });
});

describe("read-only mode", () => {
  beforeEach(() => {
    process.env.EVO_VOICE_READ_ONLY = "1";
  });

  it("refuses a staging write before anything is sent", async () => {
    seed();
    await expect(run(["account", "create", "-f", bodyFile(), "--account-name", "Acme", "--quiet"]))
      .rejects.toMatchObject({ code: EXIT.READ_ONLY });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a production write without creating a confirm token", async () => {
    seed({ activeEnv: "prod" });
    await expect(run(["account", "create", "-f", bodyFile(), "--account-name", "Acme", "--quiet"]))
      .rejects.toMatchObject({ code: EXIT.READ_ONLY });
    expect(fs.existsSync(path.join(tmpRoot, "cache", "pending.json"))).toBe(false);
  });

  it("still allows --dry-run, so the exact change can go in a ticket", async () => {
    seed();
    await run(["account", "create", "-f", bodyFile({ name: "New" }), "--account-name", "Acme", "--dry-run"]);
    expect(lastJson()).toMatchObject({ method: "POST", body: { name: "New" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to confirm an existing token and leaves it unused", async () => {
    seed({ activeEnv: "prod" });
    recordPending(pendingAction("tok-ro"));
    await expect(run(["confirm", "tok-ro", "--quiet"])).rejects.toMatchObject({ code: EXIT.READ_ONLY });
    expect(getPending("tok-ro").consumed).not.toBe(true);
  });

  it("blocks any non-GET at the HTTP layer too, except signing in", async () => {
    await expect(ssFetch("POST", "/accounts", { baseUrl: STAGING })).rejects.toMatchObject({ code: EXIT.READ_ONLY });
    fetchMock.mockResolvedValueOnce(json({}, 200, ["ss-id=x"]));
    await expect(ssFetch("POST", "/auth/credentials", { baseUrl: STAGING, body: {} })).resolves.toBeDefined();
  });
});

describe("require a pinned tenant", () => {
  it("fails clearly instead of asking for tenant confirmation", async () => {
    seed();
    process.env.EVO_VOICE_REQUIRE_TENANT = "1";
    await expect(run(["session", "list", "--quiet"])).rejects.toMatchObject({
      code: EXIT.USAGE,
      message: expect.stringContaining("EVO_VOICE_REQUIRE_TENANT"),
    });
    expect(fetchMock).not.toHaveBeenCalled();

    route({ "GET /sessions": () => json({ items: [{ id: "s1" }] }) });
    await run(["session", "list", "--account-name", "beta", "--quiet"]);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("accountIds")).toBe("acc-2");
  });
});

describe("locked context", () => {
  beforeEach(() => {
    seed();
    process.env.EVO_VOICE_LOCK = "1";
    process.env.EVO_VOICE_ENV = "staging";
    process.env.EVO_VOICE_ACCOUNT = "Beta";
  });

  it("needs EVO_VOICE_ENV", async () => {
    delete process.env.EVO_VOICE_ENV;
    await expect(run(["session", "list", "--quiet"])).rejects.toMatchObject({ code: EXIT.CONFIG });
  });

  it("refuses --env overrides and context-changing commands", async () => {
    await expect(run(["session", "list", "--env", "prod", "--quiet"])).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(run(["account", "use", "Acme", "--quiet"])).rejects.toMatchObject({ code: EXIT.USAGE });
    await expect(run(["env", "use", "prod", "--quiet"])).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a flag naming another tenant, but accepts the locked one", async () => {
    await expect(run(["session", "list", "--account-name", "Acme", "--quiet"]))
      .rejects.toMatchObject({ code: EXIT.USAGE, message: expect.stringContaining("locked to tenant Beta") });

    route({ "GET /sessions": () => json({ items: [{ id: "s1" }] }) });
    await run(["session", "list", "--account-name", "beta", "--quiet"]);
    await run(["session", "list", "--quiet"]);
    for (const call of fetchMock.mock.calls) {
      expect(new URL(String(call[0])).searchParams.get("accountIds")).toBe("acc-2");
    }
  });

  it("won't confirm a token from another tenant", async () => {
    process.env.EVO_VOICE_ENV = "prod";
    seed({ activeEnv: "prod" });
    recordPending(pendingAction("tok-other", { accountId: "acc-1", accountName: "Acme" }));
    await expect(run(["confirm", "tok-other", "--quiet"])).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(getPending("tok-other").consumed).not.toBe(true);
  });
});

describe("audit log and approvals", () => {
  it("records a staging write with the approval it ran under", async () => {
    seed();
    process.env.EVO_VOICE_APPROVAL = "ticket:EVO-7";
    route({ "POST /accounts": () => json({ id: "new" }) });

    await run(["account", "create", "-f", bodyFile({ name: "New" }), "--account-name", "Beta", "--quiet"]);

    expect(audit()).toEqual([
      expect.objectContaining({
        env: "staging",
        method: "POST",
        path: "/accounts",
        accountId: "acc-2",
        pinnedBy: "--account-name",
        approval: "ticket:EVO-7",
        bodyKeys: ["name"],
        bodySha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        outcome: "ok",
        status: 200,
      }),
    ]);
  });

  it("carries the approval from phase 1 into the confirmed production write", async () => {
    seed({ activeEnv: "prod" });
    process.env.EVO_VOICE_APPROVAL = "ticket:EVO-9";

    await expect(run(["account", "create", "-f", bodyFile(), "--account-name", "Beta", "--quiet"]))
      .rejects.toMatchObject({ code: EXIT.CONFIRMATION_REQUIRED });
    const phase1 = lastJson();
    expect(phase1).toMatchObject({ approval: "ticket:EVO-9", account: { id: "acc-2", name: "Beta" } });

    delete process.env.EVO_VOICE_APPROVAL; // confirm may run in another process
    route({ "POST /accounts": () => json({ id: "new" }) });
    await run(["confirm", phase1.token, "--quiet"]);

    expect(audit()).toEqual([
      expect.objectContaining({ env: "prod", token: phase1.token, approval: "ticket:EVO-9", outcome: "ok" }),
    ]);
  });

  it("records failed writes too", async () => {
    seed();
    route({
      "POST /accounts": () => json({ responseStatus: { message: "boom" } }, 500),
    });
    await expect(run(["account", "create", "-f", bodyFile(), "--account-name", "Beta", "--quiet"])).rejects.toBeDefined();
    expect(audit()).toEqual([expect.objectContaining({ outcome: "error", error: expect.stringContaining("500") })]);
  }, 10_000);
});

describe("concurrency safety", () => {
  it("lets only one claim of a confirm token succeed", () => {
    recordPending(pendingAction("tok-1"));
    expect(claimPending("tok-1").token).toBe("tok-1");
    expect(() => claimPending("tok-1")).toThrow(expect.objectContaining({ code: EXIT.CONFIRM_TOKEN_INVALID }));
  });

  it("clears a stale lock and times out on a live one", () => {
    const file = path.join(tmpRoot, "x.json");
    fs.writeFileSync(`${file}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(withFileLock(file, () => "ran")).toBe("ran");
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    fs.writeFileSync(`${file}.lock`, "");
    expect(() => withFileLock(file, () => "never", { waitMs: 50 })).toThrow(expect.objectContaining({ code: EXIT.CONFIG }));
  });
});

it("never echoes a body file's content when it isn't JSON", async () => {
  seed();
  const secret = path.join(tmpRoot, "secret.txt");
  fs.writeFileSync(secret, "hunter2-very-secret");
  let message = "";
  try {
    await run(["account", "create", "-f", secret, "--account-name", "Acme", "--dry-run"]);
  } catch (err) {
    message = (err as Error).message;
  }
  expect(message).toContain("not valid JSON");
  expect(message).not.toContain("hunter2");
});

function pendingAction(token: string, extra: Partial<PendingAction> = {}): PendingAction {
  const now = new Date();
  return {
    token,
    env: "prod",
    baseUrl: PROD,
    accountId: "acc-2",
    accountName: "Beta",
    method: "POST",
    path: "/accounts",
    body: { name: "New" },
    action: "POST /accounts",
    summary: "Create account",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
    ...extra,
  };
}
