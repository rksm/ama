// The import reads its Herdr sessions through a stand-in bridge behind a fake
// SSH prefix (fixtures/bridge.ts), and writes into folders of its own.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LayoutSnapshot, Target } from "../herdr/client.ts";
import { FAKE_HARNESS } from "../runner/fake.ts";
import { fakeTools } from "../runner/fixtures/tools.ts";
import { agentDir, type Env, sessionPaths } from "../runner/paths.ts";
import { readRecord, readWorkspaces, writeRecord } from "../runner/record.ts";
import { startRunner } from "../runner/runner.ts";
import { loadSaved } from "../server/saved.ts";
import {
  agentId,
  type Imported,
  importAgents,
  importable,
  moveSaved,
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
let stateDir: string;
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
    HERDR_DASHBOARD_CONFIG: join(root, "none.yaml"),
  };
  stateDir = join(root, "dashboard");
  await mkdir(stateDir);
  await cp(fixture("summaries.json"), join(stateDir, "summaries.json"));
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
    stateDir,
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

test("writes closed records and workspaces, and moves the saved state", async () => {
  const before = await readFile(join(stateDir, "summaries.json"), "utf8");
  const dry = await run(true);
  // A dry run writes nothing.
  expect(await readdir(root)).toEqual(["dashboard"]);
  expect(await readFile(join(stateDir, "summaries.json"), "utf8")).toBe(before);

  const real = await run(false);
  expect(real.changes).toBe(dry.changes);
  expect(real.lines.filter((l) => l.startsWith("writes")).length).toBe(3 + 5);
  expect(real.lines).toContainEqual(
    expect.stringContaining(
      "cannot read Herdr on tuxedo, so its saved state stays",
    ),
  );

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

  // The dashboard reads the moved state as it reads its own.
  const saved = await loadSaved(join(stateDir, "summaries.json"));
  const a = `local ${agentId("sess-a")}`;
  expect(saved.summaries[a]).toMatchObject({
    conversation: "sess-a",
    stateChangeSeq: 0,
  });
  expect(saved.summaries[a]?.summary.work).toBe("works on a");
  expect(saved.silences[a]).toEqual({ at: 1000, stateChangeSeq: 0 });
  expect(saved.labels[`local ${agentId("sess-b")}`]).toEqual(["review"]);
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
  // What Herdr no longer lists stays where it was.
  expect(Object.keys(saved.summaries).sort()).toEqual(
    [
      a,
      `agent-1 ${agentId("sess-r")}`,
      "gone session sess-q",
      "local session sess-z",
    ].sort(),
  );
  expect(saved.labels["local session sess-z"]).toEqual(["old"]);
  expect(saved.lines["local workspace w9"]?.line).toBe("gone");

  // The state from before stays in a copy.
  const backup = `${stateDir}.before-import-5000`;
  expect(await readFile(join(backup, "summaries.json"), "utf8")).toBe(before);

  // A second run finds everything in place.
  const after = await readFile(join(stateDir, "summaries.json"), "utf8");
  const again = await run(false);
  expect(again.changes).toBe(0);
  expect(await readFile(join(stateDir, "summaries.json"), "utf8")).toBe(after);
  expect((await readRecord(agentDir(paths, agentId("thread-c"))))?.rev).toBe(1);
  expect((await readdir(root)).sort()).toEqual([
    "ama",
    "dashboard",
    "dashboard.before-import-5000",
  ]);
});

test("a move leaves what an earlier run moved as the dashboard changed it", () => {
  const summary = { summary: {}, conversation: "sess-a", stateChangeSeq: 3 };
  const saved = {
    summaries: {
      [`local ${agentId("sess-a")}`]: summary,
      "local session sess-b": { summary: {}, stateChangeSeq: 7 },
    },
  };
  expect(moveSaved(saved, "local", "local", snap)).toHaveLength(1);
  expect(saved.summaries[`local ${agentId("sess-a")}`]).toEqual({
    summary: {},
    conversation: "sess-a",
    stateChangeSeq: 3,
  });
  expect(saved.summaries[`local ${agentId("sess-b")}`]).toEqual({
    summary: {},
    conversation: "sess-b",
    stateChangeSeq: 0,
  });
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
