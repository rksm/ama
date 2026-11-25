import { expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import { agentHref, agentName, blockLink, blockOfHash } from "./agent-links.ts";
import { quoteText } from "./quote.ts";

test("a quote names its agent, links its block, and keeps its text exact in a fence", () => {
  expect(
    quoteText({
      source: "demo · porter [old]",
      link: blockLink("storm:porter-k7m2x", "81234 0"),
      what: "Edit call at 12:34",
      text: "\n-  old line  \n+  new ``` line\n\n",
    }),
  ).toBe(
    "From [demo · porter \\[old\\]](ama:storm:porter-k7m2x#81234.0), Edit call at 12:34:\n\n````\n\n-  old line  \n+  new ``` line\n\n````\n\n",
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
    // A fence's content ends in a line break, which a text without one gets.
    expect(fence?.content).toBe(text.endsWith("\n") ? text : `${text}\n`);
  }
});

test("a block link names its agent and opens the conversation at the block", () => {
  const name = agentName(blockLink("storm:porter-k7m2x", "81234 2"));
  expect(name).toBe("storm:porter-k7m2x#81234.2");
  expect(agentHref(name ?? "")).toBe(
    "/agents/storm/porter-k7m2x#block=81234.2",
  );
  expect(blockOfHash("#block=81234.2")).toBe("81234 2");
  expect(blockOfHash("#started")).toBeNull();
  // A block part that names no block makes no agent link.
  expect(agentName("ama:porter-k7m2x#top")).toBeNull();
  expect(agentName(blockLink("porter-k7m2x"))).toBe("porter-k7m2x");
});
