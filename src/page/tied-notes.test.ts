import { describe, expect, test } from "bun:test";
import type { OrgHead, OrgNoteJson } from "../view/org.ts";
import { touches } from "./tied-notes.ts";

const AGENT = "storm:fox-k7m2x";
const head = (file: string, source: string): OrgHead => ({
  file,
  start: 0,
  level: 1,
  todo: null,
  done: false,
  title: "A note",
  tags: [],
  inheritedTags: [],
  id: null,
  tie: { source, range: null, from: null },
});
const held: OrgNoteJson[] = [
  { ...head("inbox.org", `ama:${AGENT}`), text: "A note", version: "v1" },
];

describe("touches", () => {
  test("a full event touches every conversation", () => {
    expect(
      touches({ heads: [], files: [], problems: [], full: true }, [], AGENT),
    ).toBe(true);
  });

  test("a changed file that holds a note touches it, also when the note went", () => {
    expect(
      touches({ heads: [], files: ["inbox.org"], problems: [] }, held, AGENT),
    ).toBe(true);
  });

  test("a new note tied to the conversation or to one of its blocks touches it", () => {
    const change = (source: string) => ({
      heads: [head("journal.org", source)],
      files: ["journal.org"],
      problems: [],
    });
    expect(touches(change(`ama:${AGENT}#52040.0.mx7l3b2c`), [], AGENT)).toBe(
      true,
    );
    expect(touches(change("ama:storm:owl-a1b2c"), held, AGENT)).toBe(false);
  });
});
