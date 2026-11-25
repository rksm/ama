// The smoke check of the machine layer: fake agents as real units
// (src/runner/units.ts), driven and watched as a dashboard will, through
// `ama` behind an SSH prefix. Run it with `just smoke-machine`.
//
// The prefix stands in for ["ssh", …, "host"], as in the transcript tests: a
// machine whose home and folders are this check's own. Each command names
// the session, as a command over SSH must. The session is
// ama-test-<pid>-<n>, so its units' names are unique to this run, and the
// check kills exactly the units that it started, also when it fails.

import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { claudeFake, claudeTranscript } from "../src/runner/fixtures/switch.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { type AgentRecord, readRecord } from "../src/runner/record.ts";
import { killUnit } from "../src/runner/units.ts";
import { WATCH_MS } from "./fake-session.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
/** How often the watch checks that the runners live, here (src/runner/watch.ts). */
const LIVES_MS = 2_000;

const root = await mkdtemp(join(tmpdir(), "ama-smoke-"));
const folder = join(root, "folder");
await mkdir(folder);
const session = `ama-test-${process.pid}-1`;
const machine = [
  "env",
  `HOME=${root}`,
  `AMA_STATE_DIR=${join(root, "state")}`,
  `AMA_RUNTIME_DIR=${join(root, "run")}`,
  `AMA_LIVES_MS=${LIVES_MS}`,
  `AMA_WATCH_MS=${WATCH_MS}`,
];
// The caller's own agent variables would make a parent or pick a session.
const callerEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(AMA_|HERDR_)/.test(key)),
) as Record<string, string>;
/** The agents that this check started, whose units it kills. */
const started: string[] = [];
let watcher: ReturnType<typeof startWatch> | null = null;

afterAll(async () => {
  watcher?.child.kill();
  for (const id of started) await killUnit(session, id, callerEnv);
  await rm(root, { recursive: true });
});

async function ama(args: string[], stdin = "") {
  const child = Bun.spawn(
    [...machine, process.execPath, MAIN, ...args, "--session", session],
    {
      env: callerEnv,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`ama ${args.join(" ")} failed (${code}): ${stderr}`);
  }
  return stdout;
}

const json = async (args: string[], stdin = "") =>
  JSON.parse(await ama(args, stdin));

const fake = JSON.stringify({
  harness: "fake",
  name: "fake",
  command: process.execPath,
  args: [FAKE_HARNESS],
  env: { KEY: "secret" },
});

async function start(id: string): Promise<AgentRecord> {
  started.push(id);
  return json(
    [
      "agent",
      "start",
      "--id",
      id,
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
    ],
    fake,
  );
}

// biome-ignore lint/suspicious/noExplicitAny: a line of any type
type WatchLine = any;

/** Runs `ama agent watch` behind the prefix, and keeps all its lines. */
function startWatch() {
  const child = Bun.spawn(
    [
      ...machine,
      process.execPath,
      MAIN,
      "agent",
      "watch",
      "--session",
      session,
    ],
    { env: callerEnv, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const lines: WatchLine[] = [];
  void (async () => {
    let text = "";
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      text += chunk;
      for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
        lines.push(JSON.parse(text.slice(0, end)));
        text = text.slice(end + 1);
      }
    }
  })();
  /** The first line from `from` on that fits, and its index. */
  async function until(
    fits: (line: WatchLine) => boolean,
    from = 0,
    ms = 10_000,
  ): Promise<{ line: WatchLine; at: number }> {
    const deadline = Date.now() + ms;
    for (;;) {
      const at = lines.findIndex((line, i) => i >= from && fits(line));
      if (at >= 0) return { line: lines[at], at };
      if (Date.now() > deadline) {
        throw new Error(
          `no fitting watch line in:\n${lines
            .slice(from)
            .map((l) => JSON.stringify(l))
            .join("\n")}`,
        );
      }
      await Bun.sleep(50);
    }
  }
  return { child, lines, until };
}

/** A watch line of the agent that fits. */
const agentLine =
  (id: string, fits: (agent: AgentRecord) => boolean) => (line: WatchLine) =>
    line.type === "agent" && line.agent.id === id && fits(line.agent);

test("fake agents run as units, and the watch follows them", async () => {
  await ama([
    "workspace",
    "create",
    "--id",
    "w1",
    "--name",
    "smoke",
    "--folder",
    folder,
  ]);
  watcher = startWatch();
  const { until, lines } = watcher;
  const { line: snapshot } = await until((line) => line.type === "snapshot");
  expect(snapshot).toMatchObject({
    session,
    agents: [],
    workspaces: [{ id: "w1", name: "smoke" }],
  });

  // Start, prompt, answer.
  const a1 = await start("a1");
  await start("a2");
  expect(a1).toMatchObject({ activity: "idle", closed: null });
  await until(agentLine("a1", (a) => a.activity === "idle"));
  await until(agentLine("a2", (a) => a.activity === "idle"));
  expect(JSON.stringify(lines)).not.toContain("secret");

  await ama(["agent", "prompt", "a1", "ask choice"]);
  await until(agentLine("a1", (a) => a.requests.length === 1));
  await ama(["agent", "answer", "a1", "1"]);
  await until(agentLine("a1", (a) => a.requests.length === 0 && a.turns === 1));

  await ama(["agent", "prompt", "a2", "work 1500"]);
  await until(agentLine("a2", (a) => a.activity === "working"));
  await until(agentLine("a2", (a) => a.activity === "idle" && a.turns === 1));
  await ama(["agent", "close", "a2"]);
  await until(agentLine("a2", (a) => a.closed?.by === "request"));
  const closed = (await ama(["agent", "closed"])).trim().split("\n");
  expect(closed.map((line) => JSON.parse(line).id)).toEqual(["a2"]);

  // A runner that dies writes nothing, and its agent shows as closed.
  // The holder alone, as a crash of it would.
  const paths = sessionPaths(session, {
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
  });
  const holder = (await readRecord(agentDir(paths, "a1")))?.run?.holder;
  process.kill(holder?.pid as number, "SIGKILL");
  const died = await until(
    agentLine("a1", (a) => a.closed?.reason === "the runner died"),
    0,
    LIVES_MS + 10_000,
  );
  const diedAt = Date.now();
  expect(await readRecord(agentDir(paths, "a1"))).toMatchObject({
    closed: null,
  });

  // A resume and a restart during the watch, and the agent stays open.
  const resumed = await json(["agent", "resume", "a1"]);
  expect(resumed).toMatchObject({ activity: "idle", closed: null });
  expect(resumed.run.pid).not.toBe(a1.run?.pid);
  const open = await until(
    agentLine("a1", (a) => a.run?.pid === resumed.run.pid && !a.closed),
    died.at,
  );
  const restarted = await json(["agent", "restart", "a1"]);
  expect(restarted.run.pid).not.toBe(resumed.run.pid);
  const after = await until(
    agentLine("a1", (a) => a.run?.pid === restarted.run.pid && !a.closed),
    open.at,
  );
  // Past the watch's next check whether the runners live.
  await Bun.sleep(Math.max(0, diedAt + LIVES_MS + 1_000 - Date.now()));
  const later = lines.slice(after.at + 1).filter(agentLine("a1", () => true));
  expect(later.filter((line) => line.agent.closed)).toEqual([]);
  await ama(["agent", "prompt", "a1", "hello"]);
  await until(
    agentLine("a1", (a) => a.turns === 2),
    after.at,
  );

  // A harness switch between two fake profiles, which the watch follows.
  const conversation = crypto.randomUUID();
  await claudeTranscript(root, "fake-a", conversation);
  const profile = (name: string) =>
    JSON.stringify({ harness: "fake", ...claudeFake(root, name) });
  started.push("a3");
  await json(
    [
      "agent",
      "start",
      "--id",
      "a3",
      "--profile",
      "-",
      "--folder",
      folder,
      "--workspace",
      "w1",
      "--continue",
      conversation,
    ],
    profile("fake-a"),
  );
  expect(
    await json(["agent", "harness", "a3", "--profile", "-"], profile("fake-b")),
  ).toEqual({ ok: true });
  await until(
    agentLine(
      "a3",
      (a) =>
        a.activity === "idle" &&
        a.profile.name === "fake-b" &&
        a.conversation?.earlier?.[0]?.conversation.value === conversation,
    ),
    after.at,
  );
  await ama(["agent", "close", "a3"]);

  // Close, forget, and the watch ends with its input.
  await ama(["agent", "close", "a1"]);
  await until(
    agentLine("a1", (a) => a.closed?.by === "request"),
    after.at,
  );
  await ama(["agent", "forget", "a2"]);
  await until((line) => line.type === "agent-gone" && line.id === "a2");
  watcher.child.stdin.end();
  expect(await watcher.child.exited).toBe(0);
}, 120_000);
