import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Block,
  blocks,
  type Heading,
  headingMove,
  type Inline,
  inline,
  isTag,
  type Org,
  parseOrg,
  type Run,
  tagError,
  tagOf,
  todoWords,
} from "./org.ts";

/** A made-up file with every kind of piece. */
const EVERYTHING = readFileSync(
  join(import.meta.dir, "fixtures/org/everything.org"),
  "utf8",
);

const titled = (org: Org, title: string): Heading => {
  const heading = org.headings.find((h) => h.title.startsWith(title));
  if (!heading) throw new Error(`no heading ${title}`);
  return heading;
};

/** The pieces of a heading's own text, or with null of the text before the first heading. */
const blocksOf = (org: Org, heading: Heading | null): Block[] =>
  heading
    ? blocks(org.text, heading.textStart, heading.textEnd)
    : blocks(org.text, 0, org.headings[0]?.start ?? org.text.length);

/** The runs of the blocks, in the source's order. */
function runsOf(pieces: Block[]): Run[] {
  return pieces.flatMap((b): Run[] => {
    if (b.type === "paragraph" || b.type === "code") return b.text;
    if (b.type === "list") return b.items.map((item) => item.text);
    if (b.type === "table") return b.rows.flat();
    if (b.type === "quote") return runsOf(b.blocks);
    return b.type === "keyword" ? [b.text] : [];
  });
}

/** Every piece of text that a page shows of the file, as a renderer walks them. */
function shown(org: Org): Inline[] {
  const runs = runsOf(blocksOf(org, null));
  for (const h of org.headings) {
    if (h.todo) runs.push({ at: h.todoAt, text: h.todo });
    runs.push({ at: h.titleAt, text: h.title });
    if (h.planning) runs.push(h.planning);
    runs.push(...runsOf(blocksOf(org, h)));
  }
  return runs.flatMap((run) => inline(run.text, run.at));
}

/** What a list of inline pieces says, without the places. */
const said = (pieces: Inline[]): string[] =>
  pieces.map(
    (p) => `${p.kind}:${p.text}${"target" in p ? `>${p.target}` : ""}`,
  );

test("a file's keywords: the title, the TODO words, the file tags, and the projects", () => {
  const org = parseOrg(EVERYTHING);
  expect(org.title).toBe("Kiln log");
  expect(org.todo).toEqual({
    open: ["TODO", "NEXT", "WAIT"],
    done: ["DONE", "CANCELED"],
  });
  expect(org.filetags).toEqual(["pottery", "studio"]);
  expect(org.projects).toEqual([
    "github.com/acme/kiln-log",
    "/home/potter/kiln",
  ]);
  expect(org.text).toBe(EVERYTHING);
});

test("a file without keywords has no title, and the caller's TODO words", () => {
  const plain = parseOrg("* TODO one\n* NEXT two\n* DONE three\n");
  expect(plain).toMatchObject({ title: null, filetags: [], projects: [] });
  expect(plain.headings.map((h) => [h.todo, h.done])).toEqual([
    ["TODO", false],
    [null, false],
    ["DONE", true],
  ]);
  const words = { open: ["TODO", "NEXT"], done: ["MAYBE", "DONE"] };
  const own = parseOrg("* NEXT two\n* MAYBE three\n", words);
  expect(own.todo).toEqual(words);
  expect(own.headings.map((h) => [h.todo, h.done])).toEqual([
    ["NEXT", false],
    ["MAYBE", true],
  ]);
});

test("the words of a #+TODO line, as Emacs reads them", () => {
  expect(todoWords("TODO NEXT(n) WAIT(w@/!) | DONE(d!) CANCELED(c@)")).toEqual({
    open: ["TODO", "NEXT", "WAIT"],
    done: ["DONE", "CANCELED"],
  });
  // Without a "|", the last word is the done one.
  expect(todoWords("OPEN FIXED CLOSED")).toEqual({
    open: ["OPEN", "FIXED"],
    done: ["CLOSED"],
  });
  expect(todoWords("OPEN")).toEqual({ open: [], done: ["OPEN"] });
  expect(todoWords("")).toEqual({ open: [], done: [] });
});

test("the lines #+TODO, #+SEQ_TODO, and #+TYP_TODO of a file add up, and replace the caller's words", () => {
  const org = parseOrg(
    "#+TODO: A B(b!) | C(c@/!) D\n#+seq_todo: X Y\n#+Typ_Todo: P | Q R\n* A one\n* Y two\n* TODO three\n* Q four\n",
  );
  expect(org.todo).toEqual({
    open: ["A", "B", "X", "P"],
    done: ["C", "D", "Y", "Q", "R"],
  });
  expect(org.headings.map((h) => [h.todo, h.done, h.title])).toEqual([
    ["A", false, "one"],
    ["Y", true, "two"],
    [null, false, "TODO three"],
    ["Q", true, "four"],
  ]);
  // A line without words leaves the file without TODO words, as in Emacs.
  const none = parseOrg("#+TODO:\n* TODO one\n");
  expect(none.todo).toEqual({ open: [], done: [] });
  expect(none.headings[0]?.todo).toBeNull();
});

test("a keyword counts anywhere in a file, but not inside a block", () => {
  const org = parseOrg(
    [
      "#+title: One",
      "#+TITLE: Two",
      "* h",
      "#+TODO: LATE | FIN",
      "* LATE x",
      "  #+begin_src org",
      "#+TODO: INBLOCK | NOPE",
      "#+TITLE: in a block",
      "  #+END_SRC",
      "* INBLOCK y",
      // A block without its end line is plain text, so its lines count.
      "#+begin_example",
      "#+FILETAGS: :open:",
      "* z",
      "#+constructor: no keyword of ours",
    ].join("\n"),
  );
  expect(org.title).toBe("One Two");
  expect(org.todo).toEqual({ open: ["LATE"], done: ["FIN"] });
  expect(org.filetags).toEqual(["open"]);
  expect(org.headings.map((h) => [h.todo, h.title])).toEqual([
    [null, "h"],
    ["LATE", "x"],
    [null, "INBLOCK y"],
    [null, "z"],
  ]);
});

test("a heading's line, as Emacs reads it", () => {
  const read = (line: string) => {
    const [h] = parseOrg(`${line}\n`).headings;
    return h && [h.level, h.todo, h.title, h.tags];
  };
  expect(read("* Glazes")).toEqual([1, null, "Glazes", []]);
  expect(read("*** DONE Fire the tiles :kiln:test:")).toEqual([
    3,
    "DONE",
    "Fire the tiles",
    ["kiln", "test"],
  ]);
  expect(read("*  TODO  spaced   :a:")).toEqual([1, "TODO", "spaced", ["a"]]);
  expect(read("* a\t:tab:")).toEqual([1, null, "a", ["tab"]]);
  // Tags without a title, and a TODO word without one.
  expect(read("* :tag:")).toEqual([1, null, "", ["tag"]]);
  expect(read("* TODO :tag:")).toEqual([1, "TODO", "", ["tag"]]);
  expect(read("* TODO")).toEqual([1, "TODO", "", []]);
  expect(read("* ")).toEqual([1, null, "", []]);
  // A TODO word is a whole word in capital letters.
  expect(read("* TODOx")).toEqual([1, null, "TODOx", []]);
  expect(read("* todo x")).toEqual([1, null, "todo x", []]);
  expect(read("* DONE DONE twice")).toEqual([1, "DONE", "DONE twice", []]);
  // A priority and a count stay in the title.
  expect(read("* TODO [#A] prio [1/3] :x:")).toEqual([
    1,
    "TODO",
    "[#A] prio [1/3]",
    ["x"],
  ]);
  // A tag takes letters, digits, and _@#%, after white space.
  expect(read("* title :ä9_@#%:")).toEqual([1, null, "title", ["ä9_@#%"]]);
  expect(read("* title :a-b:")).toEqual([1, null, "title :a-b:", []]);
  expect(read("* title:notag:")).toEqual([1, null, "title:notag:", []]);
  expect(read("* x :a: :b:")).toEqual([1, null, "x :a:", ["b"]]);
  expect(read("* x :a::b:")).toEqual([1, null, "x", ["a", "b"]]);
  // Stars without a space start no heading.
  expect(read("*no heading")).toBeUndefined();
  expect(read("*bold* text")).toBeUndefined();
  expect(read(" * an item")).toBeUndefined();
});

test("a heading inherits the tags of its parents and of #+FILETAGS", () => {
  const org = parseOrg(
    "#+filetags: :a:b: c\n#+FILETAGS: d\n* P :x:\n** child :y:a:\n*** deep\n* Q\n",
  );
  expect(org.filetags).toEqual(["a", "b", "c", "d"]);
  expect(org.headings.map((h) => [h.title, h.tags, h.inheritedTags])).toEqual([
    ["P", ["x"], ["a", "b", "c", "d"]],
    // Its own tag "a" is not an inherited one.
    ["child", ["y", "a"], ["b", "c", "d", "x"]],
    ["deep", [], ["b", "c", "d", "x", "y", "a"]],
    ["Q", [], ["a", "b", "c", "d"]],
  ]);
});

test("a heading's planning line, properties, ID, and tie", () => {
  const org = parseOrg(EVERYTHING);
  const wash = titled(org, "Test the cobalt wash");
  expect(wash).toMatchObject({
    level: 2,
    todo: "TODO",
    done: false,
    tags: ["test", "cobalt"],
    inheritedTags: ["pottery", "studio", "glaze"],
    id: "test-the-cobalt-wash-u7i3o",
    planning: {
      closed: null,
      scheduled: "<2026-12-07 Mon>",
      deadline: "<2026-12-10 Thu>",
    },
    tie: {
      source: "ama:storm:glaze-tests-k3p9x#52040.0.mx7l3b2c",
      range: [114, 188],
      from: "reply at 14:12 · glaze tests",
    },
  });
  // A tie to a whole conversation, written without AMA_FROM.
  expect(titled(org, "Order the cobalt")).toMatchObject({
    todo: "DONE",
    done: true,
    planning: { closed: "[2026-12-01 Tue 09:15]", scheduled: null },
    tie: { source: "ama:storm:glaze-tests-k3p9x", range: null, from: null },
  });
  // The keys read in capital letters, and a key can stand without a value.
  expect(titled(org, "Firing log")).toMatchObject({
    properties: { ID: "firing-log-d5f7g", CATEGORY: "kiln", EMPTY: "" },
    id: "firing-log-d5f7g",
    tie: null,
    planning: null,
  });
  expect(titled(org, "Glazes")).toMatchObject({ properties: {}, id: null });
});

test("a property drawer counts only right after the heading's line or its planning line", () => {
  const drawer = ":PROPERTIES:\n:ID: one\n:END:\n";
  const read = (text: string) => parseOrg(text).headings[0] as Heading;
  expect(read(`* h\n${drawer}`).id).toBe("one");
  expect(read(`* h\nDEADLINE: <2026-12-10 Thu>\n${drawer}`).id).toBe("one");
  expect(read(`* h\n   :properties:\n   :id:   one\n   :end:`).id).toBe("one");
  expect(read(`* h\ntext\n${drawer}`).id).toBeNull();
  expect(read(`* h\n\n${drawer}`).id).toBeNull();
  // A planning line counts only right after the heading's line.
  const late = read(`* h\n${drawer}CLOSED: [2026-12-01 Tue 09:15]\n`);
  expect([late.id, late.planning]).toEqual(["one", null]);
  // Only property lines stand in a property drawer, and it needs its end.
  expect(read("* h\n:PROPERTIES:\n:ID: one\ntext\n:END:\n").id).toBeNull();
  expect(read("* h\n:PROPERTIES:\n:ID: one\n* next\n").id).toBeNull();
});

test("a line that starts with stars and a space is a heading, also inside a block", () => {
  const org = parseOrg(EVERYTHING);
  const inside = titled(org, "A heading inside a block");
  expect(inside.level).toBe(1);
  // The block's first line is then plain text.
  expect(blocksOf(org, titled(org, "Firing log")).at(-1)).toMatchObject({
    type: "paragraph",
    text: [{ text: "#+begin_src org" }],
  });
});

test("the moves between headings, as org's keys make them", () => {
  const text = [
    "intro",
    "* A",
    "text of A",
    "** A1",
    "*** A1x",
    "** A2",
    "* B",
    "** B1",
    "* C",
    "",
  ].join("\n");
  const org = parseOrg(text);
  const at = (title: string) =>
    org.headings.find((h) => h.title === title)?.start ?? -1;
  /** A place on the heading's line, after its stars. */
  const onLine = (title: string) => at(title) + 2;
  const move = (
    pos: number,
    how: "visible" | "level" | "up",
    count: number,
    shows?: (h: Heading) => boolean,
  ) => headingMove(org, pos, how, count, shows)?.title ?? null;

  // The next and the previous heading that shows. Back from a heading's
  // text goes to its line first, and from anywhere on its line, also its
  // end, to the one before.
  expect(move(0, "visible", 1)).toBe("A");
  expect(move(onLine("A"), "visible", 1)).toBe("A1");
  expect(move(text.indexOf("of A"), "visible", -1)).toBe("A");
  expect(move(at("A1"), "visible", -1)).toBe("A");
  expect(move(onLine("A1"), "visible", -1)).toBe("A");
  expect(move(at("A1x") - 1, "visible", -1)).toBe("A");
  expect(move(onLine("A2"), "visible", -2)).toBe("A1");
  expect(move(at("A"), "visible", 3)).toBe("A2");
  expect(move(at("A"), "visible", -1)).toBeNull();
  expect(move(at("C"), "visible", 1)).toBeNull();
  // Many moves stop at the last heading.
  expect(move(at("B"), "visible", 9)).toBe("C");
  // A folded A hides A1, A1x, and A2.
  const folded = (h: Heading) => h.parent === null;
  expect(move(at("A"), "visible", 1, folded)).toBe("B");
  expect(move(at("B1"), "visible", -2, folded)).toBe("A");

  // The same level, which stops at the parent's end and passes children by.
  expect(move(onLine("A"), "level", 1)).toBe("B");
  expect(move(at("A1"), "level", 1)).toBe("A2");
  expect(move(at("A2"), "level", 1)).toBeNull();
  expect(move(at("B1"), "level", -1)).toBeNull();
  expect(move(onLine("C"), "level", -2)).toBe("A");
  expect(move(at("A"), "level", 5)).toBe("C");
  // Before the first heading, forward goes to it.
  expect(move(0, "level", 1)).toBe("A");
  expect(move(0, "level", -1)).toBeNull();

  // Up to the parent, from the heading's line or its text, and never down.
  expect(move(onLine("A1x"), "up", 1)).toBe("A1");
  expect(move(text.indexOf("of A"), "up", 1)).toBeNull();
  expect(move(at("A1x"), "up", 2)).toBe("A");
  expect(move(at("A1x"), "up", -1)).toBeNull();
  expect(move(at("A"), "up", 1)).toBeNull();
  expect(move(0, "up", 1)).toBeNull();
});

test("each heading's places bound its parts in the source", () => {
  const org = parseOrg(EVERYTHING);
  const text = org.text;
  expect(org.headings.length).toBe(10);
  org.headings.forEach((h, k) => {
    expect(h.index).toBe(k);
    expect(text.startsWith(`${"*".repeat(h.level)} `, h.start)).toBe(true);
    expect(text.startsWith(h.todo ?? "", h.todoAt)).toBe(true);
    expect(text.startsWith(h.title, h.titleAt)).toBe(true);
    // Each place is the start of a line, or the text's end.
    const places = [
      h.start,
      h.planningAt,
      h.drawerAt,
      h.textStart,
      h.textEnd,
      h.end,
    ];
    expect(places).toEqual([...places].sort((a, b) => a - b));
    for (const at of places) {
      expect(at === 0 || at === text.length || text[at - 1] === "\n").toBe(
        true,
      );
    }
    expect(text.slice(h.start, h.planningAt)).not.toContain("\n*");
    // The planning line and the property drawer, when they are there.
    const planning = text.slice(h.planningAt, h.drawerAt);
    expect(planning !== "").toBe(h.planning !== null);
    if (h.planning) {
      expect(planning.trim()).toBe(h.planning.text);
      expect(text.startsWith(h.planning.text, h.planning.at)).toBe(true);
    }
    const drawer = text.slice(h.drawerAt, h.textStart).trim();
    expect(drawer !== "").toBe(Object.keys(h.properties).length > 0);
    if (drawer) expect(drawer).toMatch(/^:PROPERTIES:\n[\s\S]*:END:$/);
    // Its own text ends at the next heading, and its subtree at the next
    // heading of its level or above.
    const next = org.headings[k + 1];
    const after = org.headings.find((n) => n.index > k && n.level <= h.level);
    expect(h.textEnd).toBe(next?.start ?? text.length);
    expect(h.end).toBe(after?.start ?? text.length);
    const parent = org.headings.findLast(
      (p) => p.index < k && p.level < h.level && p.end >= h.end,
    );
    expect(h.parent).toBe(parent?.index ?? null);
  });
  expect(org.headings.map((h) => h.parent)).toEqual([
    null,
    0,
    1,
    0,
    null,
    null,
    null,
    6,
    6,
    8,
  ]);
});

test("the last heading of a text without a final line break", () => {
  const org = parseOrg("* one\n** TODO two :a:");
  const [one, two] = org.headings as [Heading, Heading];
  expect(two).toMatchObject({
    level: 2,
    todo: "TODO",
    title: "two",
    tags: ["a"],
  });
  expect([two.start, two.planningAt, two.textStart, two.end]).toEqual([
    6, 21, 21, 21,
  ]);
  expect([one.textEnd, one.end]).toEqual([6, 21]);
  expect(parseOrg("").headings).toEqual([]);
  expect(parseOrg("* ").headings[0]).toMatchObject({ title: "", end: 2 });
});

test("the pieces of the text before the first heading", () => {
  const org = parseOrg(EVERYTHING);
  const pieces = blocksOf(org, null);
  expect(pieces.map((b) => b.type)).toEqual([
    "keyword",
    "keyword",
    "keyword",
    "keyword",
    "keyword",
    "paragraph",
    "keyword",
  ]);
  expect(pieces[0]).toMatchObject({
    key: "title",
    text: { at: 0, text: "#+title: Kiln log" },
    value: { at: 9, text: "Kiln log" },
  });
  expect(pieces[1]).toMatchObject({ key: "filetags" });
  // A paragraph's lines stand without their indent, and each but the last
  // holds its line break.
  expect(pieces[5]).toMatchObject({
    text: [
      {
        text: "Notes on the glaze tests of this winter. The kiln is an /electric/ one,\n",
      },
      { text: "and it reaches *cone 6* in about nine hours." },
    ],
  });
  expect(pieces[6]).toMatchObject({
    key: "caption",
    text: { text: "#+caption: indented, and still a keyword" },
  });
});

test("a quote holds pieces, and a list its items with their check boxes", () => {
  const org = parseOrg(EVERYTHING);
  const [quote, question, list] = blocksOf(
    org,
    titled(org, "Test the cobalt wash"),
  );
  expect(quote).toMatchObject({
    type: "quote",
    blocks: [
      {
        type: "paragraph",
        text: [
          { text: "A wash of 2 percent cobalt is enough on a white slip." },
        ],
      },
      {
        type: "list",
        items: [
          { text: { text: "more turns it black" } },
          { text: { text: "less leaves it =pale=" } },
        ],
      },
    ],
  });
  expect(question).toMatchObject({ type: "paragraph" });
  if (list?.type !== "list") throw new Error("no list");
  expect(
    list.items.map((i) => [
      i.indent,
      i.bullet,
      i.checkbox?.mark ?? null,
      i.text.text,
    ]),
  ).toEqual([
    [0, "-", " ", "Mix 100 g of the wash"],
    [0, "-", "X", "Dip three tiles"],
    [2, null, null, "and let them dry over night"],
    [0, "-", "-", "Fire them"],
    [2, "1.", null, "bisque at cone 06"],
    [2, "2)", null, "glaze at cone 6"],
    [0, "+", null, "a plus item"],
    [1, "*", null, "a star item"],
    [0, "-", null, ""],
  ]);
  for (const item of list.items) {
    if (item.checkbox) expect(org.text[item.checkbox.at]).toBe("[");
  }
});

test("a table, a rule, the blocks, a drawer, and a keyword", () => {
  const org = parseOrg(EVERYTHING);
  const pieces = blocksOf(org, titled(org, "Results"));
  expect(pieces.map((b) => b.type)).toEqual([
    "table",
    "keyword",
    "rule",
    "code",
    "code",
    "code",
  ]);
  const [table, , , src, example, center] = pieces;
  if (table?.type !== "table") throw new Error("no table");
  expect(table.headerRows).toBe(1);
  expect(table.rows.map((row) => row.map((cell) => cell.text))).toEqual([
    ["Tile", "Glaze", "Result"],
    ["A1", "base", "glossy, no flaws"],
    ["A2", "base + wash", "*blue*, pinholes"],
    ["", "[[id:tile-a3][A3]]", ""],
  ]);
  // A block shows its lines as they are, without the comma that escapes a
  // line's "*" or "#+".
  if (src?.type !== "code") throw new Error("no block");
  expect([src.kind, src.args]).toEqual(["src", "sh :results output"]);
  expect(src.text.map((run) => run.text).join("")).toBe(
    "kiln-ctl fire --cone 6 --hold 15\n* this line starts with a star\n  #+and this one with a keyword mark\n\necho done\n",
  );
  expect(example).toMatchObject({
    kind: "example",
    args: "",
    text: [{ text: "peak: 1222 °C\n" }],
  });
  expect(center).toMatchObject({ type: "code", kind: "center" });

  expect(blocksOf(org, titled(org, "Order the cobalt"))).toMatchObject([
    { type: "drawer", name: "LOGBOOK" },
    { type: "paragraph" },
  ]);
  // A block without its end line is a paragraph, and a property drawer away
  // from its heading's line is a drawer like any other.
  expect(blocksOf(org, titled(org, "An open block"))).toMatchObject([
    {
      type: "paragraph",
      text: [
        { text: "#+begin_src sh\n" },
        { text: 'echo "no end line follows"' },
      ],
    },
    { type: "keyword", key: "attr_html", value: { text: ":width 300" } },
    { type: "drawer", name: "PROPERTIES" },
  ]);
});

test("each block covers whole lines, in the source's order", () => {
  const org = parseOrg(EVERYTHING);
  const check = (pieces: Block[], from: number, to: number, gaps = true) => {
    let at = from;
    for (const b of pieces) {
      expect(b.start).toBeGreaterThanOrEqual(at);
      expect(b.end).toBeGreaterThan(b.start);
      expect(org.text[b.start - 1] ?? "\n").toBe("\n");
      expect(org.text[b.end - 1]).toBe("\n");
      // Only empty lines stand between two blocks.
      if (gaps) expect(org.text.slice(at, b.start).trim()).toBe("");
      if (b.type === "quote") check(b.blocks, b.start, b.end, false);
      at = b.end;
    }
    expect(at).toBeLessThanOrEqual(to);
  };
  check(blocksOf(org, null), 0, org.headings[0]?.start ?? 0);
  for (const h of org.headings) check(blocksOf(org, h), h.textStart, h.textEnd);
});

test("the pieces of a run: links and marked text without their markup", () => {
  const at = (text: string) => said(inline(text, 0));
  expect(at("plain text")).toEqual(["text:plain text"]);
  expect(at("")).toEqual([]);
  expect(at("*bold* /italic/ =verbatim= ~code~ +struck+")).toEqual([
    "bold:bold",
    "text: ",
    "italic:italic",
    "text: ",
    "verbatim:verbatim",
    "text: ",
    "code:code",
    "text: ",
    "strike:struck",
  ]);
  expect(
    at("see [[id:firing-log][the log]] and [[https://example.org]]."),
  ).toEqual([
    "text:see ",
    "link:the log>id:firing-log",
    "text: and ",
    "link:https://example.org>https://example.org",
    "text:.",
  ]);
  // Org's rule: a mark opens after white space or one of -('"{ and closes
  // before white space or one of -.,:!?;'")}[\ .
  expect(at("a*b*c and a/b/c and x=1, y=2")).toEqual([
    "text:a*b*c and a/b/c and x=1, y=2",
  ]);
  expect(at('"*bold*", (/italic/), {~code~}')).toEqual([
    'text:"',
    "bold:bold",
    'text:", (',
    "italic:italic",
    "text:), {",
    "code:code",
    "text:}",
  ]);
  expect(at("2 * 3 * 4 and * not bold*")).toEqual([
    "text:2 * 3 * 4 and * not bold*",
  ]);
  // The text ends at the first mark that can close it.
  expect(at("=x == y= and ~a ~ b~.")).toEqual([
    "verbatim:x =",
    "text: y= and ",
    "code:a ~ b",
    "text:.",
  ]);
  expect(at("/usr/bin and ~/notes and *open")).toEqual([
    "text:/usr/bin and ~/notes and *open",
  ]);
  // Marked text holds no pieces of its own, and stays on its line.
  expect(at("*see [[id:a][b]]* =*not bold*=")).toEqual([
    "bold:see [[id:a][b]]",
    "text: ",
    "verbatim:*not bold*",
  ]);
  expect(at("*one\ntwo* and *three*\n")).toEqual([
    "text:*one\ntwo* and ",
    "bold:three",
    "text:\n",
  ]);
  // A link's target holds no bracket, and its description ends at "]]".
  expect(at("[[broken link] and [[a][b] and [[]]")).toEqual([
    "text:[[broken link] and ",
    "link:b] and [[>a",
  ]);
  expect(at("[[a[b]][c]] and [[a][b[c]]] and [[a][b] and [[open")).toEqual([
    "text:[[a[b]][c]] and ",
    "link:b[c>a",
    "text:] and [[a][b] and [[open",
  ]);
});

test("each piece of shown text holds the source's text at its place", () => {
  const org = parseOrg(EVERYTHING);
  const pieces = shown(org);
  expect(pieces.length).toBeGreaterThan(80);
  let at = 0;
  for (const piece of pieces) {
    expect(org.text.slice(piece.at, piece.at + piece.text.length)).toBe(
      piece.text,
    );
    // The pieces stand in the source's order and do not overlap.
    expect(piece.at).toBeGreaterThanOrEqual(at);
    at = piece.at + piece.text.length;
  }
  // Every kind of piece is among them.
  expect(new Set(pieces.map((p) => p.kind))).toEqual(
    new Set(["text", "bold", "italic", "verbatim", "code", "strike", "link"]),
  );
  // What no piece holds is markup, white space, and what shows as a chip.
  const held = new Uint8Array(org.text.length);
  for (const piece of pieces)
    held.fill(1, piece.at, piece.at + piece.text.length);
  const left = [...org.text].filter((_, k) => !held[k]).join("");
  expect(left).not.toMatch(/glaze tests of|cobalt carbonate|kiln-ctl|pinholes/);
});

test("the check of a tag's name, and the tag of a label", () => {
  for (const tag of ["glaze", "Öfen", "a_b", "x9", "@home", "50%", "#1"]) {
    expect(isTag(tag)).toBe(true);
  }
  for (const name of ["", "a-b", "a b", "a:b", "a.b", "a\n"]) {
    expect(isTag(name)).toBe(false);
  }
  expect(tagOf("needs-review")).toBe("needs_review");
  expect(isTag(tagOf("needs-review-2"))).toBe(true);
  expect(tagError("URGENT")).toBeNull();
  expect(tagError("a b")).toBe(
    '"a b" is no tag: a tag holds letters, digits, "_", "@", "#", and "%"',
  );
});

test("any text parses, and its pieces hold the source's text", () => {
  // Made-up texts of the characters that mean something to org, in a random
  // order that is the same at each run.
  const parts = [
    "* ",
    "** ",
    "*",
    "TODO ",
    "DONE ",
    ":a:",
    " :b:c:",
    "\n",
    "\n",
    "\n",
    " ",
    "  ",
    "- ",
    "- [ ] ",
    "1. ",
    "| a | b |",
    "|--+--|",
    "#+begin_src sh",
    "#+end_src",
    "#+begin_quote",
    "#+end_quote",
    "#+TODO: A | B",
    "#+title: t",
    ":PROPERTIES:",
    ":END:",
    ":ID: x",
    ":LOGBOOK:",
    "CLOSED: [2026-12-01 Tue 09:15]",
    "-----",
    "[[a][b]]",
    "[[",
    "]]",
    "*b*",
    "/i/",
    "=v=",
    "~c~",
    "+s+",
    "word",
    ",* x",
    "\t",
    "é",
  ];
  let seed = 42;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % below;
  };
  for (let n = 0; n < 400; n++) {
    const text = Array.from(
      { length: 1 + random(60) },
      () => parts[random(parts.length)],
    ).join("");
    const org = parseOrg(text);
    for (const piece of shown(org)) {
      expect(text.slice(piece.at, piece.at + piece.text.length)).toBe(
        piece.text,
      );
    }
    for (const h of org.headings) {
      expect(h.start <= h.planningAt && h.planningAt <= h.drawerAt).toBe(true);
      expect(h.drawerAt <= h.textStart && h.textStart <= h.textEnd).toBe(true);
      expect(h.textEnd <= h.end && h.end <= text.length).toBe(true);
    }
  }
});

test("the times of a parse, printed", () => {
  // Made-up notes of the design's size (ORG-NOTES.org, F2 and F24): 2,001
  // files with 17 MB and 80,000 headings, and one file of 2 MB with 48,000
  // lines.
  const words =
    "kiln glaze cobalt tile cone oxide slip bisque firing shelf ash".split(" ");
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % below;
  };
  const say = (count: number) =>
    Array.from({ length: count }, () => words[random(words.length)]).join(" ");
  const file = (headings: number, lines: number): string => {
    const out = [`#+title: ${say(3)}`, "#+filetags: :kiln:", ""];
    for (let h = 0; h < headings; h++) {
      const todo = ["", "TODO ", "DONE ", ""][random(4)];
      const tags = random(5) === 0 ? "   :glaze:test:" : "";
      out.push(`${"*".repeat(1 + random(3))} ${todo}${say(4)}${tags}`);
      if (todo === "DONE ") out.push("CLOSED: [2026-12-01 Tue 09:15]");
      if (random(3) === 0) {
        out.push(
          ":PROPERTIES:",
          `:ID:       note-${h}`,
          ":AMA_SOURCE: ama:storm:glaze-tests-k3p9x#1200.0.mx7l3b2c",
          ":AMA_RANGE: 10-90",
          ":END:",
        );
      }
      for (let l = 0; l < lines; l++) {
        const kind = random(12);
        if (kind === 0) out.push(`- [ ] ${say(4)}`, `- [X] ${say(3)}`);
        else if (kind === 1)
          out.push("| Glaze | Cone |", "|-------+------|", `| ${say(1)} | 6 |`);
        else if (kind === 2)
          out.push("#+begin_src sh", `fire --cone 6 --${say(1)}`, "#+end_src");
        else if (kind === 3) out.push("");
        else
          out.push(
            `${say(3)} *${say(1)}* and =${say(1)}= with [[id:${say(1)}][${say(1)}]] ${say(1)}.`,
          );
      }
    }
    return `${out.join("\n")}\n`;
  };
  const best = (run: () => void): string => {
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    });
    return `${Math.min(...times).toFixed(1)} ms`;
  };

  const folder = Array.from({ length: 2001 }, () => file(40, 2));
  const size = (texts: string[]) =>
    `${(texts.reduce((sum, text) => sum + text.length, 0) / 1e6).toFixed(1)} MB`;
  const count = folder.reduce(
    (sum, text) => sum + parseOrg(text).headings.length,
    0,
  );
  expect(count).toBe(2001 * 40);
  const large = file(7200, 3);
  const lines = large.split("\n").length;
  const largeOrg = parseOrg(large);
  const pieces = shown(largeOrg).length;
  // A long line of marks and links that never close costs no more than its
  // length.
  const open = `${'"/usr/bin [[a][b '.repeat(100_000)}\n`;
  const times = {
    folder: best(() => {
      for (const text of folder) parseOrg(text);
    }),
    headings: best(() => parseOrg(large)),
    pieces: best(() => shown(parseOrg(large))),
    open: best(() => inline(open, 0)),
  };
  console.log(
    [
      "The times of src/shared/org.ts, the best of 5 runs each:",
      `  ${folder.length} files, ${size(folder)}, ${count} headings: the headings in ${times.folder}`,
      `  one file, ${size([large])}, ${lines} lines, ${largeOrg.headings.length} headings: the headings in ${times.headings},`,
      `    and with them the ${pieces} pieces of its text in ${times.pieces}`,
      `  one line of ${size([open])} with 100,000 marks and links that never close: its pieces in ${times.open}`,
    ].join("\n"),
  );
  expect(inline(open, 0)).toHaveLength(1);
});
