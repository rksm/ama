import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseOrg, type Run } from "../shared/org.ts";
import { caretAt, fileHtml, type Layout, linkKind, noteHtml } from "./org.ts";

const report = readFileSync(
  join(import.meta.dir, "fixtures/org/report.org"),
  "utf8",
);
const file = fileHtml(parseOrg(report));

const unescapeHtml = (html: string) =>
  html
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#13;", "\r")
    .replaceAll("&amp;", "&");

/** The pieces that the HTML shows, in its order, each as its place and its text. */
const shownPieces = (html: string): Run[] =>
  Array.from(html.matchAll(/ data-s="(\d+)"[^>]*>([^<]*)</g), (m) => ({
    at: Number(m[1]),
    text: unescapeHtml(m[2] as string),
  }));

/** Checks the one idea: the HTML shows each piece, in the source's order, with the source's text at its place, and no text besides. */
function expectPiecesOf(source: string, layout: Layout): void {
  const pieces = layout.pieces.map(({ at, text }) => ({ at, text }));
  expect(shownPieces(layout.html)).toEqual(pieces);
  let end = 0;
  for (const { at, text } of pieces) {
    expect(text.length).toBeGreaterThan(0);
    expect(source.slice(at, at + text.length)).toBe(text);
    expect(at).toBeGreaterThanOrEqual(end);
    end = at + text.length;
  }
  const outside = layout.html.replace(
    /<(\w+)[^>]* data-s="\d+"[^>]*>[^<]*<\/\1>/g,
    "",
  );
  expect(outside.match(/>[^<]+</g)).toBeNull();
}

/** The text of each element whose start tag holds `marker`, and which holds no element of its own kind. */
const textsOf = (layout: Layout, marker: string): string[] =>
  Array.from(
    layout.html.matchAll(
      new RegExp(`<(\\w+)[^>]*${marker}[^>]*>(.*?)</\\1>`, "gs"),
    ),
    (m) =>
      shownPieces(m[0])
        .map((p) => p.text)
        .join(""),
  );

test("each piece of a file holds the source's text at its place, and nothing else shows as text", () => {
  expectPiecesOf(report, file);
});

test("a file shows its title, its keywords, and its headings with their TODO words and titles", () => {
  expect(textsOf(file, 'class="org-title" data-b')).toEqual([
    "Kiln firing report",
  ]);
  expect(textsOf(file, 'class="org-kw"')).toEqual([
    "#+TODO: TODO WAIT | DONE DROPPED",
    "#+FILETAGS: :kiln:",
  ]);
  expect(textsOf(file, 'class="org-todo')).toEqual([
    "TODO",
    "DONE",
    "WAIT",
    "DROPPED",
  ]);
  expect(file.html).toContain('class="org-todo org-open" data-s');
  expect(file.html).toContain('<div class="org-h org-l2 org-is-done" data-b>');
  expect(file.html).toContain('<span class="org-todo org-done" data-s');
  expect(textsOf(file, 'class="org-planning"')).toEqual([
    "CLOSED: [2026-12-01 Tue 09:15]",
  ]);
  // A tag is a mark, as the heading's own tags only.
  expect(file.html).toContain(
    '<span class="org-tags"><span class="org-tag" data-mark="glaze"></span></span>',
  );
});

test("each heading's subtree is a section inside its parent's, by where its line starts", () => {
  const org = parseOrg(report);
  const sections = Array.from(
    file.html.matchAll(
      /<section class="org-section( org-leaf)?" data-heading="(\d+)" data-fold="open">|<\/section>/g,
    ),
    (m) => (m[2] ? `${m[2]}${m[1] ? " leaf" : ""}` : "end"),
  );
  const [cobalt, bisque, ash, log, deep, empty] = org.headings.map(
    (h) => h.start,
  );
  expect(sections).toEqual([
    `${cobalt}`,
    `${bisque}`,
    "end",
    `${ash} leaf`,
    "end",
    "end",
    `${log}`,
    `${deep} leaf`,
    "end",
    "end",
    `${empty} leaf`,
    "end",
  ]);
});

test("a tie shows as a chip with AMA_FROM, and another drawer as a gray chip", () => {
  expect(file.html).toContain(
    '<span class="org-chip org-tie" data-mark="↗ reply at 14:12 · glaze tests · marked text"></span>',
  );
  expect(file.html).toContain(
    '<span class="org-chip org-drawer" data-mark="⋯ logbook"></span>',
  );
  expect(file.html).toContain(
    '<span class="org-chip org-drawer" data-mark="⋯ properties"></span>',
  );
});

test("a link says its target and its kind", () => {
  const links = Array.from(
    file.html.matchAll(
      /<a class="org-link" data-s="\d+" data-target="([^"]*)" data-kind="(\w+)">([^<]*)</g,
    ),
    (m) => [m[1], m[2], m[3]],
  );
  expect(links).toEqual([
    ["ama:storm:glaze-tests-k3p9x", "agent", "the glaze agent"],
    ["id:slip-recipe-a1b2c", "note", "slip recipe"],
    ["file:~/kiln/log.txt", "file", "file:~/kiln/log.txt"],
    ["https://example.com/kiln", "url", "the maker"],
  ]);
  expect(linkKind("ama:note:slip-recipe-a1b2c")).toBe("note");
  expect(linkKind("./kiln.org")).toBe("file");
  expect(linkKind("/etc/kiln")).toBe("file");
  expect(linkKind("mailto:kiln@example.com")).toBe("url");
  expect(linkKind("*The kiln's log")).toBe("other");
});

test("a check box says where its [ stands in the source, and what it holds", () => {
  const boxes = Array.from(
    file.html.matchAll(
      /<span class="org-box" data-at="(\d+)" data-box="(.)">/g,
    ),
    (m) => [report.slice(Number(m[1]), Number(m[1]) + 3), m[2]],
  );
  expect(boxes).toEqual([
    ["[ ]", " "],
    ["[X]", "X"],
    ["[-]", "-"],
  ]);
  expect(file.html).toContain('<div class="org-li org-checked" data-b>');
  expect(file.html).toContain(
    '<span class="org-bullet" data-mark="1."></span>',
  );
});

test("a table, a code block, a quote, and a rule show rendered", () => {
  const cells = (tag: string) =>
    Array.from(
      file.html.matchAll(new RegExp(`<${tag} data-b>(.*?)</${tag}>`, "g")),
      (m) =>
        shownPieces(m[0])
          .map((p) => p.text)
          .join(""),
    );
  expect(cells("th")).toEqual(["Tile", "Cone", "Result"]);
  expect(cells("td")).toEqual(["A", "6", "glossy", "B", "5", "matte"]);
  expect(textsOf(file, 'class="org-code"')).toEqual([
    "fire --cone 6 --hold 10\n* not a heading\n",
  ]);
  expect(file.html).toContain('<span class="org-lang" data-mark="sh"></span>');
  expect(file.html).toContain("<blockquote><p data-b><span data-s=");
  expect(file.html).toContain("<b data-s=");
  expect(file.html).toContain("<hr>");
});

test("a cursor goes from each place of a piece to the source and back", () => {
  const { pieces } = file;
  pieces.forEach(({ at, text }, k) => {
    for (let offset = 0; offset <= text.length; offset++) {
      const place = caretAt(report, pieces, at + offset) as {
        piece: number;
        offset: number;
      };
      // The end of a piece is the start of the next one when they touch.
      const back = (pieces[place.piece] as Run).at + place.offset;
      expect(back).toBe(at + offset);
      if (offset < text.length) expect(place).toEqual({ piece: k, offset });
    }
  });
});

test("a place in markup goes to the nearer edge of the pieces around it", () => {
  const { pieces } = file;
  const sourceAt = (pos: number) => {
    const place = caretAt(report, pieces, pos) as {
      piece: number;
      offset: number;
    };
    return (pieces[place.piece] as Run).at + place.offset;
  };
  // The "#+TITLE: " before the title, and the stars before a TODO word.
  expect(sourceAt(0)).toBe(report.indexOf("Kiln"));
  const heading = report.indexOf("* TODO Why");
  expect(sourceAt(heading)).toBe(heading + 2);
  // A heading's tags go to the end of its title.
  const title = report.indexOf("?", heading) + 1;
  expect(sourceAt(report.indexOf(":glaze:"))).toBe(title);
  // A line without a piece goes to the nearer piece: the drawer's first line
  // to the title, and the end of the quote to its text.
  expect(sourceAt(report.indexOf(":PROPERTIES:", heading))).toBe(title);
  const quoteEnd = report.indexOf("#+end_quote");
  expect(sourceAt(quoteEnd + 3)).toBe(report.indexOf("tile.") + 5);
  // A bullet goes to its item's text, and a link's brackets to its description.
  const item = report.indexOf("- [ ] Weigh");
  expect(sourceAt(item)).toBe(item + 6);
  const link = report.indexOf("[[id:slip");
  expect(sourceAt(link + 1)).toBe(report.indexOf("slip recipe]"));
  // A code block's end line goes to the end of its last line, before the line break.
  const srcEnd = report.indexOf("#+end_src");
  expect(sourceAt(srcEnd + 4)).toBe(srcEnd - 1);
  expect(caretAt(report, [], 3)).toBeNull();
});

test("a card shows the title and the text, and a child heading as its source", () => {
  const text = [
    "Why does the *cobalt* run?",
    "#+begin_quote",
    "The cobalt pools.",
    "#+end_quote",
    "** TODO Weigh the oxide :glaze:",
    "- [ ] On the scale",
  ].join("\n");
  const card = noteHtml(text);
  expectPiecesOf(text, card);
  expect(card.more).toBe(0);
  expect(card.html).not.toContain("org-more");
  expect(textsOf(card, 'class="org-note-title"')).toEqual([
    "Why does the cobalt run?",
  ]);
  expect(textsOf(card, 'class="org-subheading"')).toEqual([
    "** TODO Weigh the oxide :glaze:",
  ]);
  expect(card.html).toContain('data-box=" "');
});

test("a card leaves out the text from its eleventh line on, and counts those lines", () => {
  const lines = Array.from(
    { length: 14 },
    (_, k) => `Line ${k + 1} of the text.`,
  );
  const text = [
    "A long note",
    ...lines.slice(0, 9),
    "#+begin_src sh",
    "one",
    "two",
    "three",
    "#+end_src",
    "Last.",
  ].join("\n");
  const card = noteHtml(text);
  expectPiecesOf(text, card);
  // The title, then lines 1 to 10. Line 11 and on are the rest of the code
  // block, its end, and "Last.".
  expect(card.more).toBe(5);
  const hidden = Array.from(
    card.html.matchAll(/ class="org-more" data-s="\d+">([^<]*)</g),
    (m) => m[1],
  );
  expect(hidden).toEqual(["one\n", "two\n", "three\n", "Last."]);
  // The code block starts on line 10, but shows no line: it hides whole.
  expect(card.html).toContain('<pre class="org-code org-more" data-b>');
  expect(card.html).toContain('<p class="org-more" data-b>');
  // A text of ten lines shows whole.
  expect(noteHtml(["Short", ...lines.slice(0, 10)].join("\n")).more).toBe(0);
  expect(noteHtml("Only a title").html).toBe(
    '<div class="org-note-title" data-b><span data-s="0">Only a title</span></div>',
  );
});

test("the text of a piece reaches the page as it is", () => {
  const text = '* A <b>tag</b> & "quotes"\nand a line\r\nand more\n';
  const layout = fileHtml(parseOrg(text));
  expectPiecesOf(text, layout);
  expect(layout.html).toContain("and a line&#13;\n");
  expect(layout.html).toContain(
    "&lt;b&gt;tag&lt;/b&gt; &amp; &quot;quotes&quot;",
  );
});

test("the time of a large file's layout, printed", () => {
  // A made-up file of the size of F23: 2 MB with about 48,000 lines.
  const words =
    "kiln glaze cobalt tile cone oxide slip bisque firing shelf ash".split(" ");
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % below;
  };
  const say = (count: number) =>
    Array.from({ length: count }, () => words[random(words.length)]).join(" ");
  const out = [`#+title: ${say(3)}`, ""];
  for (let h = 0; h < 7200; h++) {
    const todo = ["", "TODO ", "DONE ", ""][random(4)];
    out.push(
      `${"*".repeat(1 + random(3))} ${todo}${say(4)}${random(5) ? "" : "   :glaze:"}`,
    );
    if (random(3) === 0)
      out.push(":PROPERTIES:", `:ID:       note-${h}`, ":END:");
    for (let l = 0; l < 4; l++) {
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
  const text = `${out.join("\n")}\n`;
  const best = (run: () => void) => {
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    });
    return `${Math.min(...times).toFixed(0)} ms`;
  };
  const org = parseOrg(text);
  const layout = fileHtml(org);
  expectPiecesOf(text, layout);
  const time = best(() => fileHtml(parseOrg(text)));
  console.log(
    `The layout of src/page/org.ts, the best of 5 runs: a file of ${(text.length / 1e6).toFixed(1)} MB, ` +
      `${out.length} lines, and ${org.headings.length} headings, parsed and laid out with its ` +
      `${layout.pieces.length} pieces into ${(layout.html.length / 1e6).toFixed(1)} MB of HTML in ${time}`,
  );
});
