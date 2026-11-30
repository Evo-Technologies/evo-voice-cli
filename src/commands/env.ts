import { Command } from "commander";

import {
  ENV_DEFAULTS,
  authModeOf,
  hasCredentials,
  loadConfig,
  resolveActiveEnv,
  defaultEnvName,
  updateConfig,
  type EnvName,
} from "../config.js";
import { CliError, EXIT } from "../exit-codes.js";
import { addGlobalFlags } from "../global-flags.js";
import { emit, type GlobalFlags } from "../output.js";

export function buildEnvCommand(): Command {
  const cmd = new Command("env").description("Switch between Evo Voice environments (prod, staging)");

  addGlobalFlags(cmd.command("list"))
    .description("List configured envs with auth + active account info")
    .action((_opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const cfg = loadConfig();
      const rows = (Object.keys(ENV_DEFAULTS) as EnvName[]).map((name) => {
        const prof = cfg.envs[name];
        const authenticated = hasCredentials(prof, name);
        return {
          name,
          baseUrl: ENV_DEFAULTS[name].baseUrl,
          active: defaultEnvName(cfg) === name,
          authenticated,
          authMode: prof ? authModeOf(prof) : null,
          accountId: prof?.accountId ?? null,
          accountName: prof?.accountName ?? null,
          user: prof?.user ?? null,
        };
      });
      emit(rows, globals);
    });

  addGlobalFlags(cmd.command("use"))
    .argument("<name>", "Env name: prod or staging")
    .description("Set the persisted active env")
    .action((name: string, _opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      if (name !== "prod" && name !== "staging") {
        throw new CliError(EXIT.USAGE, `Unknown env "${name}". Valid: prod, staging.`);
      }
      const cfg = updateConfig((latest) => {
        latest.activeEnv = name;
        // Ensure the profile shell exists.
        if (!latest.envs[name]) latest.envs[name] = { baseUrl: ENV_DEFAULTS[name].baseUrl };
      });
      const env = resolveActiveEnv(cfg, name);
      emit({
        env: env.name,
        baseUrl: env.profile.baseUrl,
        accountName: env.profile.accountName ?? null,
        accountId: env.profile.accountId ?? null,
        authenticated: hasCredentials(env.profile, env.name),
        ...(process.env.EVO_VOICE_ENV ? { note: `EVO_VOICE_ENV=${process.env.EVO_VOICE_ENV} overrides the saved env in this shell.` } : {}),
      }, globals);
    });

  addGlobalFlags(cmd.command("current"))
    .description("Print the active env name")
    .action((_opts, command: Command) => {
      const globals = command.optsWithGlobals<GlobalFlags>();
      const cfg = loadConfig();
      emit({ env: defaultEnvName(cfg), source: process.env.EVO_VOICE_ENV ? "EVO_VOICE_ENV" : "saved" }, globals);
    });

  return cmd;
}
