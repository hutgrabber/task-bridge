import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          // Test-only fixture. Not a real credential.
          BRIDGE_TOKEN: "test-fixture-token-0000",
          // Notion import tests (test/import/d1.test.ts) apply these with applyD1Migrations.
          TEST_MIGRATIONS: await readD1Migrations(fileURLToPath(new URL("./migrations/", import.meta.url))),
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
