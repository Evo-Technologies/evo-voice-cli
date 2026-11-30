import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Never read or write the developer's real OS credential store from tests;
    // tests that need saved passwords install an in-memory store.
    env: { EVO_VOICE_KEYRING: "off" },
  },
});
