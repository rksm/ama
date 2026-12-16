import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { BranchLink } from "../runner/record.ts";
import {
  type FamilyTurns,
  familyJson,
  lineSplit,
  readFamily,
} from "./branches.ts";
import { ClosedList } from "./closed.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };
const EARLY = "2026-12-05T09:00:00.000Z";
const LATE = "2026-12-05T11:00:00.000Z";
const FORKED = Date.parse("2026-12-05T10:00:00.000Z");

const prompt = (at: number, text: string, time = EARLY): Entry => ({
  kind: "prompt",
  text,
  absorbed: false,
  images: [],
  id: `p${at}`,
  time,
  at,
  n: 0,
});

function agent(
  id: string,
  branch?: BranchLink,
  createdAt = branch ? FORKED : 0,
): RecordView {
  return {
    id,
    workspaceId: "w1",
    harness: "claude",
    name: `${id} name`,
    status: "idle",
    unread: false,
    conversation: {
      source: "ama:claude",
      agent: "claude",
      kind: "id",
      value: id,
    },
    cwd: "/tmp",
    createdAt,
    seq: 1,
    runner: {
      activity: "idle",
      requests: [],
      queue: [],
      rev: 1,
      turns: 1,
      readTurns: 1,
      parent: null,
      profile: "claude",
      notes: [],
      closed: null,
      model: "opus",
      effort: null,
      permissionMode: null,
      asks: false,
      context: { tokens: 10, window: 100 },
      run: null,
      rewind: null,
      proto: 1,
      needsRestart: null,
      background: [],
      ...(branch && { branch }),
    },
  };
}

/** The conversations, by agent ID. */
const conversations: Record<string, Entry[]> = {
  root: [
    prompt(10, "a"),
    prompt(20, "b"),
    prompt(30, "x"),
    { kind: "rewind", after: 25, time: EARLY, at: 40, n: 0 },
    prompt(40, "c"),
    {
      kind: "divider",
      label: "Merged from left name",
      text: "",
      merge: {
        id: "bm-1",
        way: "turns",
        source: {
          agent: "left",
          name: "left name",
          harness: "claude",
          model: null,
        },
        upto: 35,
        as: "history",
      },
      time: LATE,
      at: 50,
      n: 0,
    },
    prompt(60, "d", LATE),
  ],
  // Leaves the root after b, and holds two own turns.
  left: [
    prompt(10, "a"),
    prompt(20, "b"),
    prompt(30, "e", LATE),
    prompt(40, "f", LATE),
  ],
  // A fork of left at its first turn, which the root owns.
  deep: [prompt(10, "a"), prompt(20, "g", LATE)],
  // Kept three turns of the root, but its edit changed the second prompt.
  edited: [prompt(10, "a"), prompt(20, "B"), prompt(30, "c", LATE)],
  // A Claude fork after a compaction: a copy from the compaction on, which
  // lacks a and b.
  cut: [
    { kind: "divider", label: "Compacted", text: "", time: EARLY, at: 5, n: 0 },
    prompt(10, "c"),
    prompt(20, "d", LATE),
    prompt(30, "i", LATE),
  ],
  // A whole copy of the root's file, with the part that the root dropped.
  copy: [
    prompt(10, "a"),
    prompt(20, "b"),
    prompt(30, "x"),
    { kind: "rewind", after: 25, time: EARLY, at: 40, n: 0 },
    prompt(40, "c"),
    prompt(60, "d", LATE),
    prompt(70, "j", LATE),
  ],
  // Kept a, b, and x, which the root's rewind dropped later.
  hangs: [
    prompt(10, "a"),
    prompt(20, "b"),
    prompt(30, "x"),
    prompt(40, "h", LATE),
  ],
};

function family(
  failing?: string,
  turns: FamilyTurns = new Map(),
  reads: string[] = [],
) {
  const store = new Store([local]);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [
      agent("root"),
      agent("left", { parent: "root", turns: 2 }),
      agent("deep", { parent: "left", turns: 1 }),
      agent("hangs", { parent: "root", turns: 3 }),
      agent("cut", { parent: "root", turns: 4 }),
      agent("copy", { parent: "root", turns: 4 }),
      agent("stranger"),
    ],
  });
  const closed = new ClosedList([
    {
      closedAt: 1,
      target: "local",
      machine: "box",
      record: agent("edited", { parent: "root", turns: 3 }),
      workspaceLabel: null,
      labels: [],
      summary: null,
      manualStatus: null,
      lastActivity: null,
      outdated: false,
    },
  ]);
  const page = async (a: { conversation?: { value: string } | null }) => {
    reads.push(a.conversation?.value ?? "");
    if (a.conversation?.value === failing) throw new Error("SSH timed out");
    return {
      entries: conversations[a.conversation?.value ?? ""] ?? [],
      usage: [{ at: 10, tokens: 25, window: null }],
      before: null,
      end: 100,
    };
  };
  return readFamily(
    {
      store,
      closed,
      reader: { newestPage: page, olderPage: async () => null },
      turns,
    },
    local,
    "deep",
  );
}

test("the family holds every branch, each after the line that owns its branch point", async () => {
  const found = await family();
  if (!found) throw new Error("no family");
  const json = familyJson(found, "deep");
  const rows = json.branches.map((b) => [
    b.id,
    b.parent,
    b.shared,
    b.turns.map((t) => `${t.number}${t.text}`).join(" "),
  ]);
  expect(rows).toEqual([
    ["root", null, 0, "1a 2b 3c 4d"],
    ["root@40", "root", 2, "3x"],
    ["hangs", "root@40", 3, "4h"],
    ["copy", "root", 4, "5j"],
    ["cut", "root", 4, "5i"],
    ["deep", "root", 1, "2g"],
    ["edited", "root", 1, "2B 3c"],
    ["left", "root", 2, "3e 4f"],
  ]);

  const root = json.branches[0];
  expect(root?.agent).toEqual({
    name: "root name",
    harness: "claude",
    model: "opus",
    status: "unsummarized",
    address: "/agents/box/root",
  });
  expect(root?.turns[0]?.context).toBe(0.25);
  // Each entry names its block as the conversation page links it.
  expect(root?.turns[0]?.prompt).toEqual({
    at: 10,
    n: 0,
    block: `10.0.${Date.parse(EARLY).toString(36)}`,
  });
  expect(root?.merges).toEqual([
    {
      entry: { at: 50, n: 0, block: `50.0.${Date.parse(LATE).toString(36)}` },
      time: Date.parse(LATE),
      after: 3,
      source: "left",
      sourceName: "left name",
      way: "turns",
      through: 3,
    },
  ]);
  expect(json.branches.find((b) => b.id === "edited")?.agent?.address).toBe(
    "/closed/box/edited",
  );
  expect(json.branches.find((b) => b.id === "root@40")?.agent).toBeNull();
  expect(json.branches.some((b) => b.id === "stranger")).toBe(false);
});

test("lineSplit says where the source's line leaves the target's", async () => {
  const found = await family();
  if (!found) throw new Error("no family");
  expect(lineSplit(found, "left", "root")).toEqual({ turn: 2, from: 30 });
  expect(lineSplit(found, "root", "left")).toEqual({ turn: 2, from: 40 });
  expect(lineSplit(found, "deep", "left")).toEqual({ turn: 1, from: 20 });
  expect(lineSplit(found, "left", "deep")).toEqual({ turn: 1, from: 20 });
  // A source that starts late names its turns in its own short file.
  expect(lineSplit(found, "cut", "root")).toEqual({ turn: 4, from: 30 });
  expect(lineSplit(found, "root", "cut")).toEqual({ turn: 4, from: null });
  expect(lineSplit(found, "cut", "left")).toEqual({ turn: 2, from: 10 });
  expect(lineSplit(found, "left", "nobody")).toBeNull();
});

test("a member whose conversation fails to read fails the family", async () => {
  await expect(family("left")).rejects.toThrow("SSH timed out");
});

test("a second read skips the members that did not change since the last", async () => {
  const turns: FamilyTurns = new Map();
  const first: string[] = [];
  const again: string[] = [];
  const found = await family(undefined, turns, first);
  const second = await family(undefined, turns, again);
  if (!found || !second) throw new Error("no family");
  expect(first.length).toBeGreaterThan(0);
  expect(again).toEqual([]);
  expect(familyJson(second, "deep")).toEqual(familyJson(found, "deep"));
});
