import { describe, expect, it } from "vitest";
import { AREAS } from "../../src/db/schema";
import { mapArea } from "../../src/mapping/area";

describe("area (section 8.2)", () => {
  it("capitalizes every area", () => {
    const titles = AREAS.map((area) => mapArea({ area, account: "personal" }));
    expect(titles).toEqual(["Work", "Mentoring", "Bills", "Home", "Shopping", "Travel", "Blog", "Learning", "Personal"]);
  });
  it("explicit area wins over a work account", () => {
    expect(mapArea({ area: "mentoring", account: "work" })).toBe("Mentoring");
  });
  it("NULL area + work account → Work", () => {
    expect(mapArea({ area: null, account: "work" })).toBe("Work");
  });
  it("NULL area + personal account → null", () => {
    expect(mapArea({ area: null, account: "personal" })).toBeNull();
  });
});
