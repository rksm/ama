import { expect, test } from "bun:test";
import { cut, join, markdown, opensWithBlock, plain } from "./rich-text.ts";

test("a text without Markdown comes out as it went in", () => {
  for (const text of [
    "Cube Nuroad, 58 cm, 450 €, https://example.com/a_b_c?x=*y*",
    "- a list\n* another\n1. third",
    "snake_case_name and 2*3*4 and a lone * or _ or # here",
    "#hashtag, #1 priority, and ** spaced ** marks",
    "an [unclosed link](https://x and `unclosed code",
    "[ftp](ftp://example.com/file) and https://x.com/_under_/*star*",
    "```\nno closing fence",
    "edit __init__.py and __main__, a__b__c, ![diagram](https://x.org/a.png)",
    "",
  ])
    expect(markdown(text)).toEqual(plain(text));
});

test("Robert's summary: headings become bold lines, a link its title", () => {
  const url =
    "https://example.slack.com/archives/C0000000000/p1234567890123456";
  const rich = markdown(
    `# demos-and-feedback\n\n## Alex\n\n- [New background segmentation demo](${url}) at https://demo.example.org/background/demo. Feedback requested.`,
  );
  expect(rich.text).toBe(
    "demos-and-feedback\n\nAlex\n\n- New background segmentation demo at https://demo.example.org/background/demo. Feedback requested.",
  );
  expect(rich.spans).toEqual([
    { type: "bold", offset: 0, length: 18 },
    { type: "bold", offset: 20, length: 4 },
    { type: "text_link", offset: 28, length: 32, url },
  ]);
});

test("bold, italic, code, and fenced blocks; emphasis leaves out code", () => {
  expect(markdown("**Cube** at *450 €* or _less_, see `ad-7`")).toEqual({
    text: "Cube at 450 € or less, see ad-7",
    spans: [
      { type: "bold", offset: 0, length: 4 },
      { type: "italic", offset: 8, length: 5 },
      { type: "italic", offset: 17, length: 4 },
      { type: "code", offset: 27, length: 4 },
    ],
  });
  expect(markdown("**run `ama` now**")).toEqual({
    text: "run ama now",
    spans: [
      { type: "bold", offset: 0, length: 4 },
      { type: "code", offset: 4, length: 3 },
      { type: "bold", offset: 7, length: 4 },
    ],
  });
  expect(markdown("Log:\n```sh\nls -l\nexit 1\n```\nend")).toEqual({
    text: "Log:\nls -l\nexit 1\nend",
    spans: [{ type: "pre", offset: 5, length: 12, language: "sh" }],
  });
  // A link's title stays as typed; the UTF-16 units count, as Telegram's.
  expect(markdown("🚲 [**a**](https://x.org/wiki/A_(b))")).toEqual({
    text: "🚲 **a**",
    spans: [
      {
        type: "text_link",
        offset: 3,
        length: 5,
        url: "https://x.org/wiki/A_(b)",
      },
    ],
  });
});

test("a block at the start, and the cut and the join of spans", () => {
  expect(opensWithBlock("# GitHub PRs\n- one")).toBe(true);
  expect(opensWithBlock("```\ncode\n```")).toBe(true);
  expect(opensWithBlock("found #12")).toBe(false);
  const rich = join([plain("bike:"), markdown("**long bold** tail")], " ");
  expect(rich.spans).toEqual([{ type: "bold", offset: 6, length: 9 }]);
  // The cut keeps a span's start, shortens it, and drops what lies past it.
  expect(cut(rich, 10)).toEqual({
    text: "bike: lon…",
    spans: [{ type: "bold", offset: 6, length: 3 }],
  });
  expect(cut(rich, 6).spans).toEqual([]);
  expect(cut(rich, 99)).toBe(rich);
});
