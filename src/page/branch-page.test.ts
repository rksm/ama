import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { BranchJson, FamilyJson, TurnJson } from "../view/branches.ts";
import {
  branchesLeaving,
  parentName,
  sharedBefore,
  turnWords,
} from "./branch-page.ts";

const turn = (number: number, at: number, replies: number[]): TurnJson => ({
  number,
  prompt: { at, n: 0, block: null },
  time: null,
  text: `turn ${number}`,
  replies: replies.map((r, i) => ({
    at: r,
    n: 0,
    block: null,
    time: null,
    text: "",
    final: i === replies.length - 1,
  })),
  context: null,
  merge: null,
});

const branch = (
  id: string,
  parent: string | null,
  shared: number,
  turns: TurnJson[],
): BranchJson => ({
  id,
  agent: {
    name: `${id} name`,
    harness: "claude",
    model: null,
    status: "done",
    address: `/agents/local/${id}`,
  },
  conversation: id,
  parent,
  shared,
  turns,
  merges: [],
});

const root = branch("root", null, 0, [
  turn(1, 0, [100]),
  turn(2, 200, [300, 400]),
]);
const one = branch("one", "root", 2, [turn(3, 900, [1000])]);
const two = branch("two", "root", 2, []);
const early = branch("early", "root", 1, []);
const family: FamilyJson = {
  machine: "local",
  asked: "root",
  branches: [root, one, two, early, { ...two, id: "root@50", agent: null }],
};

test("branches leave after their branch point's last final reply, those of one turn on one line, and a dropped part shows none", () => {
  const leaving = branchesLeaving(family, root);
  expect([...leaving.keys()]).toEqual(["400 0", "100 0"]);
  expect(leaving.get("400 0")?.map((b) => b.id)).toEqual(["one", "two"]);
  expect(branchesLeaving(family, one).size).toBe(0);
});

test("a branch shares the entries before its first own turn, or before the prompt after its shared ones", () => {
  expect(sharedBefore(root, [])).toBe(0);
  expect(sharedBefore(one, [])).toBe(900);
  const prompt = (at: number): Entry => ({
    at,
    n: 0,
    time: null,
    kind: "prompt",
    text: "",
    absorbed: false,
    images: [],
  });
  expect(sharedBefore(two, [prompt(0), prompt(200)])).toBe(
    Number.POSITIVE_INFINITY,
  );
  expect(sharedBefore(two, [prompt(0), prompt(200), prompt(700)])).toBe(700);
  expect(parentName(family, one)).toBe("root name");
});

test("a block's turn in words, as the branch dialog and the menus say it", () => {
  const b = branch("b", null, 0, [turn(1, 100, [150]), turn(2, 200, [250])]);
  expect(turnWords(b, null)).toBe("its newest turn");
  expect(turnWords(b, 250)).toBe('turn 2, "turn 2"');
  expect(turnWords(b, 100)).toBe('turn 1, "turn 1"');
  expect(turnWords(b, 50)).toBe("the block");
});
