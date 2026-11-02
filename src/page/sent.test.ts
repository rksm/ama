import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { unrecorded, without } from "./sent.ts";

const prompt = (text: string, queued = false): Entry => ({
  at: 0,
  n: 0,
  time: null,
  kind: "prompt",
  text,
  queued,
  images: [],
});
const reply = (text: string): Entry => ({
  at: 0,
  n: 0,
  time: null,
  kind: "reply",
  text,
  final: true,
});

test("a prompt with the same trimmed text takes a sent prompt away", () => {
  expect(unrecorded(["fix it"], [prompt("  fix it\n")])).toEqual([]);
});

test("a queued prompt counts too", () => {
  expect(unrecorded(["fix it"], [prompt("fix it", true)])).toEqual([]);
});

test("other entries and other texts leave the sent prompts", () => {
  const sent = ["fix it", "then test"];
  expect(
    unrecorded(sent, [reply("fix it"), prompt("fix"), prompt("test")]),
  ).toEqual(sent);
});

test("each prompt entry takes away one sent prompt, the oldest first", () => {
  expect(unrecorded(["go", "stop", "go"], [prompt("go")])).toEqual([
    "stop",
    "go",
  ]);
  expect(unrecorded(["go", "go"], [prompt("go"), prompt("go")])).toEqual([]);
});

test("a failed send takes its prompt away", () => {
  expect(without(["a", "b", "a"], "a")).toEqual(["b", "a"]);
  // The transcript recorded it already: nothing changes.
  expect(without(["b"], "a")).toEqual(["b"]);
});
