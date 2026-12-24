import crypto from "node:crypto";

import {
  isProd,
  recordPending,
  type EnvName,
  type PendingAction,
  type RequestStateCheck,
  type ResolvedEnv,
} from "./config.js";
import { auditedWrite, describeBody } from "./audit.js";
import { CliError, EXIT } from "./exit-codes.js";
import { fingerprintJson, selectJsonFields } from "./fingerprint.js";
import { ssFetch, type RequestAuth } from "./http.js";
import { emit, type GlobalFlags } from "./output.js";
import { approvalRef, assertWritable } from "./policy.js";

export interface WriteRequest {
  method: "POST" | "PATCH" | "DELETE" | "PUT";
  path: string;
  query?: Record<string, string | number | string[]>;
  body?: unknown;
  precondition?: RequestStateCheck;
  verification?: RequestStateCheck;
  responseFields?: string[];
  /** Send it once: a server error is reported, never retried, because the write may have happened. */
  once?: boolean;
  /** Human-readable summary of the request, with account name in plain prose. */
  summary: string;
}

const TOKEN_BYTES = 6;        // 8 chars base64url
const TTL_MS = 5 * 60_000;    // 5 min

function newToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

/**
 * Runs a write request through the two-phase gate.
 *
 * - On staging: executes immediately.
 * - On prod: records the request, emits phase-1 JSON + stderr summary, exits 11.
 *
 * The exit-11 behavior is implemented by throwing CliError; the top-level
 * error handler maps it to the correct exit code.
 */
export async function executeWrite<T = unknown>(
  env: ResolvedEnv,
  auth: RequestAuth,
  req: WriteRequest,
  ctx: GlobalFlags,
): Promise<T | void> {
  assertWritable(`${req.method} ${req.path} (${req.summary})`);
  if (req.precondition) {
    await assertRequestState(env.profile.baseUrl, auth, req.precondition, "precondition");
  }
  if (isProd(env)) {
    const token = newToken();
    const now = new Date();
    const expires = new Date(now.getTime() + TTL_MS);
    const action: PendingAction = {
      token,
      env: env.name as EnvName,
      baseUrl: env.profile.baseUrl,
      accountId: env.profile.accountId,
      accountName: env.profile.accountName,
      method: req.method,
      path: req.path,
      query: req.query,
      body: req.body,
      precondition: req.precondition,
      verification: req.verification,
      responseFields: req.responseFields,
      once: req.once ? true : undefined,
      pinned: env.pinned ? true : undefined,
      approval: approvalRef(),
      action: `${req.method} ${req.path}`,
      summary: req.summary,
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
    };
    recordPending(action);

    const payload = {
      requiresConfirmation: true,
      token,
      expiresAt: action.expiresAt,
      action: action.action,
      env: action.env,
      account: action.accountName
        ? { id: action.accountId, name: action.accountName }
        : null,
      summary: req.summary,
      ...(action.approval ? { approval: action.approval } : {}),
    };

    // Emit phase-1 JSON to stdout (so agents can parse). --select is for the command's
    // result, not this reply: applied here it drops the token, and the caller can't confirm.
    emit(payload, { ...ctx, out: undefined, plain: false, select: undefined });

    // Human-readable copy to stderr.
    if (!ctx.quiet) {
      process.stderr.write(
        `\n⚠  PRODUCTION write requires confirmation.\n` +
        `   Action:  ${action.action}\n` +
        `   Account: ${action.accountName ?? "(unknown)"}\n` +
        `   Summary: ${req.summary}\n` +
        (action.approval
          ? `   Approval: ${action.approval}\n` +
            `\nCheck this against the approved ticket's scope. If it matches, run:\n` +
            `    evov confirm ${token} --approval "${action.approval}"\n` +
            `If it doesn't, don't confirm: escalate on the ticket.\n`
          : `\nShow the summary to the user, get explicit confirmation that this is\n` +
            `the right account and action, then run:\n` +
            `    evov confirm ${token}\n`) +
        `Token expires in 5 minutes.\n`,
      );
    }

    throw new CliError(EXIT.CONFIRMATION_REQUIRED, "");
  }

  // Staging — execute directly.
  const res = await auditedWrite({
    env: env.name,
    user: env.profile.loginUser ?? env.profile.user,
    accountId: env.profile.accountId,
    accountName: env.profile.accountName,
    pinnedBy: env.pinned?.source,
    method: req.method,
    path: req.path,
    query: req.query,
    ...describeBody(req.body),
    summary: req.summary,
    approval: approvalRef(),
  }, () => ssFetch<T>(req.method, req.path, {
    baseUrl: env.profile.baseUrl,
    auth,
    query: req.query as Record<string, string | number | boolean | string[] | undefined> | undefined,
    body: req.body,
    retry: req.once ? false : undefined,
  }));
  if (req.verification) {
    await assertRequestState(env.profile.baseUrl, auth, req.verification, "verification");
  }
  return res.data;
}

export async function assertRequestState(
  baseUrl: string,
  auth: RequestAuth,
  check: RequestStateCheck,
  stage: "precondition" | "verification",
): Promise<void> {
  const response = await ssFetch(check.method, check.path, {
    baseUrl,
    auth,
    query: check.query as Record<string, string | number | boolean | string[] | undefined> | undefined,
  });
  const actualHash = fingerprintJson(selectJsonFields(response.data, check.fields));
  if (actualHash !== check.expectedHash) {
    const message = stage === "precondition"
      ? `${check.description} changed after it was read. No write was sent; refetch, review the new diff, and retry.`
      : `The write was sent, but ${check.description} did not match the intended state afterward. Refetch before taking further action.`;
    throw new CliError(EXIT.CONFLICT, message);
  }
}
