import { expect, test } from "bun:test";
import {
  alignTables,
  links,
  paths,
  prompt,
  reply,
  sections,
} from "./markdown.ts";

test("raw HTML stays text", () => {
  const html = reply('<script>alert(1)</script> <img src="https://x.test/a">');
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;script&gt;");
});

test("links take only http, https, and mailto, and open in a new tab", () => {
  expect(reply("[a](javascript:alert(1))")).not.toContain("<a");
  expect(reply("[a](file:///etc/passwd)")).not.toContain("<a");
  expect(reply("[a](mailto:robert@example.com)")).toContain(
    'href="mailto:robert@example.com"',
  );
  expect(reply("See https://example.com/x")).toContain(
    '<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">',
  );
});

test("an agent link opens the agent's page in the dashboard, without a tab of its own", () => {
  expect(reply("Ask [the reviewer](ama:quiet-otter-k7m2x).")).toBe(
    '<p data-line="0">Ask <a href="/agents/local/quiet-otter-k7m2x" data-agent="quiet-otter-k7m2x" title="quiet-otter-k7m2x">the reviewer</a>.</p>\n',
  );
  // A bare link takes the conversation's machine when rendered on a host.
  expect(reply("Ask [the reviewer](ama:quiet-otter-k7m2x).", "agent-1")).toBe(
    '<p data-line="0">Ask <a href="/agents/agent-1/quiet-otter-k7m2x" data-agent="agent-1:quiet-otter-k7m2x" title="agent-1:quiet-otter-k7m2x">the reviewer</a>.</p>\n',
  );
  // An explicit machine always wins over the conversation's machine.
  expect(reply("[w](ama:storm:quiet-otter-k7m2x)", "agent-1")).toContain(
    '<a href="/agents/storm/quiet-otter-k7m2x" data-agent="storm:quiet-otter-k7m2x"',
  );
  // A name with its machine, as ama agents prints it.
  expect(reply("[w](ama:agent-1:quiet-otter-k7m2x)")).toContain(
    '<a href="/agents/agent-1/quiet-otter-k7m2x" data-agent="agent-1:quiet-otter-k7m2x"',
  );
  // A link to a block of the agent's conversation, as a quote writes it.
  expect(reply("[w](ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9)")).toContain(
    '<a href="/agents/storm/quiet-otter-k7m2x#block=81234.0.mif3k2l9" data-agent="storm:quiet-otter-k7m2x#81234.0.mif3k2l9"',
  );
  // An ID that no agent can have stays text.
  expect(reply("[w](ama:../../api/state)")).not.toContain("<a");
  expect(links("[w](ama:quiet-otter-k7m2x)")).toEqual([
    { label: "w", url: "ama:quiet-otter-k7m2x" },
  ]);
  // o checks no agent link as a file.
  expect(paths("[w](ama:quiet-otter-k7m2x) and [f](notes.md)")).toEqual([
    "notes.md",
  ]);
});

test("a note link shows the note on the notes page, and names no agent", () => {
  expect(reply("See [Relay plan](ama:note:relay-plan-wen8j).")).toBe(
    '<p data-line="0">See <a href="/notes#heading=id:relay-plan-wen8j" data-note="relay-plan-wen8j" title="Note relay-plan-wen8j">Relay plan</a>.</p>\n',
  );
  expect(reply("[a](ama:note:relay-plan-wen8j)", "storm")).not.toContain(
    "data-agent",
  );
  // A note's ID may hold any character, which its link encodes.
  expect(reply("[a](ama:note:My%20plan)")).toContain(
    'href="/notes#heading=id:My%20plan" data-note="My plan"',
  );
  expect(links("[a](ama:note:relay-plan-wen8j)")).toEqual([
    { label: "a", url: "ama:note:relay-plan-wen8j" },
  ]);
  expect(paths("[a](ama:note:relay-plan-wen8j)")).toEqual([]);
});

test("a log link opens /status/log/... with data-ama-log, and names no agent or file", () => {
  expect(
    reply("Check [runner unit](ama:log:runner:storm:alpha-1?source=unit)."),
  ).toBe(
    '<p data-line="0">Check <a href="/status/log/runner/storm/alpha-1?source=unit" data-ama-log="ama:log:runner:storm:alpha-1?source=unit" title="ama:log:runner:storm:alpha-1?source=unit">runner unit</a>.</p>\n',
  );
  expect(
    reply("[srv](ama:log:server:storm?source=journal)", "storm"),
  ).toContain(
    'href="/status/log/server/storm?source=journal" data-ama-log="ama:log:server:storm?source=journal"',
  );
  expect(reply("[srv](ama:log:server:storm)", "storm")).not.toContain(
    "data-agent",
  );
  // Invalid log links stay plain text spans.
  expect(reply("[bad](ama:log:runner:storm:BAD_ID)")).not.toContain("<a");
  expect(reply("[bad](ama:log:unknown:storm)")).not.toContain("<a");
  expect(links("[sub](ama:log:subsystem:copilot)")).toEqual([
    { label: "sub", url: "ama:log:subsystem:copilot" },
  ]);
  expect(paths("[sub](ama:log:subsystem:copilot) and notes.md")).toEqual([
    "notes.md",
  ]);
});

test("a link to anything else shows its text, with the address as its title", () => {
  expect(
    reply("See [readings.csv](/home/sample/data/readings%20old.csv)."),
  ).toBe(
    '<p data-line="0">See <span title="/home/sample/data/readings old.csv">readings.csv</span>.</p>\n',
  );
  expect(reply('[a](javascript:alert("x"))')).toContain(
    '<span title="javascript:alert(&quot;x&quot;)">a</span>',
  );
});

test("an image becomes a link to its URL, so the page loads nothing", () => {
  const html = reply("![chart](https://example.com/a.png?secret=1)");
  expect(html).not.toContain("<img");
  expect(html).toContain(
    '<a href="https://example.com/a.png?secret=1" target="_blank" rel="noopener noreferrer">Image: chart</a>',
  );
  // markdown-it allows data: images by default; this page does not.
  expect(reply("![x](data:image/png;base64,AAAA)")).not.toContain("<a");
});

test("code blocks get colors, and their text stays escaped", () => {
  const html = reply('```ts\nconst a = "<b>";\n```');
  expect(html).toContain('<span class="hljs-keyword">const</span>');
  expect(html).toContain("&lt;b&gt;");
  expect(html).not.toContain("<b>");
});

test("a prompt keeps its line breaks", () => {
  expect(prompt("one\ntwo")).toContain("<br>");
  expect(reply("one\ntwo")).not.toContain("<br>");
});

test("links lists a text's links in order, each with its text or its bare address", () => {
  expect(
    links(
      "See [PR #12](https://github.com/a/b/pull/12), [**the** `docs`](https://example.com/docs),\nand https://example.com/x?y=1. A [file](/tmp/a.txt) is a link too, and README.md is none.",
    ),
  ).toEqual([
    { label: "PR #12", url: "https://github.com/a/b/pull/12" },
    { label: "the docs", url: "https://example.com/docs" },
    { label: "https://example.com/x?y=1", url: "https://example.com/x?y=1" },
    { label: "file", url: "/tmp/a.txt" },
  ]);
});

test("paths lists what may name a file: link addresses, and code spans and words with a slash or an extension", () => {
  expect(
    paths(
      "Saved the draft to `/tmp/pr-6249-comment.md` (see ~/org/private.org). Notes in `WIP.org` and notes.md, the fix in server-directory/src/postgres.rs:42.\nCodex links [main.rs](</home/r/My Repo/main.rs:7>), the gallery is `file:///tmp/ui/index.html` or file:///tmp/ui/a.html, and https://example.com/a/b and [PR](https://x.org/p/1) are web links. `npm test`, version 0.166, and the end. are no paths. and/or is none either, but the server checks it.",
    ),
  ).toEqual([
    "/tmp/pr-6249-comment.md",
    "~/org/private.org",
    "WIP.org",
    "notes.md",
    "server-directory/src/postgres.rs:42",
    "/home/r/My Repo/main.rs:7",
    "file:///tmp/ui/index.html",
    "file:///tmp/ui/a.html",
    "and/or",
  ]);
});

test("Org links and Markdown links with spaces in the address show their text, with the address as the title", () => {
  const text =
    "See [`a()` fails](~/n/F.org::*=a= fails) and [[file:~/n/F.org::*Next][the next one]], [[~/n/G.org]], [[https://x.org/p][the page]], and `[[kept]]`.";
  expect(reply(text)).toBe(
    '<p data-line="0">See <span title="~/n/F.org::*=a= fails"><code>a()</code> fails</span> and <span title="~/n/F.org::*Next">the next one</span>, <span title="~/n/G.org">~/n/G.org</span>, <a href="https://x.org/p" target="_blank" rel="noopener noreferrer">the page</a>, and <code>[[kept]]</code>.</p>\n',
  );
  expect(paths(text)).toEqual([
    "~/n/F.org::*=a= fails",
    "~/n/F.org::*Next",
    "~/n/G.org",
  ]);
});

test("each code block gets a copy button", () => {
  for (const text of ["```ts\nconst a = 1;\n```", "    indented"]) {
    expect(reply(text)).toStartWith(
      '<div class="code-block"><button type="button" class="icon" title="Copy the code"',
    );
  }
  expect(reply("`inline`")).not.toContain("<button");
});

test("sections are the code blocks, quotes, and tables, without fences and quote marks", () => {
  const text = [
    "Intro.",
    "",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "> A quote",
    "> > nested",
    "",
    "- item",
    "",
    "  ```",
    "  indented code",
    "  ```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "    four spaces stay text",
  ].join("\n");
  expect(sections(text)).toEqual([
    { label: "Code block · ts", text: "const a = 1;" },
    { label: "Quote", text: "A quote\n> nested" },
    { label: "Code block", text: "indented code" },
    { label: "Table", text: "| a   | b   |\n| --- | --- |\n| 1   | 2   |" },
  ]);
  expect(sections("Just text, with `code`.")).toEqual([]);
});

test("each block names the line of the text where it starts, for the block editor", () => {
  expect(reply("# A\n\nOne\ntwo\n\n- x\n- y\n\n```\ncode\n```")).toMatch(
    /<h1 data-line="0">.*<p data-line="2">.*<ul data-line="5">\s*<li data-line="5">.*<li data-line="6">.*<code data-line="8">/s,
  );
});

test("a copy pads a table's cells to their column, by its alignment, also in a quote", () => {
  const text = [
    "Before.",
    "",
    "Name | Size | Mid",
    ":-|-:|:-:",
    "`a\\|b` | 1 | x",
    "longer name | 1234",
    "",
    "A paragraph after the table keeps out of its rows.",
    "",
    "## A heading after it",
    "",
    "> | k | v |",
    "> |---|---|",
    "> | key | value |",
    "",
    "```",
    "| not | a table |",
    "|---|---|",
    "```",
  ].join("\n");
  expect(alignTables(text)).toBe(
    [
      "Before.",
      "",
      "| Name        | Size | Mid |",
      "| :---------- | ---: | :-: |",
      "| `a\\|b`      |    1 |  x  |",
      "| longer name | 1234 |     |",
      "",
      "A paragraph after the table keeps out of its rows.",
      "",
      "## A heading after it",
      "",
      "> | k   | v     |",
      "> | --- | ----- |",
      "> | key | value |",
      "",
      "```",
      "| not | a table |",
      "|---|---|",
      "```",
    ].join("\n"),
  );
});
