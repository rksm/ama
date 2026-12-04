import { expect, test } from "bun:test";
import {
  appendText,
  filterNotes,
  linksBetween,
  type Note,
  noteQuery,
  noteTitle,
  readNoteChange,
  readNoteDraft,
  readNoteFilters,
  sourceAgent,
  withTitle,
} from "./notes.ts";

const note = (over: Partial<Note>): Note => ({
  id: "n",
  body: "",
  labels: [],
  done: false,
  section: null,
  created: "2026-12-03T10:00:00.000Z",
  updated: "2026-12-03T10:00:00.000Z",
  sources: [],
  rev: "r",
  ...over,
});

test("linksBetween names, for each note, the notes whose text links it", () => {
  const links = linksBetween([
    note({
      id: "a",
      body: "See [B](ama:note:b), [B again](ama:note:b), and [me](ama:note:a).",
    }),
    note({ id: "c", body: "- [ ] [B](ama:note:b) and [x](ama:note:My%20x)" }),
    note({ id: "d", body: "Not a link: ama:note:b, and [agent](ama:storm:b)" }),
  ]);
  expect([...links]).toEqual([
    ["b", ["a", "c"]],
    ["My x", ["c"]],
  ]);
});

test("a note's title is its heading, or else its first words", () => {
  expect(noteTitle("# Relay plan\n\nText")).toBe("Relay plan");
  expect(noteTitle("## Not a title\n")).toBe("Not a title");
  expect(noteTitle("Check the **relay**. Then more")).toBe("Check the relay.");
  expect(noteTitle("\n- [ ] first task\n")).toBe("first task");
  expect(noteTitle("")).toBe("Empty note");
  expect(noteTitle("# \n")).toBe("Empty note");
});

test("withTitle replaces the heading or puts one before the text", () => {
  expect(withTitle("# Old\n\nText\n", "New")).toBe("# New\n\nText\n");
  expect(withTitle("Text\n", "New")).toBe("# New\n\nText\n");
  expect(withTitle("", "New")).toBe("# New\n");
  expect(withTitle("# Old\n", "New")).toBe("# New\n");
});

test("appendText adds a paragraph", () => {
  expect(appendText("# T\n\nOne\n\n", "  Two ")).toBe("# T\n\nOne\n\nTwo\n");
  expect(appendText("", "Two")).toBe("Two\n");
});

test("sourceAgent names the agent with its machine", () => {
  expect(sourceAgent("ama:storm:fox-k7m2x#81234.0.mif3k2l9")).toBe(
    "storm:fox-k7m2x",
  );
  expect(sourceAgent("ama:storm:fox-k7m2x")).toBe("storm:fox-k7m2x");
  expect(sourceAgent("ama:fox-k7m2x")).toBeNull();
  expect(sourceAgent("https://example.com")).toBeNull();
});

test("the filters read the query and filter the notes", () => {
  const { filters, errors } = readNoteFilters(
    new URLSearchParams(
      "agent=storm:fox-k7m2x&label=b,!c&state=all&search=Relay",
    ),
  );
  expect(errors).toEqual([]);
  expect(filters).toEqual({
    agent: "storm:fox-k7m2x",
    labels: ["!c", "b"],
    state: "all",
    search: "Relay",
  });
  expect(noteQuery(filters).toString()).toBe(
    "agent=storm%3Afox-k7m2x&label=%21c%2Cb&state=all&search=Relay",
  );
  const link = "ama:storm:fox-k7m2x#1.0.abc";
  const notes = [
    note({
      id: "1",
      body: "relay",
      labels: ["b"],
      sources: [{ link, agent: null, workspace: null, what: null }],
    }),
    note({
      id: "2",
      body: "relay",
      labels: ["b", "c"],
      sources: [{ link, agent: null, workspace: null, what: null }],
    }),
    note({ id: "3", body: "relay", labels: ["b"] }),
    note({
      id: "4",
      body: "other",
      labels: ["b"],
      sources: [{ link, agent: null, workspace: null, what: null }],
      done: true,
    }),
  ];
  expect(filterNotes(notes, filters).map((n) => n.id)).toEqual(["1"]);
  expect(
    filterNotes(notes, {
      agent: null,
      labels: [],
      state: "done",
      search: "",
    }).map((n) => n.id),
  ).toEqual(["4"]);
  expect(
    filterNotes(notes, {
      agent: null,
      labels: ["none"],
      state: "all",
      search: "",
    }),
  ).toEqual([]);
  expect(
    filterNotes(notes, { ...filters, agent: "fox-k7m2x", labels: [] }).map(
      (n) => n.id,
    ),
  ).toEqual(["1", "2"]);
  // The search finds a note by its section's name too.
  expect(
    filterNotes([note({ id: "5", section: "Ideas" }), ...notes], {
      agent: null,
      labels: [],
      state: "all",
      search: "idea",
    }).map((n) => n.id),
  ).toEqual(["5"]);
  for (const bad of ["agent=a:b#1", "state=open", "label=Bad", "label=none,b"])
    expect(readNoteFilters(new URLSearchParams(bad)).errors).toHaveLength(1);
});

test("a draft and a change are checked", () => {
  expect(readNoteDraft({})).toEqual({
    body: "",
    labels: [],
    done: false,
    section: null,
    sources: [],
  });
  expect(
    readNoteDraft({
      body: "# T",
      labels: ["a", "a"],
      sources: [{ link: "ama:fox-k7m2x#1.0.abc", what: "reply at 13:19" }],
    }),
  ).toEqual({
    body: "# T",
    labels: ["a"],
    done: false,
    section: null,
    sources: [{ link: "ama:fox-k7m2x#1.0.abc", what: "reply at 13:19" }],
  });
  expect(readNoteDraft({ section: "Ideas" })).toMatchObject({
    section: "Ideas",
  });
  for (const section of ["", " Ideas", "a\nb", "x".repeat(81), 3])
    expect(readNoteDraft({ section })).toBeString();
  const marked = { link: "ama:fox-k7m2x#1.0.abc", what: null, range: [3, 19] };
  expect(readNoteDraft({ sources: [marked] })).toMatchObject({
    sources: [marked],
  });
  for (const range of [[3, 3], [-1, 2], [1], [1.5, 2], "3-19", null])
    expect(readNoteDraft({ sources: [{ ...marked, range }] })).toBeString();
  expect(readNoteDraft({ labels: ["Bad"] })).toBeString();
  expect(readNoteDraft({ sources: [{ link: "https://x" }] })).toBeString();
  expect(
    readNoteDraft({ sources: [{ link: "ama:x", what: "a\nb" }] }),
  ).toBeString();
  expect(readNoteChange({ action: "edit", body: "x" })).toBeString();
  expect(readNoteChange({ action: "edit", body: "x", rev: "r" })).toEqual({
    action: "edit",
    rev: "r",
    body: "x",
  });
  expect(readNoteChange({ action: "append", text: " " })).toBeString();
  expect(readNoteChange({ action: "labels", add: ["a"] })).toEqual({
    action: "labels",
    add: ["a"],
    remove: [],
  });
  expect(readNoteChange({ action: "done", done: "yes" })).toBeString();
  expect(readNoteChange({ action: "delete" })).toEqual({ action: "delete" });
  expect(readNoteChange({ action: "rename" })).toBeString();
});
