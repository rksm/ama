import { expect, test } from "bun:test";
import type { MergePlan } from "../view/merge.ts";
import {
  mergedText,
  mergeTokens,
  pickedBlocks,
  shareText,
} from "./merge-plan.ts";

const plan: Pick<MergePlan, "blocks" | "turns"> = {
  blocks: [
    { at: 10, kind: "prompt", text: "Is 2 s enough?", time: null },
    { at: 20, kind: "reply", text: "x".repeat(40), time: null },
    { at: 30, kind: "reply", text: "y".repeat(80), time: null },
  ],
  turns: {
    prompts: 1,
    replies: 2,
    calls: 3,
    tokens: 5000,
    tokensWithoutCalls: 300,
  },
};

test("the picked blocks are the last reply until Robert ticks others", () => {
  expect(pickedBlocks({ picked: null }, plan)).toEqual([30]);
  expect(pickedBlocks({ picked: [10, 20] }, plan)).toEqual([10, 20]);
  expect(pickedBlocks({ picked: null }, { blocks: [] })).toEqual([]);
});

test("a merge's tokens count its text, its picked blocks, or its turns with or without calls", () => {
  const merge = { text: "abcdefgh", picked: null, calls: true };
  expect(mergeTokens({ ...merge, way: "message" }, plan)).toBe(2);
  expect(mergeTokens({ ...merge, way: "blocks" }, plan)).toBe(20);
  expect(mergeTokens({ ...merge, way: "turns" }, plan)).toBe(5000);
  expect(mergeTokens({ ...merge, way: "turns", calls: false }, plan)).toBe(300);
});

test("the share names the target's window, or else the tokens", () => {
  expect(shareText(5000, { tokens: 41_000, window: 200_000 }, "t")).toBe(
    "about 3% of t's context, which is 21% full",
  );
  expect(shareText(10, { tokens: 1, window: 200_000 }, "t")).toBe(
    "about 1% of t's context, which is 0% full",
  );
  expect(shareText(5000, null, "t")).toBe("about 5,000 tokens");
});

test("the echo after a merge says how it went in and whether the source closed", () => {
  const merge = { sourceName: "s", targetName: "t" };
  expect(
    mergedText(
      { ...merge, way: "turns" },
      { as: "history", queued: true, sourceClosed: true },
    ),
  ).toBe("Merged s into t as history, after the running turn, and closed s");
  expect(
    mergedText({ ...merge, way: "message" }, { as: "prompt", queued: false }),
  ).toBe("Merged s into t as a message");
});
