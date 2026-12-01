import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only secrets and the migrations for test/setup.js. Never real values.
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_PASSWORD: "test-password-long-enough-123",
            SESSION_SECRET: "test-session-secret",
            IP_HASH_SALT: "test-salt",
            TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.js"] },
  };
});
