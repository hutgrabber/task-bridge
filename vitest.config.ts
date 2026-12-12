import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Test-only fixture. Not a real credential.
        bindings: { BRIDGE_TOKEN: "test-fixture-token-0000" },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
