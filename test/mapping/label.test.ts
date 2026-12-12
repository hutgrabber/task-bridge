import { describe, expect, it } from "vitest";
import { formatWallLabel } from "../../src/time";

describe("formatWallLabel (src/time.ts)", () => {
  it.each([
    ["2026-12-02", 12, 0, "Wed Dec 2, 12:00 PM"],
    ["2026-12-04", 7, 0, "Fri Dec 4, 7:00 AM"],
    ["2026-01-01", 0, 5, "Thu Jan 1, 12:05 AM"],
    ["2026-03-08", 3, 30, "Sun Mar 8, 3:30 AM"],
    ["2026-11-28", 23, 59, "Sat Nov 28, 11:59 PM"],
    ["2026-06-15", 13, 7, "Mon Jun 15, 1:07 PM"],
  ])("%s %i:%i → %s", (date, h, m, label) => {
    expect(formatWallLabel(date, h, m)).toBe(label);
  });
  it("throws on an invalid date", () => {
    expect(() => formatWallLabel("2026-02-30", 9, 0)).toThrow();
  });
});
