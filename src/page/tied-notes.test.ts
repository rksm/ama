import { describe, expect, test } from "bun:test";
import type { OrgHead, OrgNoteJson } from "../view/org.ts";
import { followTiedNotes, touches } from "./tied-notes.ts";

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

test("an accept's text shows until the next read", async () => {
  const fetched = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ notes: held, defaultFile: "inbox.org" })) as never;
  try {
    let reads = 0;
    const notes = followTiedNotes(AGENT, new AbortController().signal, () => {
      reads++;
    });
    while (!notes.current()) await Bun.sleep(1);
    notes.wrote("inbox.org", 0, "A new title\nAnd its text");
    expect(notes.current()?.notes[0]).toMatchObject({
      title: "A new title",
      text: "A new title\nAnd its text",
    });
    notes.heard(undefined);
    while (reads < 3) await Bun.sleep(1);
    expect(notes.current()?.notes[0]?.title).toBe("A note");
  } finally {
    globalThis.fetch = fetched;
  }
});
