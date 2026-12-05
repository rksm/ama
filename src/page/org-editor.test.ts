import { describe, expect, test } from "bun:test";
import { DEFAULT_TODO } from "../shared/org.ts";
import { type LineKind, orgLines, rowHtml, updateLines } from "./org-editor.ts";

const FILE = `#+TITLE: Made up
* TODO Tidepool :cache:
CLOSED: [2026-12-05 Sat 17:40]
:PROPERTIES:
:ID:       a1
:END:
Some *bold* text.
- [ ] an item
  goes on
| a | b |
|---+---|
#+begin_src rust
fn main() {}
,* not a heading
#+end_src
#+begin_quote
Said /once/.
#+end_quote
-----
** Next`;

/** Each line with its kind, for an easy read of a failure. */
const kinds = (text: string) => {
  const lines = orgLines(text);
  return text.split("\n").map((line, i) => [lines.kinds[i], line]);
};

/** The text with `insert` in place of [from, to). */
const splice = (text: string, from: number, to: number, insert: string) =>
  text.slice(0, from) + insert + text.slice(to);

describe("the kinds of lines", () => {
  test("follow blocks, drawers, and the planning line", () => {
    expect(kinds(FILE)).toEqual([
      ["keyword", "#+TITLE: Made up"],
      ["heading", "* TODO Tidepool :cache:"],
      ["planning", "CLOSED: [2026-12-05 Sat 17:40]"],
      ["drawer", ":PROPERTIES:"],
      ["drawer", ":ID:       a1"],
      ["drawer", ":END:"],
      ["text", "Some *bold* text."],
      ["list", "- [ ] an item"],
      ["list", "  goes on"],
      ["table", "| a | b |"],
      ["table", "|---+---|"],
      ["fence", "#+begin_src rust"],
      ["source", "fn main() {}"],
      ["source", ",* not a heading"],
      ["fence", "#+end_src"],
      ["fence", "#+begin_quote"],
      ["quote", "Said /once/."],
      ["fence", "#+end_quote"],
      ["rule", "-----"],
      ["heading", "** Next"],
    ]);
  });

  test("a block or a drawer without its end before the next heading is plain text", () => {
    expect(
      kinds("#+begin_src\ncode\n* H\n#+end_src\n:LOG:\nx\n* I\n:END:"),
    ).toEqual([
      ["text", "#+begin_src"],
      ["text", "code"],
      ["heading", "* H"],
      ["text", "#+end_src"],
      ["text", ":LOG:"],
      ["text", "x"],
      ["heading", "* I"],
      ["text", ":END:"],
    ]);
  });

  test("a planning line counts only right under its heading", () => {
    expect(kinds("* H\ntext\nCLOSED: [2026-12-05 Sat]")).toEqual([
      ["heading", "* H"],
      ["text", "text"],
      ["text", "CLOSED: [2026-12-05 Sat]"],
    ]);
  });
});

describe("a change", () => {
  test("of a letter in a paragraph redraws its one row", () => {
    const lines = orgLines(FILE);
    const at = FILE.indexOf("bold*");
    expect(updateLines(lines, splice(FILE, at, at, "x"))).toEqual({
      from: 6,
      oldTo: 7,
      newTo: 7,
    });
  });

  test("that ends a block redraws the lines that join it", () => {
    const text = "* H\n#+begin_src\na\nb\nc";
    const lines = orgLines(text);
    expect(updateLines(lines, `${text}\n#+end_src`)).toEqual({
      from: 1,
      oldTo: 5,
      newTo: 6,
    });
    expect(lines.kinds).toEqual([
      "heading",
      "fence",
      "source",
      "source",
      "source",
      "fence",
    ]);
  });

  test("that makes a heading in a block redraws the block above it", () => {
    const text = "#+begin_src\na\nb\n#+end_src";
    const lines = orgLines(text);
    expect(updateLines(lines, splice(text, 14, 14, "* "))).toEqual({
      from: 0,
      oldTo: 4,
      newTo: 4,
    });
    expect(lines.kinds).toEqual(["text", "text", "heading", "text"]);
  });

  test("of a new line redraws only the new row", () => {
    const lines = orgLines(FILE);
    const at = FILE.indexOf("\n- [ ]");
    expect(updateLines(lines, splice(FILE, at, at, "\n"))).toEqual({
      from: 7,
      oldTo: 7,
      newTo: 8,
    });
  });

  test("in a heading leaves the other sections alone", () => {
    const lines = orgLines(FILE);
    const at = FILE.indexOf("Next");
    expect(updateLines(lines, splice(FILE, at, at + 4, "Last"))).toEqual({
      from: 19,
      oldTo: 20,
      newTo: 20,
    });
  });

  test("that is none redraws nothing", () => {
    expect(updateLines(orgLines(FILE), FILE)).toBeNull();
  });

  test("of any kind leaves the lines as a fresh read of the new text has them", () => {
    // A made-up random walk of edits, with a fixed seed.
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pieces = [
      "\n",
      "* ",
      "#+begin_src\n",
      "#+end_src\n",
      ":END:",
      "x",
      "| a |",
      "- ",
      "",
      "\n\n",
    ];
    let text = FILE;
    const lines = orgLines(text);
    for (let n = 0; n < 500; n++) {
      const from = random(text.length + 1);
      const to = Math.min(text.length, from + random(12));
      const next = splice(
        text,
        from,
        to,
        pieces[random(pieces.length)] as string,
      );
      const before = { starts: [...lines.starts], kinds: [...lines.kinds] };
      const change = updateLines(lines, next);
      const fresh = orgLines(next);
      expect(lines.starts).toEqual(fresh.starts);
      expect(lines.kinds).toEqual(fresh.kinds);
      // The rows outside the change keep their text and their kind.
      if (change) {
        const line = (t: string, s: number[], i: number) =>
          t.slice(s[i], i + 1 < s.length ? (s[i + 1] as number) - 1 : t.length);
        const shift = change.newTo - change.oldTo;
        for (let i = 0; i < fresh.starts.length; i++) {
          if (i >= change.from && i < change.newTo) continue;
          const j = i < change.from ? i : i - shift;
          expect(line(next, fresh.starts, i)).toBe(
            line(text, before.starts, j),
          );
          expect(fresh.kinds[i]).toBe(before.kinds[j] as LineKind);
        }
      }
      text = next;
    }
  });
});

describe("a row", () => {
  /** The row's text, without its markup. */
  const textOf = (html: string) =>
    html
      .replace(/<[^>]+>/g, "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&amp;", "&");

  test("holds exactly its line's characters", () => {
    const lines = orgLines(FILE);
    FILE.split("\n").forEach((line, i) => {
      expect(
        textOf(rowHtml(line, lines.kinds[i] as LineKind, DEFAULT_TODO)),
      ).toBe(line);
    });
    for (const line of [
      "a [[x][y]] *b* <c> & =d= ~e~ +f+ /g/",
      "[[https://x.org]]",
    ])
      expect(textOf(rowHtml(line, "text", DEFAULT_TODO))).toBe(line);
  });

  test("colors a heading's first word only when it is a TODO word of the file", () => {
    const words = { open: ["NEXT"], done: ["DONE"] };
    expect(rowHtml("* NEXT Call :x:", "heading", words)).toBe(
      '<span class="org-stars">*</span> <span class="org-todo">NEXT</span> <span class="org-heading">Call</span><span class="org-tags"> :x:</span>',
    );
    expect(rowHtml("* DONE Call", "heading", words)).toContain(
      '<span class="org-done">DONE</span>',
    );
    expect(rowHtml("* TODO Call", "heading", words)).toBe(
      '<span class="org-stars">*</span> <span class="org-heading">TODO Call</span>',
    );
  });

  test("colors the lines of an overlap's conflict marks in any kind of line, and nothing else that looks close", () => {
    for (const line of ["<<<<<<< yours", "=======", ">>>>>>> the file"])
      for (const kind of ["text", "src", "table"] as LineKind[])
        expect(rowHtml(line, kind, DEFAULT_TODO)).toBe(
          `<span class="org-conflict">${line.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</span>`,
        );
    for (const line of ["======= x", "<<<<<<< mine", "=========="])
      expect(rowHtml(line, "text", DEFAULT_TODO)).not.toContain("org-conflict");
  });

  test("colors links and marks with their markup", () => {
    expect(rowHtml("see [[a][b]] and *c*", "text", DEFAULT_TODO)).toBe(
      'see <span class="org-link">[[a][b]]</span> and <span class="org-bold">*c*</span>',
    );
  });
});
