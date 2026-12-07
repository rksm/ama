import { expect, test } from "bun:test";
import { prompt, reply } from "./markdown.ts";
import {
  alignMarkdown,
  caretIn,
  type MappedPiece,
  sourceAt,
  type TextSegment,
} from "./markdown-map.ts";

const CONTAINERS = new Set([
  "ul",
  "ol",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tr",
  "div",
]);

const LEAF_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "th",
  "td",
  "pre",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "rect", "path"]);

function decodeEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

/**
 * Turns markdown.ts's HTML output into the exact TextSegment[] that
 * mapMarkdown's TreeWalker produces in a browser, so unit tests check
 * alignMarkdown, sourceAt, and caretIn against real markdown-it + hljs HTML.
 */
function segmentsOf(html: string): TextSegment[] {
  interface Frame {
    tag: string;
    line: number | null;
    blockId: number | null;
    linkId: number | null;
    button: boolean;
  }
  const stack: Frame[] = [];
  const segments: TextSegment[] = [];
  let nextBlock = 1;
  let nextLink = 1;

  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
  for (const m of html.matchAll(tokenRe)) {
    const [, closing, rawTag, attrs = "", selfClose, rawText] = m;
    if (rawText !== undefined) {
      if (stack.some((f) => f.button)) continue;
      const text = decodeEntities(rawText);
      const parent = stack.at(-1);
      const pre = stack.some((f) => f.tag === "pre");
      if (!pre && !text.trim() && (!parent || CONTAINERS.has(parent.tag)))
        continue;

      const lineFrame = [...stack].reverse().find((f) => f.line !== null);
      const startLine = lineFrame?.line ?? 0;
      const fence = lineFrame?.tag === "code";
      const leaf =
        [...stack]
          .reverse()
          .find(
            (f) =>
              LEAF_TAGS.has(f.tag) || (f.tag === "code" && f.line !== null),
          ) ?? lineFrame;
      if (leaf && leaf.blockId === null) leaf.blockId = nextBlock++;
      const linkFrame = [...stack].reverse().find((f) => f.linkId !== null);
      segments.push({
        text,
        startLine,
        fence,
        pre,
        block: leaf?.blockId ?? 0,
        blockTag: leaf?.tag ?? "div",
        link: linkFrame?.linkId ?? 0,
      });
      continue;
    }

    const tag = (rawTag ?? "").toLowerCase();
    if (closing) {
      const idx = stack.findLastIndex((f) => f.tag === tag);
      if (idx >= 0) stack.length = idx;
      continue;
    }
    if (selfClose || VOID_TAGS.has(tag)) continue;
    const lineMatch = /\bdata-line="(\d+)"/.exec(attrs);
    const isLink = tag === "a" || (tag === "span" && /\btitle="/.test(attrs));
    stack.push({
      tag,
      line: lineMatch ? Number(lineMatch[1]) : null,
      blockId: null,
      linkId: isLink ? nextLink++ : null,
      button: tag === "button",
    });
  }
  return segments;
}

function mustCaret(
  source: string,
  pieces: readonly MappedPiece[],
  pos: number,
): { node: number; offset: number } {
  const caret = caretIn(source, pieces, pos);
  if (!caret) throw new Error(`Expected caret at source offset ${pos}`);
  return caret;
}

/** Maps a source substring + offset through rendered caret and back to source. */
function checkRoundTrip(
  source: string,
  rendered: string,
  checks: [needle: string, offset?: number][],
) {
  const segments = segmentsOf(rendered);
  const pieces = alignMarkdown(source, segments);
  for (const [needle, offset = 0] of checks) {
    const pos = source.indexOf(needle) + offset;
    expect(pos).toBeGreaterThanOrEqual(0);
    const caret = mustCaret(source, pieces, pos);
    expect(sourceAt(pieces, caret.node, caret.offset)).toBe(pos);
    expect(segments[caret.node]?.text[caret.offset]).toBe(source[pos]);
  }
  return { segments, pieces };
}

test("headings, paragraphs, inline styles, lists, quotes, code blocks, and tables map character-for-character", () => {
  const source = [
    "# Title **bold**",
    "",
    "Paragraph with *italic*, `code`, and ~~strike~~.",
    "Second line of paragraph.",
    "",
    "- First item",
    "  - Nested **item**",
    "- Second item",
    "",
    "1. Ordered one",
    "2. Ordered two",
    "",
    "> Quote line 1",
    "> Quote line 2",
    "",
    "```ts",
    "const x = 1;",
    "console.log(x);",
    "```",
    "",
    "    indented code",
    "    second line",
    "",
    "| Col A | Col B |",
    "|-------|-------|",
    "| alpha | beta  |",
  ].join("\n");

  checkRoundTrip(source, reply(source), [
    ["Title", 0],
    ["Title", 3],
    ["bold", 0],
    ["bold", 2],
    ["Paragraph", 4],
    ["italic", 3],
    ["code", 2],
    ["strike", 1],
    ["Second line", 7],
    ["First item", 6],
    ["Nested", 2],
    ["item**", 2],
    ["Second item", 3],
    ["Ordered one", 8],
    ["Ordered two", 8],
    ["Quote line 1", 6],
    ["Quote line 2", 6],
    ["const x = 1;", 0],
    ["const x = 1;", 6],
    ["console.log(x);", 8],
    ["indented code", 9],
    ["second line", 7],
    ["Col A", 4],
    ["Col B", 4],
    ["alpha", 2],
    ["beta", 3],
  ]);
});

test("links, org links, images, and bare URLs never match subsequent text inside URLs", () => {
  const source = [
    "See [bar](https://bar.com/baz)**baz** and [the **docs**](https://example.com/docs) after.",
    "",
    "Org [[https://example.com/foo][foo]] and [[file:~/a.org]] end.",
    "",
    "Bare https://example.com/x and [[https://example.com/y][y]] ok.",
    "",
    "![my chart](https://example.com/chart.png) after image and ![](https://example.com/pic.png) done.",
  ].join("\n");

  const segments = segmentsOf(reply(source));
  const pieces = alignMarkdown(source, segments);

  // `baz` after `[bar](https://bar.com/baz)` must map to `**baz**`, not inside the URL.
  const bazInBold = source.indexOf("**baz**") + 2;
  const bazCaret = mustCaret(source, pieces, bazInBold);
  expect(sourceAt(pieces, bazCaret.node, bazCaret.offset)).toBe(bazInBold);

  // `foo` in `[[https://example.com/foo][foo]]` must map to the label `[foo]`, not the target.
  const fooLabel = source.indexOf("][foo]]") + 2;
  const fooCaret = mustCaret(source, pieces, fooLabel);
  expect(sourceAt(pieces, fooCaret.node, fooCaret.offset)).toBe(fooLabel);

  // Bare URL before an org link on the same line maps to the bare URL itself.
  const bareUrl = source.indexOf("https://example.com/x");
  const bareCaret = mustCaret(source, pieces, bareUrl + 8);
  expect(sourceAt(pieces, bareCaret.node, bareCaret.offset)).toBe(bareUrl + 8);

  // Image alt maps to `my chart` inside `![my chart](...)`, skipping `Image: `.
  const chartPos = source.indexOf("my chart") + 3;
  const chartCaret = mustCaret(source, pieces, chartPos);
  expect(segments[chartCaret.node]?.text[chartCaret.offset]).toBe("c");
  expect(sourceAt(pieces, chartCaret.node, chartCaret.offset)).toBe(chartPos);

  // Text after image maps after `)`.
  const afterImg = source.indexOf("after image");
  const afterCaret = mustCaret(source, pieces, afterImg);
  expect(sourceAt(pieces, afterCaret.node, afterCaret.offset)).toBe(afterImg);

  // Text after empty-alt image maps after `)`.
  const donePos = source.indexOf("done.");
  const doneCaret = mustCaret(source, pieces, donePos);
  expect(sourceAt(pieces, doneCaret.node, doneCaret.offset)).toBe(donePos);
});

test("repeated text across blocks and within a single line maps to the right occurrence", () => {
  const source = ["echo **echo** echo", "", "echo", "", "echo"].join("\n");

  const segments = segmentsOf(reply(source));
  const pieces = alignMarkdown(source, segments);

  const occurrences: number[] = [];
  for (
    let i = source.indexOf("echo");
    i >= 0;
    i = source.indexOf("echo", i + 1)
  )
    occurrences.push(i);
  expect(occurrences).toHaveLength(5);

  for (const pos of occurrences) {
    const caret = mustCaret(source, pieces, pos + 2);
    expect(sourceAt(pieces, caret.node, caret.offset)).toBe(pos + 2);
  }
});

test("prompts with hard line breaks (<br>) map every line accurately", () => {
  const source = "First line\nSecond **line**\nThird line\n\nFourth paragraph";
  const segments = segmentsOf(prompt(source));
  const pieces = alignMarkdown(source, segments);

  checkRoundTrip(source, prompt(source), [
    ["First line", 0],
    ["First line", 6],
    ["Second", 0],
    ["Second", 3],
    ["line**", 2],
    ["Third line", 0],
    ["Third line", 6],
    ["Fourth", 3],
  ]);

  // Offset 0 before the `\n` after `<br>` maps to the start of the line after `<br>`.
  const secondSeg = segments.findIndex((s) => s.text.startsWith("\nSecond"));
  expect(secondSeg).toBeGreaterThanOrEqual(0);
  expect(sourceAt(pieces, secondSeg, 0)).toBe(source.indexOf("Second"));
});

test("escapes, HTML entities, and fenced code inside quotes/lists map accurately", () => {
  const source = [
    "Use \\*stars\\* and &amp; entity and a|b.",
    "",
    "> ```js",
    "> const n = 42;",
    ">",
    "> return n;",
    "> ```",
    "",
    "| a\\|b | &amp; \\*ok\\* |",
    "|---|---|",
    "| x | y |",
  ].join("\n");

  checkRoundTrip(source, reply(source), [
    ["stars", 2],
    ["entity", 3],
    ["a|b.", 2],
    ["const n = 42;", 6],
    ["return n;", 7],
    ["ok", 1],
  ]);

  // Empty line inside fenced code block round-trips.
  const segments = segmentsOf(reply(source));
  const pieces = alignMarkdown(source, segments);
  const emptyLinePos = source.indexOf(">\n") + 1;
  const caret = mustCaret(source, pieces, emptyLinePos);
  expect(sourceAt(pieces, caret.node, caret.offset)).toBe(emptyLinePos);

  // Escaped backslash and CRLF line endings round-trip.
  const crlf = "Path C:\\\\tmp\\\\file\r\n\r\nSecond **word** here.\r\n";
  checkRoundTrip(crlf, reply(crlf), [
    ["tmp", 1],
    ["file", 2],
    ["word", 2],
    ["here.", 1],
  ]);
});

test("caretIn resolves markup positions onto the next piece on the same line or nearer piece", () => {
  const source = "## Heading\n\nBefore **bold** after\n\nEnd";
  const segments = segmentsOf(reply(source));
  const pieces = alignMarkdown(source, segments);

  // Inside `## ` before `Heading` -> start of `Heading`.
  const hCaret = mustCaret(source, pieces, 1);
  expect(sourceAt(pieces, hCaret.node, hCaret.offset)).toBe(
    source.indexOf("Heading"),
  );

  // Right before opening `**` is the end of `"Before "`.
  const boldOpen = source.indexOf("**bold**");
  const beforeCaret = mustCaret(source, pieces, boldOpen);
  expect(sourceAt(pieces, beforeCaret.node, beforeCaret.offset)).toBe(boldOpen);

  // Inside opening `**` before `bold` -> start of `bold`.
  const openCaret = mustCaret(source, pieces, boldOpen + 1);
  expect(sourceAt(pieces, openCaret.node, openCaret.offset)).toBe(boldOpen + 2);

  // On closing `**` before ` after` -> start of ` after`.
  const boldClose = source.indexOf("** after") + 1;
  const closeCaret = mustCaret(source, pieces, boldClose);
  expect(sourceAt(pieces, closeCaret.node, closeCaret.offset)).toBe(
    source.indexOf(" after"),
  );
});
