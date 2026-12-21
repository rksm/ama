import { expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import {
  agentHref,
  agentMarkdownLink,
  agentName,
  blockLink,
  blockOfHash,
  blockPart,
  noteLink,
} from "./agent-links.ts";
import { quoteText } from "./quote.ts";

test("a quote names its agent, links its block, and keeps its text exact in a fence", () => {
  expect(
    quoteText({
      source: "demo · porter [old]",
      link: blockLink("storm:porter-k7m2x", "81234.0.mif3k2l9"),
      what: "Edit call at 12:34",
      text: "\n-  old line  \n+  new ``` line\n\n",
    }),
  ).toBe(
    "From [demo · porter \\[old\\]](ama:storm:porter-k7m2x#81234.0.mif3k2l9), Edit call at 12:34:\n\n````quote\n\n-  old line  \n+  new ``` line\n\n\n````\n\n",
  );
});

test("a note's quote links the note, whose link says what it is", () => {
  expect(
    quoteText({
      source: "Relay plan",
      link: noteLink("relay-plan-wen8j"),
      text: "The relay waits.",
    }),
  ).toBe(
    "From [Relay plan](ama:note:relay-plan-wen8j):\n\n```quote\nThe relay waits.\n```\n\n",
  );
});

test("the fence keeps the selected text exact, as Markdown reads it back", () => {
  const md = new MarkdownIt();
  for (const text of [
    "\n  indented\n\ttab  ",
    "ends in a break\n",
    "  two\n\n\nblank lines\n\n",
    "`one` and ```` four",
  ]) {
    const quoted = quoteText({
      source: "a",
      link: "ama:a",
      what: "reply",
      text,
    });
    const fence = md.parse(quoted, {}).find((t) => t.type === "fence");
    // A fence's content ends in its last line's break.
    expect(fence?.content).toBe(`${text}\n`);
  }
});

test("a block link names its agent and opens the conversation at the block", () => {
  const time = "2026-11-25T12:34:56.789Z";
  const part = blockPart({ at: 81234, n: 2, time });
  expect(part).toMatch(/^81234\.2\.[0-9a-z]{1,9}$/);
  const name = agentName(blockLink("storm:porter-k7m2x", part));
  expect(name).toBe(`storm:porter-k7m2x#${part}`);
  expect(agentHref(name ?? "")).toBe(
    `/agents/storm/porter-k7m2x#block=${part}`,
  );
  expect(blockOfHash(`#block=${part}`)?.key).toBe("81234 2");
  expect(blockOfHash("#started")).toBeNull();
  // A block part that names no block, or no line's stamp, makes no agent link.
  expect(agentName("ama:porter-k7m2x#top")).toBeNull();
  expect(agentName("ama:porter-k7m2x#81234.2")).toBeNull();
  expect(agentName(blockLink("porter-k7m2x"))).toBe("porter-k7m2x");
});

test("a block link opens only the line that it quoted, not another line at the same offset", () => {
  const time = "2026-11-25T12:34:56.789Z";
  const link = blockOfHash(`#block=${blockPart({ at: 0, n: 0, time })}`);
  expect(link?.same({ time })).toBe(true);
  // The first line of a new conversation after Claude's /clear, at offset 0.
  expect(link?.same({ time: "2026-11-25T13:00:01.002Z" })).toBe(false);
  // A line without a time is never the line of a link that names a time.
  expect(link?.same({ time: null, text: "Question 0" })).toBe(false);
  // A line without a time stamps what it holds: its ID, or its text.
  const untimed = blockOfHash(
    `#block=${blockPart({ at: 0, n: 0, time: null, text: "Question 0" })}`,
  );
  expect(untimed?.same({ time: null, text: "Question 0" })).toBe(true);
  expect(untimed?.same({ time: null, text: "Question 1" })).toBe(false);
  expect(untimed?.same({ time })).toBe(false);
  // An entry with nothing to stamp gets no block part, so no link names it.
  expect(blockPart({ at: 0, n: 0, time: null })).toBeUndefined();
  expect(blockOfHash("#block=0.0.0")?.same({ time: null })).toBe(false);
});

test("a search match's block link carries its query, which the page puts the cursor on", () => {
  const part = blockPart({ at: 81234, n: 2, time: "2026-11-25T12:34:56.789Z" });
  // A link without a query, as a quote writes, has no match.
  expect(blockOfHash(`#block=${part}`)?.match).toBeNull();
  const link = blockOfHash(`#block=${part}&q=foo.bar&word=1&case=sensitive`);
  expect(link?.key).toBe("81234 2");
  expect(link?.same({ time: "2026-11-25T12:34:56.789Z" })).toBe(true);
  expect(link?.match?.test("a foo.bar b")).toBe(true);
  // Literal, whole words, and case-sensitive, as the query says.
  expect("a fooxbar Foo.bar foo.bars".match(link?.match ?? /x/)).toBeNull();
  const regex = blockOfHash(`#block=${part}&q=ba%2B&regex=1`)?.match;
  expect("a BAAA b".match(regex ?? /x/)?.[0]).toBe("BAAA");
  // A query that is no valid search names the block without a match.
  expect(blockOfHash(`#block=${part}&q=(&regex=1`)?.match).toBeNull();
  expect(blockOfHash(`#block=${part}&case=odd&q=x`)?.match).toBeNull();
  expect(blockOfHash(`#block=${part}&`)?.key).toBe("81234 2");
});

test("agentMarkdownLink builds a full Markdown ama: link with workspace and name", () => {
  expect(
    agentMarkdownLink({
      machine: "storm",
      id: "porter-k7m2x",
      workspace: "demo",
      name: "porter",
    }),
  ).toBe("[demo · porter](ama:storm:porter-k7m2x)");
  expect(
    agentMarkdownLink({
      machine: "storm",
      id: "porter-k7m2x",
      workspace: "",
      name: "porter [v2]",
    }),
  ).toBe("[porter \\[v2\\]](ama:storm:porter-k7m2x)");
  expect(
    agentMarkdownLink({
      machine: "storm",
      id: "porter-k7m2x",
      workspace: null,
      name: null,
    }),
  ).toBe("[porter-k7m2x](ama:storm:porter-k7m2x)");
});
