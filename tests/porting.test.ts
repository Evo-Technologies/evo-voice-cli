import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildConfirmCommand } from "../src/commands/confirm.js";
import { buildPortingCommand } from "../src/commands/porting.js";
import { ENV_DEFAULTS, pendingPath, saveConfig, type PendingAction } from "../src/config.js";
import { EXIT } from "../src/exit-codes.js";

const fetchMock = vi.fn();
let tmpRoot: string;
let stdoutSpy: { mockRestore(): void };

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evov-porting-"));
  process.env.EVO_VOICE_CONFIG_DIR = path.join(tmpRoot, "config");
  process.env.EVO_VOICE_CACHE_DIR = path.join(tmpRoot, "cache");
  process.env.EVO_VOICE_NO_BANNER = "1";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  stdoutSpy.mockRestore();
  delete process.env.EVO_VOICE_CONFIG_DIR;
  delete process.env.EVO_VOICE_CACHE_DIR;
  delete process.env.EVO_VOICE_NO_BANNER;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function seedConfig(envName: "prod" | "staging" = "staging"): void {
  const now = new Date().toISOString();
  saveConfig({
    activeEnv: envName,
    envs: {
      [envName]: {
        baseUrl: ENV_DEFAULTS[envName].baseUrl, user: "user@example.test", cookies: { "ss-id": "cookie" },
        accountId: "acc-1", accountName: "Acme", tenantConfirmedAt: now, lastTenantActivityAt: now,
      },
    },
  });
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const run = async (args: string[], command = buildPortingCommand()): Promise<void> => {
  command.exitOverride();
  await command.parseAsync(args, { from: "user" });
};
const url = (call: number): URL => new URL(String(fetchMock.mock.calls[call][0]));
const PORT = { phoneNumbers: [{ phoneNumber: "+15551230001", pin: "4321" }], customerName: "Acme", accountNumber: "ACCT-998877", documentIds: ["RD1"] };
const bodyFile = (value: unknown): string => {
  const file = path.join(tmpRoot, "port.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const pending = (): PendingAction => Object.values((JSON.parse(fs.readFileSync(pendingPath(), "utf8")) as { actions: Record<string, PendingAction> }).actions)[0];

describe("porting", () => {
  it("reads portability and requests for the active account", async () => {
    seedConfig();
    fetchMock.mockImplementation(async () => json({ phoneNumbers: [], requests: [] }));
    await run(["portability", "--phone-number", "+15551230001", "--phone-number", "+15551230002"]);
    expect(url(0).pathname).toBe("/porting/portability");
    expect(url(0).searchParams.get("accountId")).toBe("acc-1");
    expect(url(0).searchParams.get("phoneNumbers")).toBe("+15551230001,+15551230002");
    await run(["request", "list", "--status", "In Progress", "--page-size", "100"]);
    expect(url(1).pathname).toBe("/porting/requests");
    expect(Object.fromEntries(url(1).searchParams)).toEqual({ accountId: "acc-1", status: "In Progress", pageSize: "100" });
    await run(["request", "get", "KW1"]);
    expect(url(2).pathname).toBe("/porting/requests/KW1");
    expect(url(2).searchParams.get("accountId")).toBe("acc-1");
    await expect(run(["portability"])).rejects.toMatchObject({ code: EXIT.USAGE });
  });

  it("uploads the bill as a file for the active account", async () => {
    seedConfig();
    fetchMock.mockResolvedValue(json({ id: "RD1" }));
    const bill = path.join(tmpRoot, "bill.pdf");
    fs.writeFileSync(bill, "%PDF-1.4 bill");
    await run(["document", "upload", bill, "--name", "Bill December.pdf"]);
    expect(url(0).pathname).toBe("/porting/documents");
    const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData;
    expect(form.get("accountId")).toBe("acc-1");
    const file = form.get("file") as File;
    expect([file.name, file.type, await file.text()]).toEqual(["Bill December.pdf", "application/pdf", "%PDF-1.4 bill"]);
  });

  it("holds a filing for confirmation, with no PIN or account number in the summary", async () => {
    seedConfig("prod");
    await expect(run(["request", "create", "-f", bodyFile(PORT), "--quiet"])).rejects.toMatchObject({ code: EXIT.CONFIRMATION_REQUIRED });
    expect(fetchMock).not.toHaveBeenCalled();
    const action = pending();
    expect(action).toMatchObject({ method: "POST", path: "/porting/requests", once: true, body: { ...PORT, accountId: "acc-1" } });
    expect(action.summary).toContain("+15551230001");
    expect(action.summary).not.toMatch(/4321|998877/);
  });

  it("sends a filing once: a server error is never retried", async () => {
    seedConfig("prod");
    await expect(run(["request", "create", "-f", bodyFile(PORT), "--quiet"])).rejects.toMatchObject({ code: EXIT.CONFIRMATION_REQUIRED });
    fetchMock.mockImplementation(async () => json({ responseStatus: { message: "Twilio didn't answer" } }, 502));
    await expect(run([pending().token, "--quiet"], buildConfirmCommand())).rejects.toMatchObject({ code: EXIT.RETRYABLE });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The same where nothing is confirmed first.
    seedConfig();
    fetchMock.mockClear();
    await expect(run(["request", "create", "-f", bodyFile(PORT)])).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(run(["request", "create", "-f", bodyFile(PORT), "--force"])).rejects.toMatchObject({ code: EXIT.RETRYABLE });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never files into another account than the active one", async () => {
    seedConfig("prod");
    await expect(run(["request", "create", "-f", bodyFile({ ...PORT, accountId: "acc-2" })])).rejects.toMatchObject({ code: EXIT.USAGE });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("has no command that cancels a port", () => {
    const request = buildPortingCommand().commands.find((c) => c.name() === "request");
    expect(request?.commands.map((c) => c.name()).sort()).toEqual(["create", "get", "list"]);
  });
});
