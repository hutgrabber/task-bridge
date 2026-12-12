import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Test-only fixtures. Not real credentials.
        bindings: {
          BRIDGE_TOKEN: "test-fixture-token-0000",
          GITHUB_CLIENT_ID: "test-gh-client",
          GITHUB_CLIENT_SECRET: "test-gh-secret",
          ALLOWED_GITHUB_USER_ID: "1000001",
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
