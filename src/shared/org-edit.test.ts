import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Heading, type Org, parseOrg } from "./org.ts";
import { type OrgDate, readDate } from "./org-date.ts";
import {
  addHeading,
  changeLevel,
  changeSubtreeLevel,
  clearDone,
  cutSubtree,
  cutSubtreeAt,
  cycleTodo,
  firstOpenWord,
  insertTimestamp,
  moveSubtree,
  newHeading,
  newHeadingAfter,
  noteText,
  OrgEditError,
  type OutlineEdit,
  pasteSubtree,
  putSubtree,
  replaceNoteText,
  setDone,
  setPlanning,
  setPriority,
  setProperty,
  setTags,
  shiftPriority,
  ticked,
  tieProperties,
  timestamp,
  toggleHeading,
} from "./org-edit.ts";

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures/org", name), "utf8");

/** The time of the CLOSED dates in fixtures/org/emacs. */
const TIME = new Date(2026, 11, 5, 17, 40);
const CLOSED = "CLOSED: [2026-12-05 Sat 17:40]";

const first = (org: Org): Heading => org.headings[0] as Heading;

/** A heading's line with its tags at their column: they end at column 77. */
const tagged = (head: string, tags: string): string =>
  `${head.padEnd(77 - tags.length)}${tags}`;

/** The parsed text's heading whose title starts so. */
function titled(org: Org, title: string): Heading {
  const heading = org.headings.find((h) => h.title.startsWith(title));
  if (!heading) throw new Error(`no heading ${title}`);
  return heading;
}

/** The text after `edit` ran on its first heading. */
const edited = (text: string, edit: (org: Org, heading: Heading) => string) => {
  const org = parseOrg(text);
  return edit(org, first(org));
};

/**
 * The text after `edit` ran on each heading whose title holds "Target", one
 * after the other, as fixtures/org/emacs/make.el runs Emacs's edit on each.
 */
function onTargets(
  text: string,
  edit: (org: Org, heading: Heading) => string,
): string {
  const targets = (org: Org) =>
    org.headings.filter((h) => h.title.includes("Target"));
  const count = targets(parseOrg(text)).length;
  expect(count).toBeGreaterThan(4);
  for (let k = 0; k < count; k++) {
    const org = parseOrg(text);
    text = edit(org, targets(org)[k] as Heading);
  }
  return text;
}

test("a done note is as Emacs writes it: the word, the tags' column, and the CLOSED date", () => {
  expect(
    onTargets(fixture("emacs/done.org"), (o, h) => setDone(o, h, TIME)),
  ).toBe(fixture("emacs/done.emacs.org"));
});

test("a note that is open again is as Emacs writes it: with the first open word and without the CLOSED date", () => {
  expect(onTargets(fixture("emacs/reopen.org"), clearDone)).toBe(
    fixture("emacs/reopen.emacs.org"),
  );
});

test("the done word and its date, at the edges", () => {
  const done = (text: string) => edited(text, (o, h) => setDone(o, h, TIME));
  const open = (text: string) => edited(text, clearDone);
  // A heading at the end of a text without a line break.
  expect(done("* Fire the tiles")).toBe(`* DONE Fire the tiles\n${CLOSED}\n`);
  expect(open(`* DONE Fire the tiles\n${CLOSED}`)).toBe(
    "* TODO Fire the tiles\n",
  );
  expect(open("* DONE Fire the tiles")).toBe("* TODO Fire the tiles");
  // A file without an open word: the note has no word afterwards.
  expect(open("#+TODO: | DONE\n* DONE Fire\n")).toBe(
    "#+TODO: | DONE\n* Fire\n",
  );
  // An older CLOSED date goes.
  expect(done("* TODO Fire\nCLOSED: [2026-12-01 Tue 09:15]\n")).toBe(
    `* DONE Fire\n${CLOSED}\n`,
  );
  // Only the line right after the heading's is its planning line.
  expect(done("* TODO Fire\n\nSCHEDULED: <2026-12-07 Mon>\n")).toBe(
    `* DONE Fire\n${CLOSED}\n\nSCHEDULED: <2026-12-07 Mon>\n`,
  );
  // A word that is not a done word stays at a clear, and so does the text.
  expect(open("* TODO Fire\nSCHEDULED: <2026-12-07 Mon>\n")).toBe(
    "* TODO Fire\nSCHEDULED: <2026-12-07 Mon>\n",
  );
  expect(open("* Fire\ntext\n")).toBe("* Fire\ntext\n");
  // A heading with child headings: only its own two lines change.
  expect(done("* TODO Fire :kiln:\ntext\n** TODO Load\n")).toBe(
    `${tagged("* DONE Fire", ":kiln:")}\n${CLOSED}\ntext\n** TODO Load\n`,
  );
});

test("the done word is DONE, or else the file's last done word", () => {
  const done = (text: string) => edited(text, (o, h) => setDone(o, h, TIME));
  expect(done("#+TODO: OPEN | FIXED WONTFIX\n* OPEN Fire\n")).toBe(
    `#+TODO: OPEN | FIXED WONTFIX\n* WONTFIX Fire\n${CLOSED}\n`,
  );
  expect(done("#+TODO: OPEN | DONE WONTFIX\n* Fire\n")).toBe(
    `#+TODO: OPEN | DONE WONTFIX\n* DONE Fire\n${CLOSED}\n`,
  );
  // The caller's words, for a file without a #+TODO line.
  const words = { open: ["TODO"], done: ["DONE", "MAYBE"] };
  const org = parseOrg("* MAYBE Fire\n", words);
  expect(clearDone(org, first(org))).toBe("* TODO Fire\n");
  expect(() => done("#+TODO:\n* Fire\n")).toThrow("no done word");
});

test("a heading's tags are where Emacs puts them", () => {
  const tags = ["replay", "flaky"];
  expect(
    onTargets(fixture("emacs/tags.org"), (o, h) => setTags(o, h, tags)),
  ).toBe(fixture("emacs/tags.emacs.org"));
  expect(
    onTargets(fixture("emacs/untag.org"), (o, h) => setTags(o, h, [])),
  ).toBe(fixture("emacs/untag.emacs.org"));
});

test("the tags, at the edges", () => {
  const tag = (text: string, tags: string[]) =>
    edited(text, (o, h) => setTags(o, h, tags));
  // The tags end at column 77, at the end of a text too.
  expect(tag("* Fire the tiles", ["a"])).toBe(
    `* Fire the tiles${" ".repeat(58)}:a:`,
  );
  expect(tag("* Fire the tiles", ["a"])).toBe(
    tagged("* Fire the tiles", ":a:"),
  );
  expect(tag("* Fire the tiles", ["a"])).toHaveLength(77);
  expect(tag("* Fire :old:\ntext\n** Load :kiln:\n", [])).toBe(
    "* Fire\ntext\n** Load :kiln:\n",
  );
  // A heading without a title, as Emacs writes it.
  expect(tag("* \n", ["a"])).toBe(`*${" ".repeat(73)}:a:\n`);
  expect(tag("* TODO\n", ["b"])).toBe(`* TODO${" ".repeat(68)}:b:\n`);
  expect(tag("* :a:\n", [])).toBe("* \n");
  expect(() => tag("* Fire\n", ["needs-review"])).toThrow(
    '"needs-review" is no tag',
  );
  expect(() => tag("* Fire\n", ["a b"])).toThrow("is no tag");
});

test("a property is as Emacs writes it: its line, its place, and a new drawer", () => {
  const set = (org: Org, heading: Heading) => {
    const text = setProperty(org, heading, "ID", "target-k7m2x");
    const next = parseOrg(text);
    return setProperty(
      next,
      next.headings[heading.index] as Heading,
      "AMA_FROM",
      "reply at 14:12 · glaze tests",
    );
  };
  expect(onTargets(fixture("emacs/property.org"), set)).toBe(
    fixture("emacs/property.emacs.org"),
  );
});

test("a property, at the edges", () => {
  const set = (text: string, key: string, value: string) =>
    edited(text, (o, h) => setProperty(o, h, key, value));
  // A heading at the end of a text without a line break.
  expect(set("* Fire", "ID", "fire-k7m2x")).toBe(
    "* Fire\n:PROPERTIES:\n:ID:       fire-k7m2x\n:END:\n",
  );
  expect(set("* Fire\n:PROPERTIES:\n:ID: old\n:END:", "ID", "new")).toBe(
    "* Fire\n:PROPERTIES:\n:ID:       new\n:END:",
  );
  expect(set("* Fire\n:PROPERTIES:\n:END:", "ID", "new")).toBe(
    "* Fire\n:PROPERTIES:\n:ID:       new\n:END:",
  );
  // The drawer goes before the text and the child headings.
  expect(set("* Fire\ntext\n** Load\n", "ID", "x")).toBe(
    "* Fire\n:PROPERTIES:\n:ID:       x\n:END:\ntext\n** Load\n",
  );
  // A value without text, and one with spaces around it.
  expect(set("* Fire\n", "EMPTY", "")).toBe(
    "* Fire\n:PROPERTIES:\n:EMPTY:\n:END:\n",
  );
  expect(set("* Fire\n", "AMA_SOURCE", "  ama:storm:glaze#1.0.a  ")).toBe(
    "* Fire\n:PROPERTIES:\n:AMA_SOURCE: ama:storm:glaze#1.0.a\n:END:\n",
  );
  // A key that is the start of another key is another key.
  expect(set("* Fire\n:PROPERTIES:\n:IDS: a b\n:END:\n", "ID", "x")).toBe(
    "* Fire\n:PROPERTIES:\n:IDS: a b\n:ID:       x\n:END:\n",
  );
  for (const key of ["", "a b", "a:b", "END", "properties"]) {
    expect(() => set("* Fire\n", key, "x")).toThrow("is no key of a property");
  }
  expect(() => set("* Fire\n", "ID", "a\nb")).toThrow("one line");
});

test("a new heading with its drawer, as the example of ORG-NOTES.org's Files", () => {
  const note = {
    todo: "TODO",
    title: "How does it pick its speed?",
    tags: ["replay"],
    properties: {
      ID: "how-does-it-pick-its-speed-u7i3o",
      ...tieProperties({
        source: "ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
        range: [114, 188],
        from: "reply at 14:12 · cache eviction",
      }),
    },
    text: "#+begin_quote\n--speed 1.0 is real time\n#+end_quote\nDoes it sleep through the gaps?\n- [ ] Read =tools/replay/clock.rs=\n",
  };
  const org = parseOrg("#+title: Inbox\n\n* An older note\nIts text.\n");
  const text = addHeading(org, null, note);
  expect(text).toBe(
    [
      "#+title: Inbox",
      "",
      "* An older note",
      "Its text.",
      "",
      tagged("* TODO How does it pick its speed?", ":replay:"),
      ":PROPERTIES:",
      ":ID:       how-does-it-pick-its-speed-u7i3o",
      ":AMA_SOURCE: ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
      ":AMA_RANGE: 114-188",
      ":AMA_FROM: reply at 14:12 · cache eviction",
      ":END:",
      "#+begin_quote",
      "--speed 1.0 is real time",
      "#+end_quote",
      "Does it sleep through the gaps?",
      "- [ ] Read =tools/replay/clock.rs=",
      "",
    ].join("\n"),
  );
  expect(parseOrg(text).headings[1]).toMatchObject({
    level: 1,
    todo: "TODO",
    title: note.title,
    tags: ["replay"],
    id: "how-does-it-pick-its-speed-u7i3o",
    tie: {
      source: "ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
      range: [114, 188],
      from: "reply at 14:12 · cache eviction",
    },
  });
  // Under a heading it is the last child, one level deeper, and so are the
  // headings of its text.
  const under = addHeading(org, first(org), {
    title: "A child",
    text: "** Its own child\ntext",
  });
  expect(under).toBe(
    "#+title: Inbox\n\n* An older note\nIts text.\n** A child\n*** Its own child\ntext\n",
  );
});

test("the empty lines around a new subtree follow the text", () => {
  const add = (text: string, parent: string | null) => {
    const org = parseOrg(text);
    return addHeading(org, parent === null ? null : titled(org, parent), {
      title: "New",
    });
  };
  // A text without empty lines between its headings gets none.
  expect(add("* A\ntext\n* B\ntext\n", null)).toBe(
    "* A\ntext\n* B\ntext\n* New\n",
  );
  expect(add("* A\ntext\n* B\ntext\n", "A")).toBe(
    "* A\ntext\n** New\n* B\ntext\n",
  );
  // One goes before the new heading when one stands before its sibling above.
  expect(add("* A\ntext\n\n* B\ntext\n", null)).toBe(
    "* A\ntext\n\n* B\ntext\n\n* New\n",
  );
  expect(add("* A\n\n** a1\n\n** a2\n* B\n", "A")).toBe(
    "* A\n\n** a1\n\n** a2\n\n** New\n* B\n",
  );
  // The next heading keeps its empty line.
  expect(add("* A\ntext\n\n* B\ntext\n", "A")).toBe(
    "* A\ntext\n\n** New\n\n* B\ntext\n",
  );
  expect(add("* A\n** a1\n\n* B\n", "A")).toBe("* A\n** a1\n\n** New\n\n* B\n");
  // At the end of a text, the empty lines that are there stay before it.
  expect(add("#+title: Inbox\n\n", null)).toBe("#+title: Inbox\n\n* New\n");
  expect(add("#+title: Inbox\n", null)).toBe("#+title: Inbox\n* New\n");
  expect(add("* A\n\n* B\n\n\n", null)).toBe("* A\n\n* B\n\n\n* New\n");
  // A text without a line break at its end, and one without any text.
  expect(add("* A\ntext", null)).toBe("* A\ntext\n* New\n");
  expect(add("* A\n\n* B", null)).toBe("* A\n\n* B\n\n* New\n");
  expect(add("* A", "A")).toBe("* A\n** New\n");
  expect(add("", null)).toBe("* New\n");
});

test("a cut returns the text without the subtree, and the subtree", () => {
  const text = "* A\na\n\n* B :x:\nb\n** B1\nb1\n\n* C\nc\n";
  const org = parseOrg(text);
  expect(cutSubtree(org, titled(org, "B"))).toEqual({
    text: "* A\na\n\n* C\nc\n",
    subtree: "* B :x:\nb\n** B1\nb1\n\n",
  });
  expect(cutSubtree(org, titled(org, "B1"))).toEqual({
    text: "* A\na\n\n* B :x:\nb\n* C\nc\n",
    subtree: "** B1\nb1\n\n",
  });
  expect(cutSubtree(org, titled(org, "C"))).toEqual({
    text: "* A\na\n\n* B :x:\nb\n** B1\nb1\n\n",
    subtree: "* C\nc\n",
  });
  // The last heading of a text without a line break at its end.
  const open = parseOrg("* A\n* B");
  expect(cutSubtree(open, titled(open, "B"))).toEqual({
    text: "* A\n",
    subtree: "* B",
  });
});

test("a put shifts the stars of the subtree's headings, as Emacs's demote and promote do", () => {
  // The subtree of each Target heading, one level deeper and back.
  const before = parseOrg(fixture("emacs/demote.org"));
  const demoted = parseOrg(fixture("emacs/demote.emacs.org"));
  const promoted = parseOrg(fixture("emacs/promote.emacs.org"));
  const parent = parseOrg("* Parent\n");
  const empty = parseOrg("");
  const subtree = (org: Org, k: number) => {
    const heading = org.headings[k] as Heading;
    return org.text.slice(heading.start, heading.end).trimEnd();
  };
  let count = 0;
  before.headings.forEach((heading, k) => {
    if (!heading.title.includes("Target")) return;
    count++;
    expect(putSubtree(parent, first(parent), subtree(before, k))).toBe(
      `* Parent\n${subtree(demoted, k)}\n`,
    );
    expect(putSubtree(empty, null, subtree(demoted, k))).toBe(
      `${subtree(promoted, k)}\n`,
    );
  });
  expect(count).toBe(2);
});

test("a put, at the edges", () => {
  const org = parseOrg("* A\n** A1\n* B\n");
  // A subtree at its level stays as it is, character for character.
  expect(putSubtree(org, null, "*  C   :x:\nc\n** C1")).toBe(
    "* A\n** A1\n* B\n*  C   :x:\nc\n** C1\n",
  );
  // It goes in without the empty lines at its end.
  expect(putSubtree(org, titled(org, "A1"), "* C\nc\n\n\n")).toBe(
    "* A\n** A1\n*** C\nc\n* B\n",
  );
  // From a deeper level up, with a level that the subtree skips.
  expect(putSubtree(org, titled(org, "B"), "**** C\n****** C1\n")).toBe(
    "* A\n** A1\n* B\n** C\n**** C1\n",
  );
  for (const none of ["", "text\n* C\n", "* C\n* D\n", "** C\n* D\n"]) {
    expect(() => putSubtree(org, null, none)).toThrow(
      "a subtree is one heading",
    );
  }
});

test("a delete and a move are a cut and a put (D30, D31)", () => {
  const notes = parseOrg(
    "* Keep\n\n* TODO Drop :x:\ntext\n** Child\n\n* Last\n",
  );
  const { text, subtree } = cutSubtree(notes, titled(notes, "Drop"));
  expect(text).toBe("* Keep\n\n* Last\n");
  // The caller names where the note came from, on the subtree's own heading.
  const cut = parseOrg(subtree);
  const marked = setProperty(
    cut,
    first(cut),
    "AMA_DELETED_FROM",
    "inbox.org [2026-12-05 Sat 17:40]",
  );
  const trash = parseOrg("#+title: Trash\n\n* An older one\n");
  expect(putSubtree(trash, null, marked)).toBe(
    [
      "#+title: Trash",
      "",
      "* An older one",
      "",
      // At its level, the subtree stays as it is, character for character.
      "* TODO Drop :x:",
      ":PROPERTIES:",
      ":AMA_DELETED_FROM: inbox.org [2026-12-05 Sat 17:40]",
      ":END:",
      "text",
      "** Child",
      "",
    ].join("\n"),
  );
});

test("a note's title and text for a card's edit, and the replace of both", () => {
  const text = [
    "* Kiln",
    "",
    tagged("** TODO Test the wash", ":test:"),
    "SCHEDULED: <2026-12-07 Mon>",
    ":PROPERTIES:",
    ":ID:       test-the-wash-u7i3o",
    ":END:",
    "#+begin_quote",
    "2 percent is enough",
    "#+end_quote",
    "Does it run?",
    "*** A child",
    "Its text.",
    "",
    "** Next",
    "",
  ].join("\n");
  const org = parseOrg(text);
  const wash = titled(org, "Test the wash");
  // The title, and under it the text with the child headings, without the
  // empty lines at the subtree's end.
  expect(noteText(org, wash)).toBe(
    "Test the wash\n#+begin_quote\n2 percent is enough\n#+end_quote\nDoes it run?\n*** A child\nIts text.",
  );
  expect(noteText(org, titled(org, "Kiln"))).toStartWith(
    "Kiln\n\n** TODO Test the wash",
  );
  expect(noteText(org, titled(org, "Next"))).toBe("Next");
  // The same text back changes nothing.
  for (const heading of org.headings) {
    expect(replaceNoteText(org, heading, noteText(org, heading))).toBe(text);
  }
  // An edit changes the title and the text, and nothing else of the heading.
  const changed = replaceNoteText(
    org,
    wash,
    "Test the cobalt wash\nIt runs at cone 6.\n\n*** Another child\n\n\n",
  );
  expect(changed).toBe(
    [
      "* Kiln",
      "",
      tagged("** TODO Test the cobalt wash", ":test:"),
      "SCHEDULED: <2026-12-07 Mon>",
      ":PROPERTIES:",
      ":ID:       test-the-wash-u7i3o",
      ":END:",
      "It runs at cone 6.",
      "",
      "*** Another child",
      "",
      "** Next",
      "",
    ].join("\n"),
  );
  expect(titled(parseOrg(changed), "Test the cobalt")).toMatchObject({
    todo: "TODO",
    tags: ["test"],
    id: "test-the-wash-u7i3o",
    planning: { scheduled: "<2026-12-07 Mon>" },
  });
  // A title alone leaves the note without text.
  expect(replaceNoteText(org, wash, "Wash")).toBe(
    [
      "* Kiln",
      "",
      tagged("** TODO Wash", ":test:"),
      "SCHEDULED: <2026-12-07 Mon>",
      ":PROPERTIES:",
      ":ID:       test-the-wash-u7i3o",
      ":END:",
      "",
      "** Next",
      "",
    ].join("\n"),
  );
});

test("the replace of a note's text, at the edges", () => {
  const replace = (text: string, to: string) =>
    edited(text, (o, h) => replaceNoteText(o, h, to));
  // A heading at the end of a text without a line break.
  expect(replace("* Fire", "Fire the tiles\nat cone 6")).toBe(
    "* Fire the tiles\nat cone 6\n",
  );
  expect(replace("* Fire\n:PROPERTIES:\n:ID: x\n:END:", "Fire\ntext")).toBe(
    "* Fire\n:PROPERTIES:\n:ID: x\n:END:\ntext\n",
  );
  expect(replace("* Fire\ntext", "Fire")).toBe("* Fire\n");
  expect(replace("* Fire", "Fire")).toBe("* Fire");
  // The empty lines of the text stay, at its start and inside.
  expect(replace("* Fire\n\nold\n\n* Next\n", "Fire\n\nnew\n\nmore\n")).toBe(
    "* Fire\n\nnew\n\nmore\n\n* Next\n",
  );
  expect(edited("* Fire\n\nold\n", noteText)).toBe("Fire\n\nold");
  // A note without a title.
  expect(replace("* TODO Fire\ntext\n", "\ntext")).toBe("* TODO\ntext\n");
});

test("an edit refuses what org would read as something else", () => {
  const org = parseOrg("* Kiln\n** Fire\ntext\n** TODO Load :x:\n");
  const fire = titled(org, "Fire");
  const replace = (to: string) => () => replaceNoteText(org, fire, to);
  // A title that reads as a TODO word or as tags.
  expect(replace("TODO fire it")).toThrow(
    'org reads "** TODO fire it" as the TODO word TODO, the title "fire it", and the tags none',
  );
  expect(replace("Fire :kiln:")).toThrow("and the tags kiln");
  expect(replace("DONE")).toThrow("the TODO word DONE");
  // The same title on a heading that has its own word and tags is no harm.
  expect(
    replaceNoteText(org, titled(org, "Load"), "DONE loading :y:"),
  ).toContain(`${tagged("** TODO DONE loading :y:", ":x:")}\n`);
  // A heading at the note's level or above would end the note.
  expect(replace("Fire\ntext\n* A new note?")).toThrow(
    'a heading in this note\'s text needs more than 2 stars, or it ends the note: "* A new note?"',
  );
  expect(replace("Fire\n** A sibling")).toThrow("needs more than 2 stars");
  expect(
    replaceNoteText(org, fire, "Fire\n*** A child\n*bold* text\n"),
  ).toContain("** Fire\n*** A child\n*bold* text\n** TODO Load");
  // A planning line and a drawer at the text's start would become the heading's.
  expect(replace("Fire\nSCHEDULED: <2026-12-07 Mon>")).toThrow(
    "cannot start with a planning line or a property drawer",
  );
  expect(replace("Fire\n:PROPERTIES:\n:ID: x\n:END:\n")).toThrow(
    "cannot start with",
  );
  expect(
    replaceNoteText(org, fire, "Fire\ntext\nSCHEDULED: <2026-12-07 Mon>"),
  ).toContain("text\nSCHEDULED: <2026-12-07 Mon>\n");

  const add = (note: Parameters<typeof addHeading>[2]) => () =>
    addHeading(org, null, note);
  expect(add({ title: "one\ntwo" })).toThrow(
    "which is not what the heading was to say",
  );
  expect(add({ title: "Fire", todo: "LATER" })).toThrow("the TODO word none");
  expect(add({ title: "Fire", tags: ["a-b"] })).toThrow('"a-b" is no tag');
  expect(add({ title: "Fire", text: "* Top\n" })).toThrow(
    "needs more than 1 star,",
  );
  expect(add({ title: "Fire", text: "DEADLINE: <2026-12-10 Thu>\n" })).toThrow(
    "cannot start with",
  );
  expect(add({ title: "Fire", properties: { "a b": "x" } })).toThrow(
    "is no key",
  );
});

test("a refusal is an OrgEditError, with a message for the one who edits", () => {
  const org = parseOrg("* Fire\n");
  const refusals = [
    () => setTags(org, first(org), ["a-b"]),
    () => setProperty(org, first(org), "a b", "x"),
    () => replaceNoteText(org, first(org), "TODO Fire"),
    () => replaceNoteText(org, first(org), "Fire\n* Top"),
    () => putSubtree(org, null, "no heading"),
    () => edited("#+TODO:\n* Fire\n", (o, h) => setDone(o, h, TIME)),
  ];
  for (const refusal of refusals) expect(refusal).toThrow(OrgEditError);
});

test("an edit refuses a heading of another text", () => {
  const org = parseOrg("* Fire\n");
  const other = first(parseOrg("* Fire\n"));
  // A mistake of the caller, and no OrgEditError.
  expect(() => setTags(org, other, [])).not.toThrow(OrgEditError);
  const refused = "the heading is not of this parsed text";
  expect(() => setDone(org, other, TIME)).toThrow(refused);
  expect(() => clearDone(org, other)).toThrow(refused);
  expect(() => setTags(org, other, [])).toThrow(refused);
  expect(() => setProperty(org, other, "ID", "x")).toThrow(refused);
  expect(() => addHeading(org, other, { title: "x" })).toThrow(refused);
  expect(() => cutSubtree(org, other)).toThrow(refused);
  expect(() => putSubtree(org, other, "* x\n")).toThrow(refused);
  expect(() => noteText(org, other)).toThrow(refused);
  expect(() => replaceNoteText(org, other, "x")).toThrow(refused);
});

test("each edit changes only its heading's lines, and the result reads as the edit meant", () => {
  const text = fixture("everything.org");
  const org = parseOrg(text);
  /** What a heading says, without its places. */
  const said = (h: Heading) => ({
    level: h.level,
    todo: h.todo,
    title: h.title,
    tags: h.tags,
    properties: h.properties,
    closed: h.planning?.closed ?? null,
    scheduled: h.planning?.scheduled ?? null,
  });
  for (const heading of org.headings) {
    /**
     * The headings of the text after an edit, which changed nothing before
     * the heading and nothing from `end` on.
     */
    const after = (edit: string, end: number) => {
      expect(edit.slice(0, heading.start)).toBe(text.slice(0, heading.start));
      expect(edit.endsWith(text.slice(end))).toBe(true);
      return parseOrg(edit).headings.map(said);
    };
    /** All headings as they were, and this one with what the edit meant. */
    const expected = (meant: Partial<ReturnType<typeof said>>) =>
      org.headings.map((h) =>
        h === heading ? { ...said(h), ...meant } : said(h),
      );

    expect(after(setDone(org, heading, TIME), heading.drawerAt)).toEqual(
      expected({ todo: "DONE", closed: "[2026-12-05 Sat 17:40]" }),
    );
    expect(after(clearDone(org, heading), heading.drawerAt)).toEqual(
      expected({
        todo: heading.done ? (org.todo.open[0] ?? null) : heading.todo,
        closed: null,
      }),
    );
    expect(
      after(setTags(org, heading, ["kiln", "x_1"]), heading.planningAt),
    ).toEqual(expected({ tags: ["kiln", "x_1"] }));
    expect(after(setTags(org, heading, []), heading.planningAt)).toEqual(
      expected({ tags: [] }),
    );
    expect(
      after(
        setProperty(org, heading, "AMA_FROM", "a reply"),
        heading.textStart,
      ),
    ).toEqual(
      expected({ properties: { ...heading.properties, AMA_FROM: "a reply" } }),
    );

    // The replace takes the subtree's text, so the child headings go.
    const child = `${"*".repeat(heading.level + 1)} A child`;
    const replaced = after(
      replaceNoteText(org, heading, `A new title\n${child}`),
      heading.end,
    );
    const outside = org.headings.filter(
      (h) => h.start < heading.start || h.start >= heading.end,
    );
    expect(replaced).toHaveLength(outside.length + 2);
    expect(replaced[heading.index]).toEqual({
      ...said(heading),
      title: "A new title",
    });
    expect(replaced[heading.index + 1]).toMatchObject({ title: "A child" });
  }
});

test("a date as org writes it, and a tie's properties", () => {
  expect(timestamp(new Date(2026, 11, 5, 17, 40))).toBe(
    "[2026-12-05 Sat 17:40]",
  );
  expect(timestamp(new Date(2027, 0, 3, 9, 5, 59))).toBe(
    "[2027-01-03 Sun 09:05]",
  );
  expect(
    tieProperties({ source: "ama:storm:glaze-k3p9x", range: null, from: null }),
  ).toEqual({
    AMA_SOURCE: "ama:storm:glaze-k3p9x",
  });
  // A heading's tie reads back from the properties that it wrote.
  const tie = {
    source: "ama:storm:glaze-k3p9x#12.0.ab",
    range: [3, 40] as [number, number],
    from: "reply at 14:12 · glaze",
  };
  const text = addHeading(parseOrg(""), null, {
    title: "x",
    properties: tieProperties(tie),
  });
  expect(first(parseOrg(text)).tie).toEqual(tie);
});

test("a tick sets the box's mark to X, and clears an X or another mark", () => {
  const text = "Plan\n- [ ] One\n- [X] Two\n- [-] Three";
  const at = (item: string) => text.indexOf(`[`, text.indexOf(item) - 4);
  expect(ticked(text, text.indexOf("["))).toBe(
    "Plan\n- [X] One\n- [X] Two\n- [-] Three",
  );
  expect(ticked(text, at("Two"))).toBe(
    "Plan\n- [ ] One\n- [ ] Two\n- [-] Three",
  );
  expect(ticked(text, at("Three"))).toBe(
    "Plan\n- [ ] One\n- [X] Two\n- [ ] Three",
  );
});

/** The text and the cursor after an outline edit, with "|" at the cursor. */
function outlined(
  marked: string,
  edit: (org: Org, at: number) => OutlineEdit | null,
): string | null {
  const at = marked.indexOf("|");
  const org = parseOrg(marked.replace("|", ""));
  const done = edit(org, at);
  if (!done) return null;
  const text =
    org.text.slice(0, done.from) + done.text + org.text.slice(done.to);
  return `${text.slice(0, done.cursor)}|${text.slice(done.cursor)}`;
}

test("M-← and M-→ change the level of the heading on the cursor's line, and leave its children", () => {
  const demote = (org: Org, at: number) => changeLevel(org, at, 1);
  const promote = (org: Org, at: number) => changeLevel(org, at, -1);
  expect(outlined("* A\n** B|\ntext\n*** C\n", demote)).toBe(
    "* A\n*** B|\ntext\n*** C\n",
  );
  expect(outlined("* A\n** |B\n", promote)).toBe("* A\n* |B\n");
  expect(outlined("|** B\n", promote)).toBe("|* B\n");
  // The tags stay at their column, and the TODO word stays.
  expect(outlined("* TODO Pl|an :work:\n", demote)).toBe(
    `${tagged("** TODO Plan", ":work:")}\n`.replace("Plan", "Pl|an"),
  );
  expect(outlined("* A\ntext|\n", demote)).toBeNull();
  expect(() => outlined("* |A\n", promote)).toThrow(OrgEditError);
  // In a card's edit, the note's children stay under it.
  expect(() =>
    outlined("Title\n** |B\n", (org, at) => changeLevel(org, at, -1, 2)),
  ).toThrow("the heading cannot go above level 2");
});

test("M-↑ and M-↓ move the subtree past its sibling, with its empty lines", () => {
  const up = (org: Org, at: number) => moveSubtree(org, at, -1);
  const down = (org: Org, at: number) => moveSubtree(org, at, 1);
  const text = "#+TITLE: T\n* A\na\n** A1\n\n* B|\nb\n* C\n";
  expect(outlined(text, up)).toBe(
    "#+TITLE: T\n* B|\nb\n* A\na\n** A1\n\n* C\n",
  );
  expect(outlined(text, down)).toBe(
    "#+TITLE: T\n* A\na\n** A1\n\n* C\n* B|\nb\n",
  );
  // The last subtree of a text without a line break at its end gets one.
  expect(outlined("* |A\n* B", down)).toBe("* B\n* |A\n");
  expect(outlined("* A\ntext|\n* B\n", down)).toBeNull();
  // Not past the parent, and not past a sibling at another level.
  expect(() => outlined("* A\n** |B\n* C\n", down)).toThrow(
    "the heading has no sibling below at its level",
  );
  expect(() => outlined("* A\n*** B\n** |C\n", up)).toThrow(OrgEditError);
  expect(() => outlined("* |A\n", up)).toThrow(
    "the heading has no sibling above at its level",
  );
});

test("M-RET starts a heading at the level of the part that holds the cursor", () => {
  const add = (org: Org, at: number) => newHeading(org, at);
  // At a heading line's start: above it.
  expect(outlined("* A\n|** B\n", add)).toBe("* A\n** |\n** B\n");
  // In the title: the rest of the title goes into the new heading, and the tags stay.
  expect(outlined("** One |two :x:\n", add)).toBe(
    `${tagged("** One", ":x:")}\n** two|\n`,
  );
  // Elsewhere on the line: right under it.
  expect(outlined("** A|\nbody\n", add)).toBe("** A\n** |\nbody\n");
  expect(outlined("* TO|DO A\n", add)).toBe("* TODO A\n* |\n");
  // On a line of text: the line becomes a heading, or splits.
  expect(outlined("** A\n|body\n", add)).toBe("** A\n** |body\n");
  expect(outlined("** A\none |two\n", add)).toBe("** A\none\n** |two\n");
  // Before the first heading, and in a card's note text.
  expect(outlined("text|", add)).toBe("text\n* |");
  expect(
    outlined("Title\nsome text|", (org, at) => newHeading(org, at, 2)),
  ).toBe("Title\nsome text\n** |");
});

/** The text after the outline edit ran at the heading's start. */
function applied(
  org: Org,
  heading: Heading,
  edit: (org: Org, at: number) => OutlineEdit | null,
): string {
  const done = edit(org, heading.start);
  if (!done) throw new Error(`no edit at ${heading.title}`);
  return org.text.slice(0, done.from) + done.text + org.text.slice(done.to);
}

test("M-S-← and M-S-→ shift the subtree as Emacs's promote and demote do", () => {
  const demote = (org: Org, at: number) => changeSubtreeLevel(org, at, 1);
  const promote = (org: Org, at: number) => changeSubtreeLevel(org, at, -1);
  // Each Target heading of the fixture, one after the other.
  const onEach = (
    text: string,
    edit: (org: Org, at: number) => OutlineEdit | null,
  ) => {
    for (let k = 0; ; k++) {
      const org = parseOrg(text);
      const target = org.headings.filter((h) => h.title.includes("Target"))[k];
      if (!target) return text;
      text = applied(org, target, edit);
    }
  };
  expect(onEach(fixture("emacs/demote.org"), demote)).toBe(
    fixture("emacs/demote.emacs.org"),
  );
  expect(onEach(fixture("emacs/demote.emacs.org"), promote)).toBe(
    fixture("emacs/promote.emacs.org"),
  );
  expect(outlined("* A\n** B|\ntext\n*** C\n* D\n", promote)).toBe(
    "* A\n* B|\ntext\n** C\n* D\n",
  );
  expect(outlined("* A\ntext|\n", demote)).toBeNull();
  expect(() => outlined("* |A\n** B\n", promote)).toThrow(
    "the heading cannot go above level 1",
  );
  expect(() =>
    outlined("Title\n** |B\n", (org, at) => changeSubtreeLevel(org, at, -1, 2)),
  ).toThrow("the heading cannot go above level 2");
});

test("C-RET starts a heading after the subtree, with org's empty lines", () => {
  const add = (org: Org, at: number) => newHeadingAfter(org, at);
  // From the heading's text, past its children, and in place of the empty
  // lines after them, as Emacs does.
  expect(outlined("* a\n** Target|\ntext\n*** c\n\n** d\n", add)).toBe(
    "* a\n** Target\ntext\n*** c\n** |\n** d\n",
  );
  expect(outlined("* a\n** b\nTa|rget\n*** c\n\n** d\n", add)).toBe(
    "* a\n** b\nTarget\n*** c\n** |\n** d\n",
  );
  // An empty line before the heading puts one around the new one.
  expect(outlined("* a\n\n** |Target\ntext\n\n** d\n", add)).toBe(
    "* a\n\n** Target\ntext\n\n** |\n\n** d\n",
  );
  // At the text's end, its empty lines stay.
  expect(outlined("* Tar|get\n\n", add)).toBe("* Target\n\n* |");
  expect(outlined("* a\n** Target|\ntext", add)).toBe(
    "* a\n** Target\ntext\n** |",
  );
  // Before the first heading: above it, or at the text's end.
  expect(outlined("Tar|get\n* a\n", add)).toBe("Target\n* |\n* a\n");
  expect(outlined("Target|\nmore\n", add)).toBe("Target\nmore\n* |");
  expect(
    outlined("Title\nsome |text\n** a\n", (org, at) =>
      newHeadingAfter(org, at, 2),
    ),
  ).toBe("Title\nsome text\n** |\n** a\n");
});

test("M-S-RET and C-S-RET start the heading with the file's first open word", () => {
  // Without a "|", which outlined reads as the cursor.
  const words = "#+TODO: NEXT TODO DONE\n";
  const todo = (org: Org) => firstOpenWord(org);
  expect(
    outlined(`${words}|* DONE Target\n`, (org, at) =>
      newHeading(org, at, 1, todo(org)),
    ),
  ).toBe(`${words}* NEXT |\n* DONE Target\n`);
  expect(
    outlined("* TODO Target|\n** x\n", (org, at) =>
      newHeadingAfter(org, at, 1, todo(org)),
    ),
  ).toBe("* TODO Target\n** x\n* TODO |");
  expect(() => todo(parseOrg("#+TODO: | DONE\n* A\n"))).toThrow(
    "the file has no open TODO word",
  );
});

test("C-c * turns a line into a child heading, and a heading into a line", () => {
  const toggle = (org: Org, at: number) => toggleHeading(org, at);
  expect(outlined("* parent\ntext |Target\n", toggle)).toBe(
    "* parent\n** text |Target\n",
  );
  expect(outlined("** TODO |Target   :tag:\n", toggle)).toBe(
    "TODO |Target   :tag:\n",
  );
  expect(outlined("* parent\n   indented |Target\n", toggle)).toBe(
    "* parent\n** indented |Target\n",
  );
  // A list item's bullet goes, and its box becomes a TODO word.
  expect(outlined("* parent\n- [ ] item |Target\n", toggle)).toBe(
    "* parent\n** TODO item |Target\n",
  );
  expect(outlined("* parent\n  - [X] item |Target\n", toggle)).toBe(
    "* parent\n** DONE item |Target\n",
  );
  expect(outlined("* parent\n  1. item |Target\n", toggle)).toBe(
    "* parent\n** item |Target\n",
  );
  expect(outlined("text |Target\n* h\n", toggle)).toBe("* text |Target\n* h\n");
  expect(() => outlined("* parent\n|\n", toggle)).toThrow(OrgEditError);
  expect(
    outlined("Title\nline|\n", (org, at) => toggleHeading(org, at, 3)),
  ).toBe("Title\n*** line|\n");
});

test("S-→ and S-← cycle the TODO words as Emacs does, with the CLOSED date", () => {
  const right = (org: Org, at: number) => cycleTodo(org, at, 1, TIME);
  const left = (org: Org, at: number) => cycleTodo(org, at, -1, TIME);
  expect(
    onTargets(fixture("emacs/done.org"), (o, h) => applied(o, h, right)),
  ).toBe(fixture("emacs/right.emacs.org"));
  expect(
    onTargets(fixture("emacs/done.org"), (o, h) => applied(o, h, left)),
  ).toBe(fixture("emacs/left.emacs.org"));
  // A done word keeps its date into the next done word, and loses it with no word.
  const words = "#+TODO: TODO DONE\n#+TODO: CANCELED\n";
  expect(
    outlined(`${words}* DONE |A\nCLOSED: [2026-12-01 Tue 10:00]\n`, right),
  ).toBe(`${words}* CANCELED |A\nCLOSED: [2026-12-01 Tue 10:00]\n`);
  expect(
    outlined(
      `${words}* CANCELED A|\nCLOSED: [2026-12-01 Tue 10:00] SCHEDULED: <2026-12-01 Tue>\n`,
      right,
    ),
  ).toBe(`${words}* A|\nSCHEDULED: <2026-12-01 Tue>\n`);
  expect(outlined("* A\ntext|\n", right)).toBeNull();
});

test("S-↑ and S-↓ shift the priority as Emacs does, and C-c , sets it", () => {
  const up = (org: Org, at: number) => shiftPriority(org, at, 1);
  const down = (org: Org, at: number) => shiftPriority(org, at, -1);
  const upped = onTargets(fixture("emacs/done.org"), (o, h) =>
    applied(o, h, up),
  );
  expect(upped).toBe(fixture("emacs/priority-up.emacs.org"));
  // Twice: from B to C, and from C to none.
  const downTwice = (org: Org, heading: Heading) => {
    const once = parseOrg(applied(org, heading, down), org.todo);
    return applied(once, once.headings[heading.index] as Heading, down);
  };
  expect(onTargets(upped, downTwice)).toBe(
    fixture("emacs/priority-down.emacs.org"),
  );
  expect(outlined("* TODO [#A] Tar|get\n", up)).toBe("* TODO Tar|get\n");
  expect(outlined("* [#C] |Target\n", down)).toBe("* |Target\n");
  expect(outlined("* A\ntext|\n", up)).toBeNull();
  const set = (priority: "A" | "C" | null) => (org: Org, at: number) =>
    setPriority(org, at, priority);
  expect(outlined("* TODO [#A] Target\ntext|\n", set("C"))).toBe(
    "* TODO [#C] Target\ntext|\n",
  );
  expect(outlined("* TODO [#A] Tar|get\n", set(null))).toBe("* TODO Tar|get\n");
  expect(outlined("* |Target\n", set("A"))).toBe("* [#A] |Target\n");
  expect(outlined("before|\n* A\n", set("A"))).toBeNull();
});

test("C-c C-s and C-c C-d set and remove the dates as Emacs does", () => {
  const day = (input: string) => {
    const date = readDate(input, TIME);
    if (!date) throw new Error(`no date ${input}`);
    return date;
  };
  const schedule = (org: Org, at: number) =>
    setPlanning(org, at, "SCHEDULED", day("2026-12-12"));
  const deadline = (org: Org, at: number) =>
    setPlanning(org, at, "DEADLINE", day("2026-12-12 10:30"));
  const unschedule = (org: Org, at: number) =>
    setPlanning(org, at, "SCHEDULED", null);
  const scheduled = onTargets(fixture("emacs/schedule.org"), (o, h) =>
    applied(o, h, schedule),
  );
  expect(scheduled).toBe(fixture("emacs/schedule.emacs.org"));
  expect(
    onTargets(fixture("emacs/schedule.org"), (o, h) => applied(o, h, deadline)),
  ).toBe(fixture("emacs/deadline.emacs.org"));
  expect(onTargets(scheduled, (o, h) => applied(o, h, unschedule))).toBe(
    fixture("emacs/unschedule.emacs.org"),
  );
  // From the heading's text, and on a heading at the text's end.
  expect(outlined("* Target\ntext\nmo|re\n", schedule)).toBe(
    "* Target\nSCHEDULED: <2026-12-12 Sat>\ntext\nmo|re\n",
  );
  expect(outlined("* Tar|get", schedule)).toBe(
    "* Tar|get\nSCHEDULED: <2026-12-12 Sat>\n",
  );
  expect(() => outlined("* Tar|get\n", unschedule)).toThrow(
    "the heading has no SCHEDULED date",
  );
  expect(outlined("before|\n* A\n", schedule)).toBeNull();
});

test("C-c . and C-c ! insert a timestamp, or change the one at the cursor", () => {
  const date = readDate("+3d", TIME);
  if (!date) throw new Error("no date");
  const stamp = (active: boolean) => (org: Org, at: number) =>
    insertTimestamp(org, at, date, active);
  expect(outlined("Due |now\n", stamp(true))).toBe(
    "Due <2026-12-08 Tue>|now\n",
  );
  expect(outlined("Seen |\n", stamp(false))).toBe("Seen [2026-12-08 Tue]|\n");
  expect(outlined("Due <2026-12-01 T|ue> now\n", stamp(true))).toBe(
    "Due <2026-12-08 Tue>| now\n",
  );
});

test("the subtree's cut, and its paste at the place's level, as Emacs's", () => {
  const cut = (org: Org, at: number) => cutSubtreeAt(org, at);
  const text = "* a\n** Target\ntext|\n*** c\n\n** d\n";
  expect(outlined(text, cut)).toBe("* a\n|** d\n");
  const org = parseOrg(text.replace("|", ""));
  const range = cutSubtreeAt(org, org.text.indexOf("text")) as OutlineEdit;
  expect(org.text.slice(range.from, range.to)).toBe(
    "** Target\ntext\n*** c\n\n",
  );
  expect(outlined("before|\n* a\n", cut)).toBeNull();

  const paste =
    (kill: string, top = 1) =>
    (org: Org, at: number) =>
      pasteSubtree(org, at, kill, top);
  // At a heading line's start: before it, at its level.
  expect(outlined("* a\n\n|** Target\ntext\n* z\n", paste("* x\n** y\n"))).toBe(
    "* a\n\n|** x\n*** y\n** Target\ntext\n* z\n",
  );
  // Elsewhere: before the next heading, at the deeper level of the two around.
  expect(outlined("* a\n** b\n|Target\n\n* z\n", paste("* x\n** y\n\n"))).toBe(
    "* a\n** b\nTarget\n\n|** x\n*** y\n\n* z\n",
  );
  expect(outlined("* a\n** b\nTar|get", paste("* x\n** y"))).toBe(
    "* a\n** b\nTarget\n|** x\n*** y\n",
  );
  expect(outlined("* a\nTar|get\n", paste("** x\n*** y\n** z\n"))).toBe(
    "* a\nTarget\n|* x\n** y\n* z\n",
  );
  expect(outlined("Tar|get\n* a\n", paste("** x\n"))).toBe(
    "Target\n|* x\n* a\n",
  );
  expect(outlined("Title\nte|xt\n", paste("* x\n", 2))).toBe(
    "Title\ntext\n|** x\n",
  );
  expect(() => outlined("* a\n|", paste("just text\n"))).toThrow(OrgEditError);
  expect(() => outlined("* a\n|", paste("** x\n* y\n"))).toThrow(OrgEditError);
});

test("the edits at the edges that a review found", () => {
  // A text that starts with an empty line: its first line is that line.
  expect(() =>
    outlined("|\n* A\n", (org, at) => toggleHeading(org, at)),
  ).toThrow("an empty line cannot become a heading");
  expect(
    outlined("|\n* A\n", (org, at) => cycleTodo(org, at, 1, TIME)),
  ).toBeNull();
  // A planning line's range stays whole.
  const deadline = readDate("2026-12-20", TIME);
  expect(
    outlined(
      "* Task|\nSCHEDULED: <2026-12-12 Sat>--<2026-12-15 Tue>\n",
      (org, at) => setPlanning(org, at, "DEADLINE", deadline),
    ),
  ).toBe(
    "* Task|\nDEADLINE: <2026-12-20 Sun> SCHEDULED: <2026-12-12 Sat>--<2026-12-15 Tue>\n",
  );
  // The cursor stays on the heading's line at the text's end, and goes to
  // the start of a planning line that changes under it.
  const day = readDate("2026-12-12", TIME);
  expect(
    outlined("* Target|", (org, at) => setPlanning(org, at, "SCHEDULED", day)),
  ).toBe("* Target|\nSCHEDULED: <2026-12-12 Sat>\n");
  expect(
    outlined("* T\nSCHEDULED: <2026-12-12 Sat 10:30>|\nbody\n", (org, at) =>
      setPlanning(org, at, "SCHEDULED", day),
    ),
  ).toBe("* T\n|SCHEDULED: <2026-12-12 Sat>\nbody\n");
  // A word that two #+TODO lines share counts once in the cycle.
  expect(
    outlined("#+TODO: TODO DONE\n#+TODO: BUG DONE\n* DONE |Fix\n", (org, at) =>
      cycleTodo(org, at, 1, TIME),
    ),
  ).toBe("#+TODO: TODO DONE\n#+TODO: BUG DONE\n* |Fix\n");
  // A priority outside A to C goes, as in org.
  expect(
    outlined("* [#D] |Task\n", (org, at) => shiftPriority(org, at, -1)),
  ).toBe("* |Task\n");
  // A new date keeps the old one's repeater and warning delay, as org's do,
  // and a planning entry after a tab stays.
  const tenth = readDate("2026-12-10", TIME);
  expect(
    outlined(
      "* T|\nSCHEDULED: <2026-12-09 Wed 10:00 +1w -2d> DEADLINE:\t<2026-12-20 Sun .+1m>\n",
      (org, at) => setPlanning(org, at, "SCHEDULED", tenth),
    ),
  ).toBe(
    "* T|\nSCHEDULED: <2026-12-10 Thu +1w -2d> DEADLINE:\t<2026-12-20 Sun .+1m>\n",
  );
  expect(
    outlined("Due <2026-12-09 W|ed +1w> x\n", (org, at) =>
      insertTimestamp(org, at, tenth as OrgDate, true),
    ),
  ).toBe("Due <2026-12-10 Thu +1w>| x\n");
  // At the end of a planning line without a line break, the cursor goes to its start.
  expect(
    outlined("* T\nSCHEDULED: <2026-12-09 Wed>|", (org, at) =>
      setPlanning(org, at, "SCHEDULED", tenth),
    ),
  ).toBe("* T\n|SCHEDULED: <2026-12-10 Thu>\n");
  // A priority's removal from a heading without a title keeps the cursor on its line.
  expect(
    outlined("* TODO [#|A]\nnext\n", (org, at) => setPriority(org, at, null)),
  ).toBe("* TODO|\nnext\n");
  expect(
    outlined("* [#10] |Task\n", (org, at) => shiftPriority(org, at, 1)),
  ).toBe("* |Task\n");
  // A habit's limit stays, and of a range only the first date's repeater counts.
  expect(
    outlined("* H|\nSCHEDULED: <2026-12-09 Wed .+1d/3d>\n", (org, at) =>
      setPlanning(org, at, "SCHEDULED", tenth),
    ),
  ).toBe("* H|\nSCHEDULED: <2026-12-10 Thu .+1d/3d>\n");
  expect(
    outlined(
      "* R|\nSCHEDULED: <2026-12-09 Wed>--<2026-12-12 Sat +1w>\n",
      (org, at) => setPlanning(org, at, "SCHEDULED", tenth),
    ),
  ).toBe("* R|\nSCHEDULED: <2026-12-10 Thu>\n");
  // The planning line's other text stays.
  expect(
    outlined("* Trip|\nSCHEDULED: <2026-12-09 Wed> Bring ID\n", (org, at) =>
      setPlanning(org, at, "DEADLINE", tenth),
    ),
  ).toBe(
    "* Trip|\nDEADLINE: <2026-12-10 Thu> SCHEDULED: <2026-12-09 Wed> Bring ID\n",
  );
  // A CLOSED date after a tab goes with the done word.
  expect(
    outlined("* DONE |Task\nCLOSED:\t[2026-12-05 Sat 17:40]\n", (org, at) =>
      cycleTodo(org, at, 1, TIME),
    ),
  ).toBe("* |Task\n");
  // A bracketed word that org reads as no priority stays in the title.
  expect(
    outlined("* [#1234] |Fix\n", (org, at) => setPriority(org, at, "A")),
  ).toBe("* [#A] [#1234] |Fix\n");
  // The cursor keeps its character when the line loses spaces.
  expect(
    outlined("*  [#A] F|oo\n", (org, at) => setPriority(org, at, null)),
  ).toBe("* F|oo\n");
});
