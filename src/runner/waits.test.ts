import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentFolder, type Env } from "./paths.ts";
import { type AgentRecord, PROTO, writeWhole } from "./record.ts";
import {
  readWaits,
  runWaitCheck,
  type StoredWait,
  tickWaits,
  tickWaitsToMinute,
  WAIT_SEAMS,
  type WaitSeams,
  waitCommand,
  waitsDir,
} from "./waits.ts";
import { closedAgents } from "./watch.ts";

const SESSION = `ama-test-${process.pid}-1`;
let dir: string;
let env: Env;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-waits-"));
  env = {
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_SESSION: SESSION,
    AMA_AGENT: "a1",
    PATH: process.env.PATH,
  };
});
afterEach(async () => {
  await rm(dir, { recursive: true });
});

function record(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    proto: PROTO,
    rev: 1,
    id: "a1",
    session: SESSION,
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: dir,
    name: "a test",
    workspace: { id: "w1", name: "tests", folder: dir },
    parent: null,
    createdAt: 1795000000000,
    model: null,
    effort: null,
    permissionMode: "default",
    conversation: null,
    activity: "idle",
    requests: [],
    turns: 1,
    readTurns: 1,
    seq: 2,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
    ...over,
  };
}

async function writeAgent(over: Partial<AgentRecord> = {}): Promise<void> {
  const folder = agentFolder(SESSION, over.id ?? "a1", env);
  await mkdir(folder, { recursive: true });
  await writeWhole(join(folder, "agent.json"), record(over));
}

async function addWait(over: Partial<StoredWait> = {}): Promise<StoredWait> {
  const now = Date.now();
  const wait: StoredWait = {
    id: "w1",
    agent: "a1",
    setAt: now - 60_000,
    by: now + 3_600_000,
    check: null,
    every: 120_000,
    prompt: "CI of PR 12 has a result. Read it.",
    nextCheck: now,
    fired: null,
    error: null,
    path: null,
    sent: null,
    ...over,
  };
  await mkdir(waitsDir(SESSION, env), { recursive: true });
  await writeWhole(join(waitsDir(SESSION, env), `${wait.id}.json`), wait);
  return wait;
}

/** Seams that record the prompts and resumes, with the agent's record as given. */
function fakeSeams(
  agent: AgentRecord | null,
  over: Partial<WaitSeams> = {},
): WaitSeams & {
  prompts: { id: string; at: number; text: string }[];
  resumes: string[];
} {
  const prompts: { id: string; at: number; text: string }[] = [];
  const resumes: string[] = [];
  return {
    prompts,
    resumes,
    record: async () => agent,
    resume: async (_s, id) => {
      resumes.push(id);
    },
    prompt: async (_s, _a, _e, request) => {
      prompts.push(request);
      return null;
    },
    check: async () => ({ code: 1, output: "", timedOut: false }),
    ...over,
  };
}

test("ama wait sets a wait on its own agent, and lists and cancels it", async () => {
  await writeAgent();
  expect(
    await waitCommand(
      ["--by", "2h", "--check", "true", "--every", "5m", "CI", "is", "done"],
      env,
    ),
  ).toBe(0);
  const [wait] = await readWaits(SESSION, env);
  expect(wait).toMatchObject({
    agent: "a1",
    check: "true",
    every: 300_000,
    prompt: "CI is done",
    fired: null,
    path: process.env.PATH ?? null,
  });
  expect((wait?.by ?? 0) - (wait?.setAt ?? 0)).toBe(7_200_000);
  expect(await waitCommand(["list"], env)).toBe(0);
  expect(await waitCommand(["cancel", wait?.id ?? ""], env)).toBe(0);
  expect(await readWaits(SESSION, env)).toEqual([]);
  expect(await waitCommand(["cancel", "nosuch"], env)).toBe(1);
});

test("ama wait refuses what the spec refuses", async () => {
  await writeAgent();
  // No --by, a time that passed today, --every of no time or without a check.
  expect(await waitCommand(["text"], env)).toBe(2);
  expect(await waitCommand(["--by", "00:00", "text"], env)).toBe(2);
  expect(
    await waitCommand(
      ["--by", "1h", "--check", "true", "--every", "0s", "t"],
      env,
    ),
  ).toBe(2);
  expect(await waitCommand(["--by", "1h", "--every", "5m", "t"], env)).toBe(2);
  expect(
    await waitCommand(
      ["--by", "1h", "--check", "true", "--every", "1.5s", "t"],
      env,
    ),
  ).toBe(2);
  // A flag of another subcommand, words after list, a session of its own.
  expect(await waitCommand(["list", "the", "PRs", "--by", "2h"], env)).toBe(2);
  expect(
    await waitCommand(["cancel", "--agent", "a1", "--by", "1h"], env),
  ).toBe(2);
  expect(await waitCommand(["--by", "1h", "--agent", "a2", "t"], env)).toBe(2);
  expect(
    await waitCommand(["--by", "1h", "--session", "other", "t"], env),
  ).toBe(2);
  // No agent, a routine's run, an agent under a guard.
  expect(
    await waitCommand(["--by", "1h", "t"], { ...env, AMA_AGENT: undefined }),
  ).toBe(1);
  await writeAgent({ routine: { name: "r", run: 1 } });
  expect(await waitCommand(["--by", "1h", "t"], env)).toBe(1);
  await writeAgent({
    guard: {
      sandbox: null,
      settings: null,
      maxTurns: null,
      maxBudgetUsd: null,
    },
  });
  expect(await waitCommand(["--by", "1h", "t"], env)).toBe(1);
  // A closed agent, as for a shell that outlived it.
  await writeAgent({
    activity: "closed",
    closed: { at: 1, by: "request", reason: "", turn: false, call: null },
  });
  expect(await waitCommand(["--by", "1h", "t"], env)).toBe(1);
  // A Codex agent in a mode with a sandbox; full-access has none.
  await writeAgent({ harness: "codex", permissionMode: "auto" });
  expect(await waitCommand(["--by", "1h", "t"], env)).toBe(1);
  expect(await readWaits(SESSION, env)).toEqual([]);
  await writeAgent({ harness: "codex", permissionMode: "full-access" });
  expect(await waitCommand(["--by", "1h", "t"], env)).toBe(0);
});

test("ama wait refuses when the machine's tick timer is missing or inactive", async () => {
  await writeAgent();
  expect(await waitCommand(["--by", "1h", "t"], env, async () => null)).toBe(1);
  expect(
    await waitCommand(["--by", "1h", "t"], env, async () => ({
      unit: "ama-routine-tick.service",
      active: false,
      lastAt: null,
      lastResult: null,
    })),
  ).toBe(1);
  expect(await readWaits(SESSION, env)).toEqual([]);
  expect(
    await waitCommand(["--by", "1h", "t"], env, async () => ({
      unit: "ama-routine-tick.service",
      active: true,
      lastAt: null,
      lastResult: null,
    })),
  ).toBe(0);
  expect(await readWaits(SESSION, env)).toHaveLength(1);
});

test("cancel --agent takes all of an agent's waits", async () => {
  await addWait({ id: "w1" });
  await addWait({ id: "w2" });
  await addWait({ id: "w3", agent: "a2" });
  expect(await waitCommand(["cancel", "--agent", "a1"], env)).toBe(0);
  expect((await readWaits(SESSION, env)).map((w) => w.id)).toEqual(["w3"]);
  // An agent whose waits went already, as at a close-and-cleanup.
  expect(await waitCommand(["cancel", "--agent", "a1"], env)).toBe(0);
});

test("cancel --agent --if-closed cancels none while a fired wait resumes the agent (S28)", async () => {
  const ifClosed = () =>
    waitCommand(["cancel", "--agent", "a1", "--if-closed"], env);
  await addWait({ id: "w1", fired: { at: 1, why: "its deadline came." } });
  await addWait({ id: "w2" });
  // No record to read: no closed agent.
  expect(await ifClosed()).toBe(1);
  await writeAgent({
    activity: "closed",
    closed: { at: 1, by: "request", reason: "", turn: false, call: null },
  });
  expect(await ifClosed()).toBe(1);
  expect(await readWaits(SESSION, env)).toHaveLength(2);
  await rm(join(waitsDir(SESSION, env), "w1.json"));
  expect(await ifClosed()).toBe(0);
  expect(await readWaits(SESSION, env)).toEqual([]);
});

test("a check that passes fires the wait and prompts the open agent", async () => {
  await addWait({ check: "gh pr checks 12" });
  const seams = fakeSeams(record(), {
    check: async () => ({ code: 0, output: "all green\n", timedOut: false }),
  });
  expect(await tickWaits(SESSION, env, seams)).toEqual([]);
  expect(seams.resumes).toEqual([]);
  expect(seams.prompts).toHaveLength(1);
  expect(seams.prompts[0]?.id).toStartWith("wait w1 ");
  expect(seams.prompts[0]?.text).toContain("its check passed (exit 0)");
  expect(seams.prompts[0]?.text).toContain("all green");
  expect(seams.prompts[0]?.text).toContain("CI of PR 12 has a result");
  expect(await readWaits(SESSION, env)).toEqual([]);
});

test("a check that says not yet waits for its next time, from when it was due", async () => {
  const due = Date.now() - 30_000;
  await addWait({ check: "false", every: 300_000, nextCheck: due });
  const seams = fakeSeams(record());
  await tickWaits(SESSION, env, seams);
  const [wait] = await readWaits(SESSION, env);
  expect(wait?.fired).toBeNull();
  expect(wait?.nextCheck).toBe(due + 300_000);
  // Not due, so no check runs.
  let ran = 0;
  await tickWaits(
    SESSION,
    env,
    fakeSeams(record(), {
      check: async () => {
        ran++;
        return { code: 0, output: "", timedOut: false };
      },
    }),
  );
  expect(ran).toBe(0);
  expect(seams.prompts).toEqual([]);
});

test("within its minute, the tick checks each second and fires a wait on its second", async () => {
  await writeAgent();
  expect(
    await waitCommand(
      ["--by", "1h", "--check", "x", "--every", "1s", "t"],
      env,
    ),
  ).toBe(0);
  // A reminder 2.5 s off, and a wait whose prompt failed: later passes
  // read no record for them until the reminder is due, and try no failed
  // prompt again.
  const start = Date.now();
  await addWait({ id: "w2", agent: "a2", by: start + 2500 });
  await addWait({
    id: "w3",
    agent: "a3",
    fired: { at: 1, why: "its deadline came." },
    error: "the prompt failed",
  });
  let checks = 0;
  const looked: string[] = [];
  const seams = fakeSeams(record(), {
    record: async (_s, agent) => {
      looked.push(agent);
      return record({ id: agent });
    },
    check: async () => ({
      code: ++checks < 3 ? 1 : 0,
      output: "",
      timedOut: false,
    }),
    prompt: async (_s, agent, _e, request) => {
      if (agent === "a3") return "refused";
      seams.prompts.push(request);
      return null;
    },
  });
  await tickWaitsToMinute(SESSION, env, start + 30_000, seams);
  // The check passes at the third pass. The reminder fires at the pass on
  // the first whole second after its deadline, and then only the failed
  // prompt's wait is left, so the loop ends.
  const took = Date.now() - start;
  expect(checks).toBe(3);
  expect(took).toBeGreaterThanOrEqual(2500);
  expect(took).toBeLessThan(4500);
  // The set wait's ID is random, so its place in a sort is too.
  const prompted = seams.prompts.map((p) => p.id.split(" ")[1]);
  expect(prompted).toHaveLength(2);
  expect(prompted).toContain("w2");
  // a2's record at the first pass, and at its fire, before and after.
  expect(looked.filter((a) => a === "a2")).toHaveLength(3);
  expect(looked.filter((a) => a === "a3")).toEqual(["a3"]);
  expect((await readWaits(SESSION, env)).map((w) => w.id)).toEqual(["w3"]);
});

test("an odd exit or a timeout fires the wait with the error", async () => {
  await addWait({ id: "w1", check: "x" });
  await addWait({ id: "w2", check: "y" });
  const seams = fakeSeams(record(), {
    check: async (command) =>
      command === "x"
        ? { code: 127, output: "x: not found", timedOut: false }
        : { code: null, output: "", timedOut: true },
  });
  await tickWaits(SESSION, env, seams);
  const texts = seams.prompts.map((p) => p.text).join("\n");
  expect(texts).toContain("its check failed with exit 127");
  expect(texts).toContain("x: not found");
  expect(texts).toContain("its check ran longer than 60 s");
});

test("the deadline fires a closed agent's wait, late too, after a resume", async () => {
  const now = Date.now();
  await addWait({ by: now - 3 * 3_600_000, check: "false" });
  const seams = fakeSeams(
    record({
      activity: "closed",
      closed: {
        at: now - 4 * 3_600_000,
        by: "request",
        reason: "",
        turn: false,
        call: null,
      },
    }),
  );
  await tickWaits(SESSION, env, seams);
  expect(seams.resumes).toEqual(["a1"]);
  expect(seams.prompts[0]?.text).toContain("came, 3 h late");
  expect(await readWaits(SESSION, env)).toEqual([]);
});

test("a prompt whose outcome is open goes again under its ID; one that the runner refused, under a new one", async () => {
  await addWait({ by: Date.now() - 1000 });
  let answer: "lost" | "refused" | "taken" = "lost";
  const seams = fakeSeams(record(), {
    prompt: async (_s, _a, _e, request) => {
      seams.prompts.push(request);
      if (answer === "lost") throw new Error("no answer");
      return answer === "refused" ? "the prompt failed: not_sent" : null;
    },
  });
  expect(await tickWaits(SESSION, env, seams)).toEqual([
    "wait w1 of a1: no answer",
  ]);
  const [kept] = await readWaits(SESSION, env);
  expect(kept?.fired).not.toBeNull();
  expect(kept?.error).toBe("no answer");
  // The same failure again is no new problem, and the same try.
  expect(await tickWaits(SESSION, env, seams)).toEqual([]);
  expect(seams.prompts[1]).toEqual(seams.prompts[0] as never);
  answer = "refused";
  await tickWaits(SESSION, env, seams);
  expect(seams.prompts[2]?.id).toBe(seams.prompts[0]?.id as string);
  // The runner keeps its refusal for that ID, so the next try has its own.
  await Bun.sleep(2);
  answer = "taken";
  await tickWaits(SESSION, env, seams);
  expect(seams.prompts[3]?.id).not.toBe(seams.prompts[0]?.id as string);
  expect(await readWaits(SESSION, env)).toEqual([]);
});

test("one agent's waits resume it one after another, and a cancel stops a fired wait", async () => {
  const now = Date.now();
  await addWait({ id: "w1", by: now - 1000 });
  await addWait({ id: "w2", by: now - 1000 });
  await addWait({ id: "w3", by: now - 1000, fired: { at: now, why: "x" } });
  let running = 0;
  let most = 0;
  const seams = fakeSeams(
    record({
      activity: "closed",
      closed: { at: now, by: "request", reason: "", turn: false, call: null },
    }),
    {
      resume: async (_s, id) => {
        most = Math.max(most, ++running);
        // w3 is cancelled while w1 resumes the agent.
        await rm(join(waitsDir(SESSION, env), "w3.json"), { force: true });
        await Bun.sleep(20);
        running--;
        seams.resumes.push(id);
      },
    },
  );
  await tickWaits(SESSION, env, seams);
  expect(most).toBe(1);
  expect(seams.prompts.map((p) => p.id.split(" ")[1])).toEqual(["w1", "w2"]);
  expect(await readWaits(SESSION, env)).toEqual([]);
});

test("a prompt to an agent without a runner has an open outcome, which keeps the try", async () => {
  // A refusal would make the next tick send a new try, and so a second
  // prompt when an earlier try reached the runner.
  await expect(
    WAIT_SEAMS.prompt(SESSION, "a1", env, {
      id: "wait w1 1",
      at: 1,
      text: "t",
    }),
  ).rejects.toThrow("is not open");
});

test("a wait whose agent is gone goes", async () => {
  await addWait();
  const seams = fakeSeams(null);
  await tickWaits(SESSION, env, seams);
  expect(await readWaits(SESSION, env)).toEqual([]);
  expect(seams.prompts).toEqual([]);
});

test("a check runs with sh in the folder, with stderr and a time limit", async () => {
  const passed = await runWaitCheck("pwd; echo oops >&2; exit 0", dir, env);
  expect(passed).toEqual({
    code: 0,
    output: `${dir}\noops\n`,
    timedOut: false,
  });
  expect((await runWaitCheck("exit 1", dir, env)).code).toBe(1);
  const slow = await runWaitCheck("sleep 5", dir, env, 200);
  expect(slow.timedOut).toBe(true);
});

test("ama agent closed shows a closed agent's waits with its record", async () => {
  const closed = {
    at: Date.now() - 60_000,
    by: "request" as const,
    reason: "",
    turn: false,
    call: null,
  };
  await writeAgent({ activity: "closed", closed });
  await writeAgent({ id: "a2", activity: "closed", closed });
  await addWait({ path: "/bin" });
  const [first, second] = await closedAgents(SESSION, 0, env);
  const waits = [first, second].find((r) => r?.id === "a1")?.waits;
  expect(waits?.map((w) => w.id)).toEqual(["w1"]);
  // The agent's PATH stays on its machine.
  expect(waits?.[0]).not.toHaveProperty("path");
  expect([first, second].find((r) => r?.id === "a2")).not.toHaveProperty(
    "waits",
  );
});
