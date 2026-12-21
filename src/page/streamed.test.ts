import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { nextReply, shownReply } from "./streamed.ts";

test("a part at 0 starts the reply, a later part adds to it, and null ends it", () => {
  const started = nextReply(null, { id: "m1", at: 0, text: "Hello" });
  expect(started).toEqual({ id: "m1", text: "Hello" });
  const grown = nextReply(started, { id: "m1", at: 5, text: " world" });
  expect(grown).toEqual({ id: "m1", text: "Hello world" });
  expect(nextReply(grown, { id: "m2", at: 0, text: "Next" })).toEqual({
    id: "m2",
    text: "Next",
  });
  expect(nextReply(grown, null)).toBeNull();
});

test("a part that does not fit drops the reply, rather than show a wrong text", () => {
  const reply = { id: "m1", text: "Hello" };
  expect(nextReply(reply, { id: "m1", at: 3, text: "p" })).toBeNull();
  expect(nextReply(reply, { id: "m2", at: 5, text: "!" })).toBeNull();
  expect(nextReply(null, { id: "m1", at: 5, text: "!" })).toBeNull();
});

const reply = (id: string | undefined, at: number): Entry => ({
  kind: "reply",
  text: "Hello world",
  final: true,
  time: null,
  at,
  n: 0,
  ...(id && { id }),
});

test("the page shows the reply while a turn runs, until an entry names its message", () => {
  const streamed = { id: "m2", text: "Hello wor" };
  const older = [reply("m1", 0), reply(undefined, 10)];
  expect(shownReply(streamed, true, older)).toBe(streamed);
  // The transcript's line came: the entry shows the text, once.
  expect(shownReply(streamed, true, [...older, reply("m2", 20)])).toBeNull();
  // A stop, a failure, or a death ends the turn: the transcript decides.
  expect(shownReply(streamed, false, older)).toBeNull();
  // Whitespace alone shows nothing, as the parsers make no entry of it.
  expect(shownReply({ id: "m2", text: "\n\n" }, true, older)).toBeNull();
  expect(shownReply(null, true, older)).toBeNull();
});

test("only a reply entry names the message: its thinking and its calls do not", () => {
  const streamed = { id: "m1", text: "Hello" };
  const thinking: Entry = {
    kind: "thinking",
    text: "…",
    time: null,
    at: 0,
    n: 0,
  };
  expect(shownReply(streamed, true, [thinking])).toBe(streamed);
});
