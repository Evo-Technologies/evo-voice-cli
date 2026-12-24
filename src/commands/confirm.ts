import { Command } from "commander";

import { resolveLockedTenant } from "../accounts.js";
import { auditedWrite, describeBody } from "../audit.js";
import { requireSession } from "../auth-session.js";
import {
  claimPending,
  getPending,
  loadConfig,
  resolveActiveEnv,
  type EnvName,
} from "../config.js";
import { CliError, EXIT } from "../exit-codes.js";
import { addGlobalFlags } from "../global-flags.js";
import { selectJsonFields } from "../fingerprint.js";
import { ssFetch } from "../http.js";
import { emit, note, printBanner, type GlobalFlags } from "../output.js";
import { approvalRef, assertWritable, isContextLocked } from "../policy.js";
import { enforcePendingTenantGuard } from "../tenant-guard.js";
import { assertRequestState } from "../write-gate.js";

export function buildConfirmCommand(): Command {
  return addGlobalFlags(new Command("confirm"))
    .argument("<token>", "Token from a prior phase-1 response (exit 11)")
    .option("--approval <ref>", "What authorised this write (e.g. ticket:EVO-123); recorded in the audit log")
    .description("Execute a stored phase-1 write request (production two-phase confirmation)")
    .action(async (token: string, opts: { approval?: string }, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const pending = getPending(token);
      assertWritable(`confirm ${pending.action} (${pending.summary})`);
      await enforceLockedContext(pending.env, pending.accountId);
      enforcePendingTenantGuard(pending.env, pending.accountId, globals, !!pending.pinned);

      // Use the env the pending action was created against — not the current active env.
      const cfg = loadConfig();
      const env = resolveActiveEnv(cfg, pending.env as EnvName);
      const prof = requireSession(env, globals);
      // The banner names the tenant the token is bound to, which can differ from the
      // saved active tenant when the write was created with a pinned tenant.
      printBanner(
        pending.accountId
          ? { ...env, profile: { ...env.profile, accountId: pending.accountId, accountName: pending.accountName, accountChangedAt: pending.pinned ? undefined : env.profile.accountChangedAt } }
          : env,
        globals,
        prof.user,
      );

      note(`Executing ${pending.action} — ${pending.summary}`, globals);

      // Claim (check + mark used) atomically BEFORE issuing the request, so neither a
      // network hang nor a concurrent `confirm` of the same token can double-spend it.
      claimPending(token);

      if (pending.precondition) {
        await assertRequestState(pending.baseUrl, prof.auth, pending.precondition, "precondition");
      }

      const res = await auditedWrite({
        env: pending.env,
        user: prof.loginUser ?? prof.user,
        accountId: pending.accountId,
        accountName: pending.accountName,
        pinnedBy: pending.pinned ? "pinned" : undefined,
        method: pending.method,
        path: pending.path,
        query: pending.query,
        ...describeBody(pending.body),
        summary: pending.summary,
        approval: opts.approval ?? approvalRef() ?? pending.approval,
        token,
      }, () => ssFetch(pending.method, pending.path, {
        baseUrl: pending.baseUrl,
        auth: prof.auth,
        query: pending.query as Record<string, string | number | boolean | string[] | undefined> | undefined,
        body: pending.body,
        retry: pending.once ? false : undefined,
      }));

      if (pending.verification) {
        await assertRequestState(pending.baseUrl, prof.auth, pending.verification, "verification");
      }

      const projected = pending.responseFields ? selectJsonFields(res.data, pending.responseFields) : res.data;
      emit(projected ?? { ok: true, verified: !!pending.verification }, globals);
    });
}

/** Under EVO_VOICE_LOCK a token may only run in the locked env and tenant. */
async function enforceLockedContext(env: EnvName, accountId: string | undefined): Promise<void> {
  if (!isContextLocked()) return;
  const lockedEnv = process.env.EVO_VOICE_ENV?.trim();
  if (lockedEnv && lockedEnv !== env) {
    throw new CliError(EXIT.USAGE, `This token is for ${env}, but this process is locked to ${lockedEnv} (EVO_VOICE_LOCK).`);
  }
  const locked = await resolveLockedTenant(env);
  if (locked && locked.accountId !== accountId) {
    throw new CliError(
      EXIT.USAGE,
      `This token is for another tenant; this process is locked to ${locked.accountName} (EVO_VOICE_LOCK).`,
    );
  }
}
