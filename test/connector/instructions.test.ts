import { describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions";

describe("server instructions", () => {
  it("stays under 600 words", () => {
    const words = SERVER_INSTRUCTIONS.trim().split(/\s+/).length;
    expect(words).toBeLessThan(600);
  });

  it("carries the rules the brief requires", () => {
    for (const phrase of [
      "find_task_by_source",
      "list_tasks",
      "user_locked",
      "append_note",
      "needs_attention",
      "requested_by_sparsh",
      "Never reopen a task on your own",
      "6 or more digits",
      "links",
      "amounts of money",
    ]) {
      expect(SERVER_INSTRUCTIONS).toContain(phrase);
    }
  });
});
