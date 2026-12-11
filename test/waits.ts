// The check of agent waits (BRIEF.org, "Agent waits"): an agent on the
// fake harness, as a real unit, sets waits with `ama wait`, and `ama
// routine tick --waits-only` runs them: a check that says "not yet", one
// that passes and prompts the open agent, and a deadline that resumes the
// closed agent and prompts it. Run it with `just routines`.
//
// The session is ama-test-<pid>-<n>, with folders of its own, and the check
// kills exactly the units that it started, also when it fails.

import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import {
  type AgentRecord,
  readRecord,
  writeWhole,
} from "../src/runner/record.ts";
import { killUnit } from "../src/runner/units.ts";
import { readWaits, waitsDir } from "../src/runner/waits.ts";

const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
const root = await mkdtemp(join(tmpdir(), "ama-waits-"));
const session = `ama-test-${process.pid}-2`;
const config = join(root, "config.yaml");
await writeFile(
  config,
  `profiles:\n  fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`,
);
// The caller's own agent variables would make a parent or pick a session.
const env: Record<string, string> = {
  ...(Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(AMA_|HERDR_)/.test(key)),
  ) as Record<string, string>),
  HOME: root,
  AMA_STATE_DIR: join(root, "state"),
  AMA_RUNTIME_DIR: join(root, "run"),
  AMA_CONFIG: config,
  AMA_ROUTINES_DIR: join(root, "routines"),
  AMA_SESSION: session,
};
const paths = sessionPaths(session, env);
const ID = "waiter";

afterAll(async () => {
  let ids: string[] = [];
  try {
    ids = await readdir(paths.agents);
  } catch {}
  for (const id of ids) await killUnit(session, id, env);
  await rm(root, { recursive: true });
});

async function ama(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...env, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

async function ok(args: string[], extra: Record<string, string> = {}) {
  const r = await ama(args, extra);
  if (r.code !== 0)
    throw new Error(`ama ${args.join(" ")} failed (${r.code}): ${r.stderr}`);
  return r.stdout;
}

/** Waits until the agent is idle with an empty queue, and returns its record. */
async function idle(): Promise<AgentRecord> {
  await ok(["agent", "wait", ID, "--timeout", "30"]);
  const r = await readRecord(agentDir(paths, ID));
  if (!r) throw new Error(`no agent ${ID}`);
  return r;
}

/** Makes the wait's check due at the next tick, as two minutes later would. */
async function due(): Promise<void> {
  for (const wait of await readWaits(session, env))
    await writeWhole(join(waitsDir(session, env), `${wait.id}.json`), {
      ...wait,
      nextCheck: 0,
    });
}

test("a wait's check fires into the open agent, and its deadline resumes the closed one", async () => {
  const folder = join(root, "work");
  await mkdir(folder);
  await ok([
    "workspace",
    "create",
    "--id",
    "w1",
    "--name",
    "waits",
    "--folder",
    folder,
  ]);
  await ok([
    "agent",
    "start",
    "--profile",
    "fake",
    "--folder",
    folder,
    "--id",
    ID,
    "--workspace",
    "w1",
  ]);
  expect((await idle()).turns).toBe(0);
  const own = { AMA_AGENT: ID };
  await ok(
    ["wait", "--by", "1h", "--check", "test -e flag", "The flag is there."],
    own,
  );
  // The check says not yet: nothing fires.
  await ok(["routine", "tick", "--waits-only", "--once"]);
  expect(await readWaits(session, env)).toHaveLength(1);
  // The watch shows the wait with the agent's record.
  const listed = JSON.parse(await ok(["agent", "list"]));
  expect(listed.agents[0].waits[0]).toMatchObject({
    agent: ID,
    prompt: "The flag is there.",
  });
  expect(listed.agents[0].waits[0]).not.toHaveProperty("path");

  // The check passes in the agent's folder: the open agent gets the prompt.
  await writeFile(join(folder, "flag"), "");
  await due();
  await ok(["routine", "tick", "--waits-only", "--once"]);
  expect(await readWaits(session, env)).toEqual([]);
  expect((await idle()).turns).toBe(1);

  // A reminder's deadline comes while the agent is closed: it resumes first.
  await ok(["wait", "--by", "1s", "Look again."], own);
  await ok(["agent", "close", ID]);
  for (let i = 0; i < 100 && !(await idle()).closed; i++) await Bun.sleep(100);
  // A plain close keeps the wait, and `ama agent closed` shows it.
  const closed = JSON.parse(
    (await ok(["agent", "closed"])).split("\n")[0] ?? "",
  );
  expect(closed.waits[0].prompt).toBe("Look again.");
  await Bun.sleep(1000);
  await ok(["routine", "tick", "--waits-only", "--once"]);
  const resumed = await idle();
  expect(resumed.closed).toBeNull();
  expect(resumed.turns).toBe(2);
  expect(await readWaits(session, env)).toEqual([]);
}, 120_000);
