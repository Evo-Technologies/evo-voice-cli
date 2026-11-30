import fs from "node:fs";
import { createRequire } from "node:module";

import type { EnvName } from "./config.js";
import { CliError, EXIT } from "./exit-codes.js";

/**
 * Where passwords come from, in order:
 *
 * 1. The environment, for unattended hosts (agent gateways, CI):
 *      EVO_VOICE_<ENV>_USER / EVO_VOICE_<ENV>_PASSWORD[_FILE]   per env (PROD, STAGING)
 *      EVO_VOICE_USER       / EVO_VOICE_PASSWORD[_FILE]          any env
 *    The _FILE form reads a secret mount (systemd LoadCredential, Docker/K8s secrets).
 * 2. The OS credential store, for people at a desktop: Windows Credential
 *    Manager, macOS Keychain, or the Secret Service (gnome-keyring, KWallet) on
 *    Linux. On Linux the volatile kernel keyring is used only when
 *    EVO_VOICE_KEYRING=keyutils asks for it. EVO_VOICE_KEYRING=off disables the store.
 *
 * Passwords are never written to credentials.json.
 */
export interface PasswordStore {
  available(): boolean;
  get(env: EnvName, user: string): string | undefined;
  set(env: EnvName, user: string, password: string): void;
  remove(env: EnvName, user: string): boolean;
}

const SERVICE = "evo-voice-cli";

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}
type EntryOptions = { linux?: { store?: "secret-service" | "keyutils" } };
type EntryCtor = new (service: string, username: string, options?: EntryOptions) => KeyringEntry;

let entryCtor: EntryCtor | null | undefined;
let storeUsable: boolean | undefined;

function keyringSetting(): string {
  return process.env.EVO_VOICE_KEYRING?.trim().toLowerCase() ?? "";
}

function entryOptions(): EntryOptions | undefined {
  if (process.platform !== "linux") return undefined;
  // Without a pin the library silently falls back to the kernel keyring, which is
  // cleared on reboot and expires after a few idle days. Only use it when asked.
  return { linux: { store: keyringSetting() === "keyutils" ? "keyutils" : "secret-service" } };
}

function loadEntryCtor(): EntryCtor | null {
  if (entryCtor !== undefined) return entryCtor;
  if (["off", "0", "false", "disabled"].includes(keyringSetting())) return (entryCtor = null);
  try {
    const require = createRequire(import.meta.url);
    entryCtor = (require("@napi-rs/keyring") as { Entry: EntryCtor }).Entry;
  } catch {
    entryCtor = null; // Native module missing for this platform; degrade to "no saved password".
  }
  return entryCtor;
}

function entry(env: EnvName, user: string): KeyringEntry | null {
  const Ctor = loadEntryCtor();
  return Ctor ? new Ctor(SERVICE, `${env}:${user.trim().toLowerCase()}`, entryOptions()) : null;
}

const keyringStore: PasswordStore = {
  available() {
    if (storeUsable !== undefined) return storeUsable;
    const Ctor = loadEntryCtor();
    if (!Ctor) return (storeUsable = false);
    try {
      // On Linux, constructing an entry pinned to an unavailable store throws.
      new Ctor(SERVICE, "availability-probe", entryOptions());
      return (storeUsable = true);
    } catch {
      return (storeUsable = false);
    }
  },
  get(env, user) {
    try {
      return entry(env, user)?.getPassword() ?? undefined;
    } catch {
      return undefined;
    }
  },
  set(env, user, password) {
    const target = entry(env, user);
    if (!target) throw new Error("OS credential store is not available");
    target.setPassword(password);
  },
  remove(env, user) {
    try {
      return entry(env, user)?.deletePassword() ?? false;
    } catch {
      return false;
    }
  },
};

let override: PasswordStore | undefined;

/** Tests swap in an in-memory store so they never touch the real credential manager. */
export function setPasswordStoreForTests(store: PasswordStore | undefined): void {
  override = store;
  entryCtor = undefined;
  storeUsable = undefined;
}

export function passwordStore(): PasswordStore {
  return override ?? keyringStore;
}

function readSecret(name: string): string | undefined {
  const direct = process.env[name];
  if (direct) return direct;
  const file = process.env[`${name}_FILE`]?.trim();
  if (!file) return undefined;
  try {
    // Strip the trailing newline secret files usually end with; keep everything else.
    return fs.readFileSync(file, "utf8").replace(/\r?\n$/, "") || undefined;
  } catch (err) {
    throw new CliError(EXIT.CONFIG, `Can't read ${name}_FILE (${file}): ${(err as NodeJS.ErrnoException).code ?? "error"}`);
  }
}

/** Credentials supplied by the environment for one env; per-env variables win. */
export function envCredentials(env: EnvName): { user?: string; password?: string } {
  const prefix = `EVO_VOICE_${env.toUpperCase()}`;
  const user = process.env[`${prefix}_USER`]?.trim() || process.env.EVO_VOICE_USER?.trim() || undefined;
  const password = readSecret(`${prefix}_PASSWORD`) ?? readSecret("EVO_VOICE_PASSWORD");
  return { user, password };
}

/** True when the environment alone is enough to sign in to `env` (no login step needed). */
export function hasEnvCredentials(env: EnvName): boolean {
  const creds = envCredentials(env);
  return !!creds.user && !!creds.password;
}

/**
 * The password for `user` on `env`: from the environment when it belongs to that
 * user (or names no user), else from the OS credential store.
 */
export function lookupPassword(env: EnvName, user: string): string | undefined {
  const creds = envCredentials(env);
  if (creds.password && (!creds.user || creds.user.toLowerCase() === user.trim().toLowerCase())) {
    return creds.password;
  }
  return passwordStore().get(env, user);
}
