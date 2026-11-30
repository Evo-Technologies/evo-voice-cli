import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { cacheDir, withFileLock, type EnvName } from "./config.js";

/**
 * Every write the CLI executes (staging writes and production `confirm`) is
 * appended to a JSONL audit log: EVO_VOICE_AUDIT_LOG, or audit.jsonl in the
 * cache dir. With EVO_VOICE_APPROVAL (or `confirm --approval`) each entry
 * names the ticket that authorised it. Bodies are recorded as a hash plus
 * their top-level keys, not in full.
 */
export interface AuditEntry {
  at: string;
  env: EnvName;
  user?: string;
  accountId?: string;
  accountName?: string;
  pinnedBy?: string;
  method: string;
  path: string;
  query?: unknown;
  bodyKeys?: string[];
  bodySha256?: string;
  summary: string;
  approval?: string;
  token?: string;
  outcome: "ok" | "error";
  status?: number;
  error?: string;
}

export function auditLogPath(): string {
  return process.env.EVO_VOICE_AUDIT_LOG?.trim() || path.join(cacheDir(), "audit.jsonl");
}

export function describeBody(body: unknown): Pick<AuditEntry, "bodyKeys" | "bodySha256"> {
  if (body === undefined || body === null) return {};
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    bodyKeys: body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body as object) : undefined,
    bodySha256: crypto.createHash("sha256").update(text).digest("hex"),
  };
}

/** Appends one entry. A failure to log never fails the write that already happened. */
export function recordWrite(entry: Omit<AuditEntry, "at">): void {
  const file = auditLogPath();
  try {
    withFileLock(file, () => {
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
    });
  } catch (err) {
    process.stderr.write(`Warning: could not write the audit log ${file}: ${(err as Error).message}\n`);
  }
}

/** Runs an executed write and records its outcome. */
export async function auditedWrite<T>(
  entry: Omit<AuditEntry, "at" | "outcome" | "status" | "error">,
  send: () => Promise<{ status: number; data: T }>,
): Promise<{ status: number; data: T }> {
  try {
    const res = await send();
    recordWrite({ ...entry, outcome: "ok", status: res.status });
    return res;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordWrite({ ...entry, outcome: "error", error: message.slice(0, 300) });
    throw err;
  }
}
