import { afterAll, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainPage } from "../conversation/chain.ts";
import type { Entry } from "../conversation/entries.ts";
import { mergeEndText, mergeMarkerText } from "../conversation/marker.ts";
import type { Agent } from "../conversation/read.ts";
import type { TurnsDelta, TurnsHave } from "../conversation/turns.ts";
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
  fresh = false,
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
    undefined,
    fresh,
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
  // Local reads need no digests.
  for (const entry of turns.values()) expect(entry.have).toBeNull();
  // A fresh ask, as after a change that only the transcript shows, reads again.
  const fresh: string[] = [];
  await family(undefined, turns, fresh, true);
  expect(fresh.sort()).toEqual([...first].sort());
});

const MAIN = new URL("../main.ts", import.meta.url).pathname;
const remoteDir = mkdtempSync(join(tmpdir(), "ama-branches-"));
afterAll(() => rmSync(remoteDir, { recursive: true, force: true }));

const claudePrompt = (uuid: string, text: string, time = EARLY) =>
  JSON.stringify({
    type: "user",
    uuid,
    timestamp: time,
    message: { role: "user", content: text },
  });
const claudeReply = (uuid: string, text: string, time = EARLY) =>
  JSON.stringify({
    type: "assistant",
    uuid,
    timestamp: time,
    message: {
      role: "assistant",
      id: `msg_${uuid}`,
      content: [{ type: "text", text }],
    },
  });
const claudeCompacted = (uuid: string, time = EARLY) =>
  JSON.stringify({
    type: "user",
    uuid,
    timestamp: time,
    isCompactSummary: true,
    message: { role: "user", content: "Summary of earlier work" },
  });

interface QueryLog {
  kind: string;
  input: unknown;
  answer: unknown;
}

/**
 * Fake SSH target whose `ama` runs this repo's real `ama agent query`, logs
 * each query's kind, input, and answer, and optionally rejects `turns-since`
 * or all queries with exit 2 to simulate older machines.
 */
function fakeRemoteMachine(
  name: string,
  mode: "current" | "turns-only" | "no-queries",
): { target: Target; calls: () => QueryLog[] } {
  const bin = join(remoteDir, name);
  const log = join(remoteDir, `${name}.jsonl`);
  mkdirSync(bin);
  const reject =
    mode === "no-queries"
      ? "exit 2"
      : mode === "turns-only"
        ? 'if [ "$3" = "turns-since" ]; then exit 2; fi'
        : "";
  writeFileSync(
    join(bin, "ama"),
    `#!/bin/sh
kind="$3"
input="$(cat)"
${reject}
out="$(printf '%s' "$input" | ${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)} "$@")"
code=$?
if [ "$code" -eq 0 ]; then
  printf '{"kind":%s,"input":%s,"answer":%s}\\n' "$(printf '%s' "$kind" | sed 's/.*/"&"/')" "$input" "$out" >> ${JSON.stringify(log)}
  printf '%s\\n' "$out"
fi
exit "$code"
`,
  );
  chmodSync(join(bin, "ama"), 0o755);
  const target: Target = {
    id: name,
    label: name,
    ssh: ["env", `PATH=${bin}:${process.env.PATH}`],
    session: "s1",
  };
  const calls = (): QueryLog[] => {
    try {
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const parsed = JSON.parse(line) as {
            kind: string;
            input: unknown;
            answer: { answer: unknown };
          };
          return {
            kind: parsed.kind,
            input: parsed.input,
            answer: parsed.answer.answer,
          };
        });
    } catch {
      return [];
    }
  };
  return { target, calls };
}

function pathAgent(
  id: string,
  path: string,
  opts: {
    branch?: BranchLink;
    seq?: number;
    rewind?: string | null;
  } = {},
): RecordView {
  const rec = agent(id, opts.branch);
  return {
    ...rec,
    seq: opts.seq ?? 1,
    conversation: {
      source: "ama:claude",
      agent: "claude",
      kind: "path",
      value: path,
    },
    runner: {
      ...rec.runner,
      rewind: opts.rewind ?? null,
    },
  };
}

test("remote readFamily uses turns-since for growing, merged, rewound, and copied members and matches a whole read", async () => {
  const { target, calls } = fakeRemoteMachine("remote-since", "current");
  const rootPath = join(remoteDir, "root.jsonl");
  const childPath = join(remoteDir, "child.jsonl");
  const lateChildPath = join(remoteDir, "late-child.jsonl");
  const editedCopyPath = join(remoteDir, "root-edited.jsonl");
  const forkedCopyPath = join(remoteDir, "root-forked.jsonl");

  writeFileSync(
    rootPath,
    `${[
      claudePrompt("u1", "one"),
      claudeReply("r1", "a1"),
      claudePrompt("u2", "two"),
      claudeReply("r2", "a2"),
      claudePrompt("u3", "three"),
      claudeReply("r3a", "a3a"),
    ].join("\n")}\n`,
  );
  writeFileSync(
    childPath,
    `${[
      claudePrompt("u1", "one"),
      claudeReply("r1", "a1"),
      claudePrompt("c2", "child two", LATE),
      claudeReply("cr2", "child reply", LATE),
    ].join("\n")}\n`,
  );
  writeFileSync(
    lateChildPath,
    `${[
      claudeCompacted("cmp1"),
      claudePrompt("u3", "three"),
      claudePrompt("l4", "late four", LATE),
    ].join("\n")}\n`,
  );

  const store = new Store([target]);
  const closed = new ClosedList([]);
  const neverReader = {
    newestPage: async () => {
      throw new Error("SSH fallback should not run");
    },
    olderPage: async () => {
      throw new Error("SSH fallback should not run");
    },
  };
  const kept: FamilyTurns = new Map();
  const putAgents = (agents: RecordView[]) =>
    store.applySnapshot(target.id, {
      workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
      agents,
    });
  const readCached = async () => {
    const f = await readFamily(
      { store, closed, reader: neverReader, turns: kept },
      target,
      "root",
    );
    if (!f) throw new Error("expected family");
    return familyJson(f, "root");
  };
  const readWholeFresh = async () => {
    const f = await readFamily(
      { store, closed, reader: neverReader, turns: new Map() },
      target,
      "root",
    );
    if (!f) throw new Error("expected family");
    return familyJson(f, "root");
  };
  const callAt = (index: number): QueryLog => {
    const entry = calls()[index];
    if (!entry) throw new Error(`missing query call ${index}`);
    return entry;
  };

  // 1. First read: nothing held for root or child -> whole lines.
  putAgents([
    pathAgent("root", rootPath, { seq: 1 }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
  ]);
  const firstJson = await readCached();
  expect(calls()).toHaveLength(1);
  expect(calls()[0]?.kind).toBe("turns-since");
  const firstInput = calls()[0]?.input as { have: TurnsHave | null }[];
  expect(firstInput.map((m) => m.have)).toEqual([null, null]);
  expect(firstJson).toEqual(await readWholeFresh());

  // 2. Root grows (new reply + new turn), child stays unchanged, and lateChild joins (nothing held).
  // One query covers both stale members: root with `have`, lateChild with `null`.
  appendFileSync(
    rootPath,
    `${[
      claudeReply("r3b", "a3b", LATE),
      claudePrompt("u4", "four", LATE),
      claudeReply("r4", "a4", LATE),
    ].join("\n")}\n`,
  );
  putAgents([
    pathAgent("root", rootPath, { seq: 2 }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  const before2 = calls().length;
  const grownJson = await readCached();
  const call2 = callAt(before2);
  expect(call2.kind).toBe("turns-since");
  const input2 = call2.input as { have: TurnsHave | null }[];
  expect(input2).toHaveLength(2);
  expect(input2[0]?.have?.count).toBe(3);
  expect(input2[1]?.have).toBeNull();
  const [deltaRoot2, deltaLate2] = call2.answer as [TurnsDelta, TurnsDelta];
  expect(deltaRoot2.from).toBe(2);
  expect(deltaRoot2.turns.map((t) => t.prompt.text)).toEqual(["three", "four"]);
  expect(deltaRoot2.merges).toBeUndefined();
  expect(deltaRoot2.late).toBeUndefined();
  expect(deltaRoot2.dropped).toBeUndefined();
  expect(deltaLate2.from).toBe(0);
  expect(deltaLate2.late).toBe(true);
  expect(grownJson).toEqual(await readWholeFresh());

  // 3. A merge arrives on root -> only tail + merges cross.
  const mergeId = "bm-11111111-2222-3333-4444-555555555555";
  appendFileSync(
    rootPath,
    `${[
      claudePrompt(
        "m1",
        mergeMarkerText({
          id: mergeId,
          way: "turns",
          source: {
            agent: "child",
            name: "child name",
            harness: "claude",
            model: null,
          },
          upto: 999,
        }),
        LATE,
      ),
      claudePrompt("m1-c", "child two", LATE),
      claudePrompt("m1-end", mergeEndText(mergeId, "child name"), LATE),
    ].join("\n")}\n`,
  );
  putAgents([
    pathAgent("root", rootPath, { seq: 3 }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  const before3 = calls().length;
  const mergedJson = await readCached();
  const [deltaMerge] = callAt(before3).answer as [TurnsDelta];
  expect(deltaMerge.from).toBe(3);
  expect(deltaMerge.merges).toHaveLength(1);
  expect(deltaMerge.late).toBeUndefined();
  expect(deltaMerge.dropped).toBeUndefined();
  expect(mergedJson).toEqual(await readWholeFresh());

  // 4. Pending rewind drops earlier turns (server holds 4 turns, machine now has 1) -> whole line.
  putAgents([
    pathAgent("root", rootPath, { seq: 4, rewind: "u2" }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  const before4 = calls().length;
  const rewoundJson = await readCached();
  const [deltaRewind] = callAt(before4).answer as [TurnsDelta];
  expect(deltaRewind.from).toBe(0);
  expect(deltaRewind.turns).toHaveLength(1);
  expect(deltaRewind.dropped).toHaveLength(1);
  expect(rewoundJson).toEqual(await readWholeFresh());

  // 5. Conversation changes to a copy (fork/edit):
  //    a) First move root back to 4 turns (clears rewind), then switch to a copy
  //       whose earlier turn was edited -> digest differs -> whole line.
  //    b) Then switch to a copy that shares the exact earlier bytes and only
  //       appends a different tail -> digest matches -> tail only.
  putAgents([
    pathAgent("root", rootPath, { seq: 5, rewind: null }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  await readCached();

  const originalContent = readFileSync(rootPath, "utf8");
  writeFileSync(editedCopyPath, originalContent.replace('"two"', '"TWO"'));
  putAgents([
    pathAgent("root", editedCopyPath, { seq: 6 }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  const beforeEdit = calls().length;
  const editedJson = await readCached();
  const [deltaEdit] = callAt(beforeEdit).answer as [TurnsDelta];
  expect(deltaEdit.from).toBe(0);
  expect(editedJson).toEqual(await readWholeFresh());

  writeFileSync(
    forkedCopyPath,
    `${readFileSync(editedCopyPath, "utf8")}${claudePrompt("u5", "five", LATE)}\n`,
  );
  putAgents([
    pathAgent("root", forkedCopyPath, { seq: 7 }),
    pathAgent("child", childPath, {
      branch: { parent: "root", turns: 1 },
      seq: 1,
    }),
    pathAgent("lateChild", lateChildPath, {
      branch: { parent: "root", turns: 3 },
      seq: 1,
    }),
  ]);
  const beforeFork = calls().length;
  const forkedJson = await readCached();
  const [deltaFork] = callAt(beforeFork).answer as [TurnsDelta];
  expect(deltaFork.from).toBe(3);
  expect(deltaFork.turns.map((t) => t.prompt.text)).toEqual(["four", "five"]);
  expect(forkedJson).toEqual(await readWholeFresh());
});

test("remote readFamily falls back to turns, then remote reader, with identical family JSON", async () => {
  const rootPath = join(remoteDir, "fb-root.jsonl");
  const childPath = join(remoteDir, "fb-child.jsonl");
  writeFileSync(
    rootPath,
    `${[
      claudePrompt("u1", "one"),
      claudeReply("r1", "a1"),
      claudePrompt("u2", "two"),
    ].join("\n")}\n`,
  );
  writeFileSync(
    childPath,
    `${[
      claudePrompt("u1", "one"),
      claudeReply("r1", "a1"),
      claudePrompt("c2", "branch two", LATE),
    ].join("\n")}\n`,
  );

  const runFor = async (
    name: string,
    mode: "current" | "turns-only" | "no-queries",
  ) => {
    const { target, calls } = fakeRemoteMachine(name, mode);
    const store = new Store([target]);
    store.applySnapshot(target.id, {
      workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
      agents: [
        pathAgent("root", rootPath),
        pathAgent("child", childPath, { branch: { parent: "root", turns: 1 } }),
      ],
    });
    const readerReads: string[] = [];
    const reader = {
      newestPage: (a: Agent) => {
        readerReads.push(a.conversation?.value ?? "");
        return chainPage(a, null, null);
      },
      olderPage: (a: Agent, _ssh: unknown, before: number) =>
        chainPage(a, null, before),
    };
    const turns: FamilyTurns = new Map();
    const fam = await readFamily(
      { store, closed: new ClosedList([]), reader, turns },
      target,
      "root",
    );
    if (!fam) throw new Error("expected family");
    // Normalize machine label and addresses so we compare the family structure directly.
    const json = familyJson(fam, "root");
    return {
      branches: json.branches.map((b) => ({
        ...b,
        agent: b.agent
          ? { ...b.agent, address: b.agent.address.replace(name, "m") }
          : null,
      })),
      calls: calls(),
      readerReads,
      have: [...turns.values()].map((t) => t.have),
    };
  };

  const current = await runFor("fb-current", "current");
  const turnsOnly = await runFor("fb-turns-only", "turns-only");
  const noQueries = await runFor("fb-no-queries", "no-queries");

  expect(current.calls.map((c) => c.kind)).toEqual(["turns-since"]);
  expect(current.readerReads).toEqual([]);
  expect(current.have.every((h) => h !== null)).toBe(true);

  expect(turnsOnly.calls.map((c) => c.kind)).toEqual(["turns"]);
  expect(turnsOnly.readerReads).toEqual([]);
  expect(turnsOnly.have).toEqual(current.have);
  expect(turnsOnly.branches).toEqual(current.branches);

  expect(noQueries.calls).toEqual([]);
  expect(noQueries.readerReads.sort()).toEqual([childPath, rootPath].sort());
  expect(noQueries.have).toEqual(current.have);
  expect(noQueries.branches).toEqual(current.branches);
});
