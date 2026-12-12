import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read in Node.js; applied inside the Workers runtime by test/setup.ts.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // Test-only fixtures. Not real credentials.
          bindings: {
            BRIDGE_TOKEN: "test-fixture-token-0000",
            GITHUB_CLIENT_ID: "test-fixture-gh-client",
            GITHUB_CLIENT_SECRET: "test-fixture-gh-secret",
            ALLOWED_GITHUB_USER_ID: "1000001",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/setup.ts"],
    },
  };
});
