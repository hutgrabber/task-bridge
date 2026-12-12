import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach } from "vitest";

// Migrations are recorded in d1_migrations, so re-applying per file is a no-op.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Every test starts from empty tables, whatever storage isolation the plugin provides.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM task_events"),
    env.DB.prepare("DELETE FROM tasks"),
    env.DB.prepare("DELETE FROM oauth_budget"),
    env.DB.prepare("DELETE FROM sqlite_sequence WHERE name = 'task_events'"),
  ]);
});
