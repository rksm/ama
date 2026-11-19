// The import reads its Herdr sessions through a stand-in bridge behind a fake
// SSH prefix (fixtures/bridge.ts), and writes into folders of its own.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../runner/fake.ts";
import { fakeTools } from "../runner/fixtures/tools.ts";
import { agentDir, type Env, sessionPaths } from "../runner/paths.ts";
import { readRecord, readWorkspaces, writeRecord } from "../runner/record.ts";
import { startRunner } from "../runner/runner.ts";
import { loadClosed } from "../server/closed.ts";
import type { Target } from "../server/machine.ts";
import { loadSaved } from "../server/saved.ts";
import type { LayoutSnapshot } from "./herdr.ts";
import {
  agentId,
  copySaved,
  type Imported,
  importAgents,
  importable,
  recordOf,
  workspaceId,
} from "./import.ts";

const fixture = (name: string) =>
  new URL(`fixtures/${name}`, import.meta.url).pathname;
const bridge = (snapshot: string) => [
  "bun",
  fixture("bridge.ts"),
  fixture(snapshot),
];
const snap: LayoutSnapshot = await Bun.file(fixture("snapshot.json")).json();

let root: string;
let env: Env;
// The old dashboard's state folder, and this project's dashboard's.
let old: string;
let into: string;
const session = `ama-test-${process.pid}`;
const here: Target = {
  id: "local",
  label: "storm",
  session: "storm",
  ssh: bridge("snapshot.json"),
};
const machines = [
  {
    target: {
      id: "rid",
      label: "agent-1",
      session: "agent-1",
      ssh: bridge("remote-snapshot.json"),
    },
    id: "agent-1",
  },
  // A machine that SSH cannot reach.
  {
    target: { id: "off", label: "tuxedo", session: "tuxedo", ssh: ["false"] },
    id: "tuxedo",
  },
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-import-"));
  env = {
    AMA_STATE_DIR: join(root, "ama"),
    AMA_RUNTIME_DIR: join(root, "run"),
    // No config.yaml: the default profiles.
    AMA_CONFIG: join(root, "none.yaml"),
  };
  old = join(root, "old");
  into = join(root, "ama", "dashboard");
  await mkdir(old);
  await cp(fixture("summaries.json"), join(old, "summaries.json"));
  await writeFile(
    join(old, "closed.json"),
    JSON.stringify([
      closedEntry("c-local", "local"),
      closedEntry("c-r", "rid"),
    ]),
  );
});

/** A closed agent of the old dashboard on the Herdr target `target`. */
const closedEntry = (id: string, target: string) => ({
  id,
  closedAt: Date.now(),
  closedBy: "herdr",
  target,
  machine: target,
  herdr: { pane_id: "w1:p1", cwd: "/work/a" },
  workspaceLabel: "main",
  tabLabel: id,
  labels: [],
  summary: null,
  manualStatus: null,
  lastActivity: null,
  outdated: false,
});
afterEach(async () => {
  await rm(root, { recursive: true });
});

async function run(
  dryRun: boolean,
): Promise<{ changes: number; lines: string[] }> {
  const lines: string[] = [];
  const changes = await importAgents(here, machines, {
    session,
    env,
    dashboards: { old, into },
    dryRun,
    now: 5000,
    readModel: async (agent) =>
      agent.agent_session?.agent === "codex"
        ? { model: "gpt-6", effort: "low" }
        : { model: null, effort: null },
    print: (line) => lines.push(line),
  });
  return { changes, lines };
}

test("imports the agents with a conversation, and skips the others with why", () => {
  const { agents, skipped } = importable(snap);
  expect(agents.map((a) => [a.name, a.harness, a.parent])).toEqual([
    ["lead", "claude", null],
    // The one other agent of its workspace.
    ["[sub cl] review", "claude", agentId("sess-a")],
    ["two", "codex", null],
    ["three", "claude", null],
    // Two other agents: the parent cannot be told.
    ["[sub] x", "claude", null],
  ]);
  expect(skipped.map((s) => [s.agent.pane_id, s.reason])).toEqual([
    ["w1:p4", '"lead" holds the same conversation'],
    ["w2:p4", "no runner runs grok"],
    ["w2:p5", "it has no conversation"],
  ]);
});

test("writes closed records and workspaces, and copies the old dashboard's state", async () => {
  const oldFiles = async () =>
    Promise.all(
      ["summaries.json", "closed.json"].map((f) =>
        readFile(join(old, f), "utf8"),
      ),
    );
  const before = await oldFiles();
  const dry = await run(true);
  // A dry run writes nothing.
  expect(await readdir(root)).toEqual(["old"]);
  expect(dry.lines).toContainEqual(
    expect.stringContaining('would copy the closed agent "c-r" of rid,'),
  );

  // This project's dashboard holds state of its own.
  const a = `local ${agentId("sess-a")}`;
  const b = `local ${agentId("sess-b")}`;
  await mkdir(into, { recursive: true });
  const own = {
    summaries: {},
    lines: {},
    manualStatuses: {},
    silences: {},
    labels: { [b]: ["mine"], "local ownagent": ["own"] },
    removedLabels: {},
  };
  await writeFile(join(into, "summaries.json"), JSON.stringify(own));
  await writeFile(
    join(into, "closed.json"),
    JSON.stringify([closedEntry("c-own", "local")]),
  );
  const real = await run(false);
  // The label that the dashboard holds is not copied.
  expect(real.changes).toBe(dry.changes - 1);
  expect(real.lines.filter((l) => l.startsWith("writes")).length).toBe(3 + 5);
  expect(real.lines).toContainEqual(
    expect.stringContaining(
      "cannot read Herdr on tuxedo, so its saved state stays behind",
    ),
  );
  // The old dashboard's folder stays as it was.
  expect(await oldFiles()).toEqual(before);
  expect((await readdir(old)).sort()).toEqual([
    "closed.json",
    "summaries.json",
  ]);

  const paths = sessionPaths(session, env);
  const workspaces = await readWorkspaces(paths.workspaces);
  expect(workspaces.sort((a, b) => a.order - b.order)).toEqual([
    { id: workspaceId("w1"), name: "main", folder: "/work/a", order: 1 },
    { id: workspaceId("w2"), name: "infra", folder: "/work/c", order: 2 },
    { id: workspaceId("w3"), name: "empty", folder: "/work/e", order: 3 },
  ]);
  const codex = await readRecord(agentDir(paths, agentId("thread-c")));
  expect(codex).toMatchObject({
    rev: 1,
    session,
    harness: "codex",
    profile: { name: "codex", command: "codex", args: [] },
    cwd: "/work/c",
    name: "two",
    workspace: { id: workspaceId("w2"), name: "infra", folder: "/work/c" },
    parent: null,
    model: "gpt-6",
    effort: "low",
    permissionMode: "full-access",
    conversation: {
      source: "herdr:codex",
      agent: "codex",
      kind: "id",
      value: "thread-c",
      configDir: "",
    },
    activity: "closed",
    run: null,
    closed: {
      at: 5000,
      by: "import",
      reason: "imported from Herdr",
      turn: false,
      call: null,
    },
  });

  // The dashboard reads the copied state as it reads its own.
  const saved = await loadSaved(join(into, "summaries.json"));
  expect(saved.summaries[a]).toMatchObject({
    conversation: "sess-a",
    stateChangeSeq: 0,
  });
  expect(saved.summaries[a]?.summary.work).toBe("works on a");
  expect(saved.silences[a]).toEqual({ at: 1000, stateChangeSeq: 0 });
  expect(saved.labels["local ownagent"]).toEqual(["own"]);
  expect(saved.labels[b]).toEqual(["mine"]);
  expect(saved.manualStatuses[`local ${agentId("thread-c")}`]).toBe("done");
  expect(saved.removedLabels[`local ${agentId("sess-d")}`]).toEqual(["noise"]);
  expect(saved.labels[`local workspace ${workspaceId("w2")}`]).toEqual([
    "infra",
  ]);
  expect(saved.lines[`local workspace ${workspaceId("w1")}`]?.line).toBe(
    "main does things",
  );
  // Another machine's under its label.
  expect(saved.summaries[`agent-1 ${agentId("sess-r")}`]?.summary.work).toBe(
    "works far away",
  );
  expect(saved.lines[`agent-1 workspace ${workspaceId("w1")}`]?.line).toBe(
    "far line",
  );
  // What Herdr no longer lists stays behind.
  expect(Object.keys(saved.summaries).sort()).toEqual(
    [a, `agent-1 ${agentId("sess-r")}`].sort(),
  );
  // The closed list keeps its own entry, and gets the old dashboard's under
  // the new machine IDs.
  const closed = await loadClosed(join(into, "closed.json"));
  expect(closed.map((e) => [e.id, e.target])).toEqual([
    ["c-own", "local"],
    ["c-local", "local"],
    ["c-r", "agent-1"],
  ]);

  // A second run finds everything in place.
  const after = await readFile(join(into, "summaries.json"), "utf8");
  const afterClosed = await readFile(join(into, "closed.json"), "utf8");
  const again = await run(false);
  expect(again.changes).toBe(0);
  expect(await readFile(join(into, "summaries.json"), "utf8")).toBe(after);
  expect(await readFile(join(into, "closed.json"), "utf8")).toBe(afterClosed);
  expect((await readRecord(agentDir(paths, agentId("thread-c"))))?.rev).toBe(1);
});

test("a copy leaves what this project's dashboard holds", () => {
  const old = {
    summaries: {
      "local session sess-a": { summary: {}, stateChangeSeq: 5 },
      "local session sess-b": { summary: {}, stateChangeSeq: 7 },
    },
  };
  const summary = { summary: {}, conversation: "sess-a", stateChangeSeq: 3 };
  const into = { summaries: { [`local ${agentId("sess-a")}`]: summary } };
  expect(copySaved(old, into, "local", "local", snap)).toHaveLength(1);
  expect(into.summaries[`local ${agentId("sess-a")}`]).toBe(summary);
  expect(into.summaries[`local ${agentId("sess-b")}`]).toEqual({
    summary: {},
    conversation: "sess-b",
    stateChangeSeq: 0,
  });
  // The old state stays as it was.
  expect(old.summaries["local session sess-b"].stateChangeSeq).toBe(7);
});

test("an imported record resumes as a runner's agent on its conversation", async () => {
  // The fake harness in place of a real one, which no test runs.
  const env = {
    PATH: await fakeTools(root, {}),
    AMA_STATE_DIR: join(root, "ama"),
    AMA_RUNTIME_DIR: join(root, "run"),
    HOME: root,
  };
  const item: Imported = {
    ...(importable(snap).agents[0] as Imported),
    harness: "fake",
    cwd: root,
  };
  const profile = {
    name: "fake",
    harness: "fake" as const,
    command: process.execPath,
    args: [FAKE_HARNESS],
    env: {},
    permissionMode: null,
  };
  const workspace = {
    id: item.workspace,
    name: "main",
    folder: root,
    order: 1,
  };
  const dir = agentDir(sessionPaths(session, env), item.id);
  await mkdir(dir, { recursive: true });
  await writeRecord(
    dir,
    recordOf(
      item,
      workspace,
      session,
      profile,
      { model: null, effort: null },
      5000,
    ),
  );

  const runner = await startRunner(item.id, session, env);
  try {
    for (let i = 0; i < 100; i++) {
      const record = await readRecord(dir);
      if (record?.activity === "idle") {
        expect(record.closed).toBeNull();
        expect(record.conversation?.value).toBe("sess-a");
        expect(record.run?.pid).toBe(process.pid);
        return;
      }
      await Bun.sleep(50);
    }
    throw new Error("the resumed agent never got idle");
  } finally {
    runner.terminate();
    await runner.done;
  }
});
