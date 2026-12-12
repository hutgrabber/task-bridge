import { describe, expect, it } from "vitest";
import { NOTES_CAP } from "../../src/config";
import { buildThingsNotes, capNotes, notesPart, stripUrls } from "../../src/mapping/notes";
import { makeTask } from "./fixtures";

const ID = "01JF3Z8K6W2Q9N4R7T1V5X8Y0B";

describe("stripUrls", () => {
  it("removes http, https and www URLs and tidies spacing", () => {
    expect(stripUrls("See https://example.test/a?b=1 for details.")).toBe("See for details.");
    expect(stripUrls("Form at http://example.test.")).toBe("Form at.");
    expect(stripUrls("Portal www.example.test, then reply")).toBe("Portal, then reply");
    expect(stripUrls("Line one\nhttps://example.test/x\n\n\nLine two")).toBe("Line one\n\nLine two");
  });
  it("leaves text without URLs untouched", () => {
    expect(stripUrls("Plain  text  stays.")).toBe("Plain  text  stays.");
  });
});

describe("notes (section 8.5)", () => {
  it("matches the 8.7 example exactly", () => {
    const part = notesPart(makeTask({ notes: "They sent their resume and you sent the roles list." }));
    expect(buildThingsNotes(part, ID, "a3f9c21b7d04")).toBe(
      `They sent their resume and you sent the roles list.\n—\ntb:${ID}\nrev:a3f9c21b7d04`,
    );
  });

  it("empty notes: the trailer starts the text", () => {
    const part = notesPart(makeTask({ notes: "  " }));
    expect(part).toBe("");
    expect(buildThingsNotes(part, ID, "000000000000")).toBe(`—\ntb:${ID}\nrev:000000000000`);
  });

  it("notes that are only a URL become empty", () => {
    expect(notesPart(makeTask({ notes: "https://example.test/only" }))).toBe("");
  });

  it("adds Waiting on for tracking and waiting tasks", () => {
    expect(notesPart(makeTask({ kind: "tracking", status: "waiting", waiting_on: "Jordan", notes: "Asked on Monday." }))).toBe(
      "Asked on Monday.\nWaiting on: Jordan",
    );
    expect(notesPart(makeTask({ status: "waiting", waiting_on: "Jordan" }))).toBe("Waiting on: Jordan");
  });

  it("no Waiting on line for other tasks, or when waiting_on is empty", () => {
    expect(notesPart(makeTask({ waiting_on: "Jordan", notes: "x" }))).toBe("x");
    expect(notesPart(makeTask({ kind: "tracking", status: "waiting", waiting_on: " ", notes: "x" }))).toBe("x");
  });

  it("caps at NOTES_CAP characters, after URL stripping", () => {
    const long = "a".repeat(NOTES_CAP + 50);
    expect(notesPart(makeTask({ notes: long }))).toHaveLength(NOTES_CAP);
    const withUrl = `${"b".repeat(NOTES_CAP - 1)} https://example.test/long`;
    expect(notesPart(makeTask({ notes: withUrl }))).toBe("b".repeat(NOTES_CAP - 1));
  });

  it("cap does not split a surrogate pair", () => {
    const s = "a".repeat(NOTES_CAP - 1) + "\u{1F600}\u{1F600}";
    const capped = capNotes(s);
    expect(Array.from(capped)).toHaveLength(NOTES_CAP);
    expect(capped.endsWith("\u{1F600}")).toBe(true);
  });

  it("the trailer line is exactly U+2014", () => {
    const lines = buildThingsNotes("x", ID, "abc").split("\n");
    expect(lines[1]).toBe("—");
    expect(lines[1]?.codePointAt(0)).toBe(0x2014);
    expect(lines[2]).toMatch(/^tb:[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
