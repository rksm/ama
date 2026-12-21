import { expect, test } from "bun:test";
import { labelChip, noteHtml } from "./html.ts";

test("a summary's note escapes its text and shows only web links", () => {
  const html = noteHtml(
    "Run `just test` <b>now</b>",
    [
      { label: "PR <1>", url: 'https://example.com/?a="b"' },
      { label: "bad", url: "javascript:alert(1)" },
    ],
    "summarized 5 min ago",
    true,
  );
  expect(html).toBe(
    'Run <code>just test</code> &lt;b&gt;now&lt;/b&gt;<div class="links"><a href="https://example.com/?a=&quot;b&quot;" target="_blank" rel="noopener">PR &lt;1&gt;</a></div><div class="ran">summarized 5 min ago<span class="tag" title="The agent did something after this summary.">outdated</span></div>',
  );
});

test("a label's chip keeps its hue and escapes its name", () => {
  expect(labelChip("herdr")).toBe(labelChip("herdr"));
  expect(labelChip("herdr")).toMatch(
    /^<span class="label-chip" style="--hue: \d+">herdr<\/span>$/,
  );
  expect(labelChip("<b>")).toContain("&lt;b&gt;");
});
