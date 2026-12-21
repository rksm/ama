// Integration tests for per-agent communication and wait policies across
// runner RPCs, `ama agent start`, `ama agent prompt`, `ama agent side`,
// `ama agent policy`, and `ama wait`.

import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { readPrompt } from "../view/prompt.ts";
import { parsePromptTargetForPolicy } from "./commands.ts";
import { FAKE_HARNESS } from "./fake.ts";
import { fakeTools } from "./fixtures/tools.ts";
import { agentDir, type Env, sessionPaths } from "./paths.ts";
import { readRecord, writeRecord, writeWhole } from "./record.ts";
import {
  LOG,
  type Runner,
  START,
  type StartParams,
  startRunner,
} from "./runner.ts";
import { readWaits } from "./waits.ts";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
setDefaultTimeout(15_000);

let root: string;
let env: Env;
let folder: string;
let count = 0;
const runners: Runner[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-policy-"));
  folder = join(root, "folder");
  await mkdir(folder);
  const binDir = await fakeTools(root, {});
  for (const cmd of ["flock", "sh", "cat"]) {
    const resolved = Bun.which(cmd);
    if (resolved) await symlink(resolved, join(binDir, cmd));
  }
  env = {
    PATH: binDir,
    HOME: root,
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: `ama-test-${process.pid}-${++count}`,
    AMA_SETTLE_MS: "200",
  };
});

afterEach(async () => {
  for (const runner of runners.splice(0)) {
    runner.terminate();
    await runner.done;
  }
  await rm(root, { recursive: true, force: true });
});

async function runCli(
  args: string[],
  extraEnv: Env = {},
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  delete cleanEnv.AMA_AGENT;
  delete cleanEnv.AMA_WORKSPACE;
  delete cleanEnv.AMA_SESSION;
  delete cleanEnv.AMA_ROUTINE_OUTBOX;
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...cleanEnv, ...env, ...extraEnv },
    stdin: stdin !== undefined ? new Response(stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function fakeProfile() {
  return {
    harness: "fake" as const,
    name: "fake",
    command: process.execPath,
    args: [FAKE_HARNESS],
    env: {},
  };
}

async function createWorkspace(id = "ws1"): Promise<string> {
  const res = await runCli([
    "workspace",
    "create",
    "--id",
    id,
    "--name",
    "test",
    "--folder",
    folder,
  ]);
  expect(res.code).toBe(0);
  return id;
}

async function startFakeAgent(
  id: string,
  workspace: string,
  extraArgs: string[] = [],
  extraEnv: Env = {},
): Promise<Runner> {
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const res = await runCli(
    [
      "agent",
      "start",
      "--id",
      id,
      "--workspace",
      workspace,
      "--folder",
      folder,
      "--profile",
      "-",
      ...extraArgs,
    ],
    extraEnv,
    JSON.stringify(fakeProfile()),
  );
  // fakeTools has no systemd-run, so `ama agent start` writes start.json and
  // fails to start the unit; startRunner then launches it in-process.
  if (
    res.code !== 0 &&
    !res.stderr.includes("systemd-run") &&
    !res.stderr.includes("did not start")
  ) {
    throw new Error(`start ${id} failed: ${res.stderr}`);
  }
  const dir = agentDir(paths, id);
  const runner = await startRunner(id, env.AMA_SESSION ?? "default", env);
  runners.push(runner);
  // Wait for runner to become idle.
  for (let i = 0; i < 100; i++) {
    const rec = await readRecord(dir);
    if (rec?.activity === "idle") return runner;
    await Bun.sleep(25);
  }
  throw new Error(`${id} did not become idle`);
}

async function writeStartAndRun(
  id: string,
  workspace: string,
  opts: Partial<StartParams> = {},
): Promise<Runner> {
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, id);
  await mkdir(dir, { recursive: true });
  const params: StartParams = {
    harness: "fake",
    profile: {
      name: "fake",
      command: process.execPath,
      args: [FAKE_HARNESS],
      env: {},
    },
    cwd: folder,
    name: id,
    workspace: { id: workspace, name: "test", folder },
    parent: null,
    model: null,
    effort: null,
    permissionMode: null,
    from: null,
    ...opts,
  };
  await writeWhole(join(dir, START), params);
  const runner = await startRunner(id, env.AMA_SESSION ?? "default", env);
  runners.push(runner);
  for (let i = 0; i < 100; i++) {
    const rec = await readRecord(dir);
    if (rec?.activity === "idle") return runner;
    await Bun.sleep(25);
  }
  throw new Error(`${id} did not become idle`);
}

async function waitIdleWithTurns(id: string, turns: number): Promise<void> {
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, id);
  for (let i = 0; i < 120; i++) {
    const rec = await readRecord(dir);
    if (rec && rec.activity === "idle" && rec.turns >= turns) return;
    await Bun.sleep(25);
  }
  throw new Error(`${id} did not reach ${turns} turns`);
}

test("outbound allowPrompt, promptCooldown, concurrent serialization, failed send, and --steer rules", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("lead-1", ws);
  await writeStartAndRun("worker-1", ws, { parent: "auditor-1" });
  await writeStartAndRun("auditor-1", ws, {
    parent: "lead-1",
    policy: {
      allowPrompt: ["parent", "children"],
      promptCooldown: 60_000,
      allowSteer: false,
    },
  });

  const asAuditor = { AMA_AGENT: "auditor-1", AMA_WORKSPACE: ws };

  // Denied target outside allowPrompt
  const denied = await runCli(
    ["agent", "prompt", "stranger-1", "hi"],
    asAuditor,
  );
  expect(denied.code).toBe(1);
  expect(denied.stderr).toContain("refused by policy:");
  expect(denied.stderr).toContain("may only prompt parent, children");

  // --steer blocked when allowSteer: false
  const steerDenied = await runCli(
    ["agent", "prompt", "lead-1", "--steer", "urgent"],
    asAuditor,
  );
  expect(steerDenied.code).toBe(1);
  expect(steerDenied.stderr).toContain("not allowed to use --steer");

  // Failed send to an allowed target (allowFrom refusal on receiver) must NOT burn cooldown
  await runCli(["agent", "policy", "worker-1", "--allow-from", "none"]);
  const blockedByReceiver = await runCli(
    ["agent", "prompt", "worker-1", "ping"],
    asAuditor,
  );
  expect(blockedByReceiver.code).toBe(1);
  expect(blockedByReceiver.stdout).toContain("refused by policy:");

  // Now send two concurrent prompts to lead-1 (allowed via "parent"): only ONE may succeed!
  const [r1, r2] = await Promise.all([
    runCli(["agent", "prompt", "lead-1", "digest A"], asAuditor),
    runCli(["agent", "prompt", "lead-1", "digest B"], asAuditor),
  ]);
  const codes = [r1.code, r2.code].sort();
  expect(codes).toEqual([0, 1]);
  const loser = r1.code === 1 ? r1 : r2;
  expect(loser.stderr).toContain("refused by policy:");

  // Subsequent prompt within cooldown is refused with next-allowed timing
  const third = await runCli(
    ["agent", "prompt", "lead-1", "digest C"],
    asAuditor,
  );
  expect(third.code).toBe(1);
  expect(third.stderr).toContain("prompt cooldown is 1m");

  // Re-enable --steer with a 2h cooldown: --steer bypasses promptCooldown per A3
  const upd = await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--allow-steer",
    "2h",
  ]);
  expect(upd.code).toBe(0);
  const steerOk = await runCli(
    ["agent", "prompt", "lead-1", "--steer", "real blocker"],
    asAuditor,
  );
  expect(steerOk.code).toBe(0);

  // Second --steer within 2h is blocked
  const steer2 = await runCli(
    ["agent", "prompt", "lead-1", "--steer", "second blocker"],
    asAuditor,
  );
  expect(steer2.code).toBe(1);
  expect(steer2.stderr).toContain("steer cooldown is 2h");

  // ama agent side stays unrestricted per A1 even with allowPrompt: [] and allowFrom: []
  await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--allow-prompt",
    "none",
    "--allow-from",
    "none",
  ]);
  await runCli(["agent", "policy", "lead-1", "--allow-from", "none"]);
  const sideRes = await runCli(
    ["agent", "side", "lead-1", "status?"],
    asAuditor,
  );
  expect(sideRes.code).toBe(0);
});

test("inbound allowFrom blocks unauthorized agents while always allowing humans", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("auditor-1", ws, {
    policy: { allowFrom: ["lead-1"] },
  });
  await writeStartAndRun("lead-1", ws);
  await writeStartAndRun("lab-8h", ws);

  // Unauthorized worker blocked
  const denied = await runCli(["agent", "prompt", "auditor-1", "cc noise"], {
    AMA_AGENT: "lab-8h",
  });
  expect(denied.code).toBe(1);
  expect(denied.stdout).toContain(
    "refused by policy: auditor-1 does not accept prompts from lab-8h.",
  );

  // Cross-machine unauthorized sender blocked
  const remoteDenied = await runCli([
    "agent",
    "prompt",
    "auditor-1",
    "--from",
    "agent-2:lab-8h",
    "remote noise",
  ]);
  expect(remoteDenied.code).toBe(1);
  expect(remoteDenied.stdout).toContain(
    "does not accept prompts from agent-2:lab-8h",
  );

  // Local hostname:lead-1 matches bare "lead-1"
  const hostAllowed = await runCli([
    "agent",
    "prompt",
    "auditor-1",
    "--from",
    `${hostname()}:lead-1`,
    "milestone update",
  ]);
  expect(hostAllowed.code).toBe(0);

  // Human prompt (no AMA_AGENT, no --from) always allowed even with allowFrom: []
  await runCli(["agent", "policy", "auditor-1", "--allow-from", "none"]);
  const humanOk = await runCli([
    "agent",
    "prompt",
    "auditor-1",
    "hello from human",
  ]);
  expect(humanOk.code).toBe(0);
});

test("ama wait enforces maxWaits and minWaitInterval, and live policy tightening prunes violating waits", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("auditor-1", ws);
  const asAuditor = { AMA_AGENT: "auditor-1", AMA_WORKSPACE: ws };

  // Create 3 waits before tightening: one short check, one long check, one short reminder
  const w1 = await runCli(
    ["wait", "--by", "2h", "--check", "false", "--every", "2m", "poll fast"],
    asAuditor,
  );
  expect(w1.stderr).toBe("");
  expect(w1.code).toBe(0);
  const w2 = await runCli(
    ["wait", "--by", "2h", "--check", "false", "--every", "45m", "poll slow"],
    asAuditor,
  );
  expect(w2.code).toBe(0);
  const w3 = await runCli(["wait", "--by", "5m", "short reminder"], asAuditor);
  expect(w3.code).toBe(0);

  const before = await readWaits(env.AMA_SESSION ?? "default", env);
  expect(before.length).toBe(3);

  // Tighten policy live: should auto-cancel w1 (every 2m < 30m) and w3 (reminder 5m < 30m), keeping w2!
  const tighten = await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--max-waits",
    "1",
    "--min-wait-interval",
    "30m",
  ]);
  expect(tighten.code).toBe(0);
  expect(tighten.stdout).toContain("Cancelled violating waits:");

  const after = await readWaits(env.AMA_SESSION ?? "default", env);
  expect(after.length).toBe(1);
  expect(after[0]?.prompt).toBe("poll slow");

  // Creating another wait is refused for maxWaits AND minWaitInterval
  const deniedBoth = await runCli(
    ["wait", "--by", "2h", "--check", "false", "--every", "5m", "too fast"],
    asAuditor,
  );
  expect(deniedBoth.code).toBe(1);
  expect(deniedBoth.stderr).toContain("maxWaits is 1");
  expect(deniedBoth.stderr).toContain("minWaitInterval is 30m");

  // Clear waits via maxWaits=0, then allow 2 waits and verify reminder --by < minWaitInterval is refused
  const zeroWaits = await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--max-waits",
    "0",
  ]);
  expect(zeroWaits.code).toBe(0);
  expect((await readWaits(env.AMA_SESSION ?? "default", env)).length).toBe(0);

  await runCli(["agent", "policy", "auditor-1", "--max-waits", "2"]);
  const shortReminder = await runCli(
    ["wait", "--by", "2m", "sneaky loop"],
    asAuditor,
  );
  expect(shortReminder.code).toBe(1);
  expect(shortReminder.stderr).toContain("minWaitInterval is 30m");

  const longReminder = await runCli(
    ["wait", "--by", "35m", "coarse check"],
    asAuditor,
  );
  expect(longReminder.code).toBe(0);
});

test("authorization blocks self-modification, non-parents, and parent loosening; workers inherit parent policy", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("parent-1", ws, {
    policy: {
      allowPrompt: ["lead-1", "parent-1"],
      promptCooldown: 30 * 60_000,
      allowSteer: false,
      maxWaits: 2,
      minWaitInterval: 30 * 60_000,
    },
  });
  await writeStartAndRun("child-1", ws, {
    parent: "parent-1",
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: 30 * 60_000,
      allowSteer: false,
      maxWaits: 2,
      minWaitInterval: 30 * 60_000,
    },
  });
  await writeStartAndRun("stranger-1", ws);

  // Agent cannot modify its own policy
  const selfClear = await runCli(["agent", "policy", "child-1", "--clear"], {
    AMA_AGENT: "child-1",
  });
  expect(selfClear.code).toBe(1);
  expect(selfClear.stdout).toContain("cannot modify its own policy");

  // Agent CAN view its own policy (read-only)
  const selfRead = await runCli(["agent", "policy", "child-1", "--json"], {
    AMA_AGENT: "child-1",
  });
  expect(selfRead.code).toBe(0);
  expect(JSON.parse(selfRead.stdout).policy.maxWaits).toBe(2);

  // Non-parent cannot modify child's policy
  const strangerEdit = await runCli(
    ["agent", "policy", "child-1", "--max-waits", "0"],
    { AMA_AGENT: "stranger-1" },
  );
  expect(strangerEdit.code).toBe(1);
  expect(strangerEdit.stdout).toContain("only a human or child-1's parent");

  // Parent CANNOT loosen child's policy past parent's own
  const parentLoosen = await runCli(
    ["agent", "policy", "child-1", "--prompt-cooldown", "5m"],
    { AMA_AGENT: "parent-1" },
  );
  expect(parentLoosen.code).toBe(1);
  expect(parentLoosen.stdout).toContain("looser policy than parent");

  // Parent CAN tighten child's policy
  const parentTighten = await runCli(
    [
      "agent",
      "policy",
      "child-1",
      "--max-waits",
      "1",
      "--prompt-cooldown",
      "1h",
    ],
    { AMA_AGENT: "parent-1" },
  );
  expect(parentTighten.code).toBe(0);

  // Spawned worker inherits parent's policy automatically (even with --standalone)
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  await startFakeAgent("worker-inherited", ws, ["--standalone"], {
    AMA_AGENT: "parent-1",
    AMA_WORKSPACE: ws,
  });
  const inheritedRec = await readRecord(agentDir(paths, "worker-inherited"));
  expect(inheritedRec?.policy).toEqual({
    allowPrompt: ["lead-1", "parent-1"],
    promptCooldown: 30 * 60_000,
    allowSteer: false,
    maxWaits: 2,
    minWaitInterval: 30 * 60_000,
  });

  // Spawning a worker with looser flags than parent is refused before creating start.json
  const looserStart = await runCli(
    [
      "agent",
      "start",
      "--id",
      "worker-looser",
      "--workspace",
      ws,
      "--folder",
      folder,
      "--profile",
      "-",
      "--prompt-cooldown",
      "1m",
    ],
    { AMA_AGENT: "parent-1", AMA_WORKSPACE: ws },
    JSON.stringify(fakeProfile()),
  );
  expect(looserStart.code).toBe(1);
  expect(looserStart.stderr).toContain("looser policy than parent");
});

test("live policy update sets pendingNotice without waking idle agent, and delivers on next prompt", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("agent-1", ws);
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, "agent-1");

  // Live update while idle must NOT wake the agent (turns stays 0)
  const upd = await runCli([
    "agent",
    "policy",
    "agent-1",
    "--prompt-cooldown",
    "30m",
    "--no-steer",
  ]);
  expect(upd.code).toBe(0);

  const afterUpdate = await readRecord(dir);
  expect(afterUpdate?.activity).toBe("idle");
  expect(afterUpdate?.turns).toBe(0);
  expect(afterUpdate?.policyState?.pendingNotice).toBe(true);

  // Next prompt carries <ama-policy> notice and clears pendingNotice
  const sent = await runCli(["agent", "prompt", "agent-1", "do the audit"]);
  expect(sent.code).toBe(0);
  await waitIdleWithTurns("agent-1", 1);

  const afterTurn = await readRecord(dir);
  expect(afterTurn?.policyState?.pendingNotice).toBeUndefined();

  // Verify the harness received the <ama-policy> notice (fake-harness logs "got: ..." to runner.log)
  const logText = await readFile(join(dir, LOG), "utf8");
  expect(logText).toContain("<ama-policy>");
  expect(logText).toContain("Prompt cooldown: 30m");
  expect(logText).toContain("Steer (--steer): disabled");
  expect(logText).toContain("do the audit");
  // Reconstruct delivered prompt text from `fake: ` lines in runner.log
  const fakeLines = logText
    .split("\n")
    .map((line) => {
      const idx = line.indexOf(" fake: ");
      return idx === -1 ? null : line.slice(idx + 7);
    })
    .filter((line): line is string => line !== null);
  const startIdx = fakeLines.findIndex((l) => l.startsWith("got: "));
  expect(startIdx).toBeGreaterThan(-1);
  const delivered = [
    fakeLines[startIdx]?.slice(5) ?? "",
    ...fakeLines.slice(startIdx + 1),
  ].join("\n");
  const parsed = readPrompt(delivered);
  expect(parsed.who).toBe("you");
  expect(parsed.mine).toContain("do the audit");
  expect(parsed.policyNotice).toContain("Prompt cooldown: 30m");
});

test("ama agent policy works on closed agents on disk", async () => {
  const ws = await createWorkspace();
  const runner = await writeStartAndRun("closed-1", ws);
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, "closed-1");
  runner.terminate();
  await runner.done;
  runners.pop();

  const rec = await readRecord(dir);
  expect(rec).not.toBeNull();
  if (rec && !rec.closed) {
    rec.closed = {
      at: Date.now(),
      by: "request",
      reason: "test",
      turn: false,
      call: null,
    };
    await writeRecord(dir, rec);
  }

  const res = await runCli([
    "agent",
    "policy",
    "closed-1",
    "--allow-prompt",
    "lead-1",
    "--max-waits",
    "1",
    "--json",
  ]);
  expect(res.code).toBe(0);
  expect(JSON.parse(res.stdout).policy).toEqual({
    allowPrompt: ["lead-1"],
    maxWaits: 1,
  });

  const view = await runCli(["agent", "policy", "closed-1", "--json"]);
  expect(view.code).toBe(0);
  expect(JSON.parse(view.stdout).policy.allowPrompt).toEqual(["lead-1"]);
});

test("add/remove allowlist flags, --clear, and cooldown persistence across reload", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("lead-1", ws);
  const runner = await writeStartAndRun("auditor-1", ws, {
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: 60_000,
    },
  });

  // Add and remove allowPrompt entries
  const added = await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--add-allow-prompt",
    "release-1",
    "--json",
  ]);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.stdout).policy.allowPrompt).toEqual([
    "lead-1",
    "release-1",
  ]);

  const removed = await runCli([
    "agent",
    "policy",
    "auditor-1",
    "--remove-allow-prompt",
    "release-1",
    "--json",
  ]);
  expect(removed.code).toBe(0);
  expect(JSON.parse(removed.stdout).policy.allowPrompt).toEqual(["lead-1"]);

  // Send a prompt to record lastPromptAt in agent.json
  const sent = await runCli(["agent", "prompt", "lead-1", "before reload"], {
    AMA_AGENT: "auditor-1",
  });
  expect(sent.code).toBe(0);

  // Simulate runner restart/reload: stop old runner and start fresh runner on same agent.json
  runner.terminate();
  await runner.done;
  runners.pop();
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, "auditor-1");
  const saved = await readRecord(dir);
  expect(saved?.policyState?.lastPromptAt).toBeDefined();
  if (saved) {
    // Reopen on disk as a fresh runner logic would
    saved.closed = null;
    await writeRecord(dir, saved);
  }
  const reloaded = await startRunner(
    "auditor-1",
    env.AMA_SESSION ?? "default",
    env,
  );
  runners.push(reloaded);
  for (let i = 0; i < 100; i++) {
    const rec = await readRecord(dir);
    if (rec?.activity === "idle") break;
    await Bun.sleep(25);
  }

  // Cooldown must STILL block outbound prompt after reload!
  const afterReload = await runCli(
    ["agent", "prompt", "lead-1", "after reload"],
    { AMA_AGENT: "auditor-1" },
  );
  expect(afterReload.code).toBe(1);
  expect(afterReload.stderr).toContain("prompt cooldown is 1m");

  // --clear removes all restrictions
  const cleared = await runCli(["agent", "policy", "auditor-1", "--clear"]);
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toContain("unrestricted");
  const afterClear = await runCli(
    ["agent", "prompt", "lead-1", "unrestricted now"],
    { AMA_AGENT: "auditor-1" },
  );
  expect(afterClear.code).toBe(0);
});

test("regression: parsePromptTargetForPolicy detects --steer after ID and respects --", () => {
  expect(
    parsePromptTargetForPolicy(["neat-quail-debqf", "--steer", "urgent msg"]),
  ).toEqual({ targetId: "neat-quail-debqf", steer: true });
  expect(
    parsePromptTargetForPolicy(["--steer", "neat-quail-debqf", "urgent msg"]),
  ).toEqual({ targetId: "neat-quail-debqf", steer: true });
  expect(
    parsePromptTargetForPolicy([
      "--image",
      "/tmp/pic.png",
      "neat-quail-debqf",
      "--steer",
      "with image",
    ]),
  ).toEqual({ targetId: "neat-quail-debqf", steer: true });
  expect(
    parsePromptTargetForPolicy(["neat-quail-debqf", "--", "--steer"]),
  ).toEqual({ targetId: "neat-quail-debqf", steer: false });
  expect(
    parsePromptTargetForPolicy(["--", "neat-quail-debqf", "--steer"]),
  ).toEqual({ targetId: "neat-quail-debqf", steer: false });
});

test("regression: cross-machine `ama agent prompt --machine remote ID --steer` enforces --no-steer before SSH", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("auditor-1", ws, {
    policy: {
      allowPrompt: ["remote-box:target-1"],
      allowSteer: false,
    },
  });

  // Even without a configured SSH target, local outbound policy must block --steer BEFORE SSH runs
  const res = await runCli(
    [
      "agent",
      "prompt",
      "--machine",
      "remote-box",
      "target-1",
      "--steer",
      "urgent",
    ],
    { AMA_AGENT: "auditor-1", AMA_WORKSPACE: ws },
  );
  expect(res.code).toBe(1);
  expect(res.stderr).toContain("not allowed to use --steer");
});

test("regression: --remove-allow-* refuses when field is unrestricted instead of locking it to []", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("open-1", ws);

  const remOut = await runCli([
    "agent",
    "policy",
    "open-1",
    "--remove-allow-prompt",
    "lead-1",
  ]);
  expect(remOut.code).toBe(2);
  expect(remOut.stderr).toContain("unrestricted");

  const remIn = await runCli([
    "agent",
    "policy",
    "open-1",
    "--remove-allow-from",
    "lead-1",
  ]);
  expect(remIn.code).toBe(2);
  expect(remIn.stderr).toContain("unrestricted");

  // Agent must remain completely unrestricted
  const view = await runCli(["agent", "policy", "open-1", "--json"]);
  expect(view.code).toBe(0);
  expect(JSON.parse(view.stdout).policy).toBeNull();
});

test("regression: human start --parent <restricted> is not constrained by parent policy, while agent start --parent <unrestricted> still enforces AMA_AGENT policy", async () => {
  const ws = await createWorkspace();
  await writeStartAndRun("restricted-parent", ws, {
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: 30 * 60_000,
      allowSteer: false,
      maxWaits: 1,
    },
  });
  await writeStartAndRun("unrestricted-other", ws);

  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);

  // Human (no AMA_AGENT) starts child with --parent restricted-parent -> unrestricted!
  await startFakeAgent("human-child", ws, ["--parent", "restricted-parent"]);
  const humanChild = await readRecord(agentDir(paths, "human-child"));
  expect(humanChild?.parent).toBe("restricted-parent");
  expect(humanChild?.policy).toBeUndefined();

  // Human can also give explicit looser policy than restricted-parent
  await startFakeAgent("human-looser", ws, [
    "--parent",
    "restricted-parent",
    "--prompt-cooldown",
    "5m",
  ]);
  const humanLooser = await readRecord(agentDir(paths, "human-looser"));
  expect(humanLooser?.policy).toEqual({ promptCooldown: 5 * 60_000 });

  // Restricted agent attempting --parent unrestricted-other STILL inherits/enforces its own AMA_AGENT policy
  const bypassAttempt = await runCli(
    [
      "agent",
      "start",
      "--id",
      "bypass-worker",
      "--workspace",
      ws,
      "--folder",
      folder,
      "--profile",
      "-",
      "--parent",
      "unrestricted-other",
      "--prompt-cooldown",
      "1m",
    ],
    { AMA_AGENT: "restricted-parent", AMA_WORKSPACE: ws },
    JSON.stringify(fakeProfile()),
  );
  expect(bypassAttempt.code).toBe(1);
  expect(bypassAttempt.stderr).toContain("looser policy than parent");
});

test("regression: cross-machine --caller checks machine identity on both live and closed agents", async () => {
  const ws = await createWorkspace();
  const childRunner = await writeStartAndRun("child-1", ws, {
    parent: "lead-1",
  });

  // Unrelated remote agent with same bare ID as local parent must be refused on live runner
  const remoteSpoofLive = await runCli([
    "agent",
    "policy",
    "child-1",
    "--caller",
    "other-host:lead-1",
    "--max-waits",
    "0",
  ]);
  expect(remoteSpoofLive.code).toBe(1);
  expect(remoteSpoofLive.stdout).toContain("only a human or child-1's parent");

  // Same-machine host:parent IS allowed
  const localQualifiedLive = await runCli([
    "agent",
    "policy",
    "child-1",
    "--caller",
    `${hostname()}:lead-1`,
    "--max-waits",
    "2",
  ]);
  expect(localQualifiedLive.code).toBe(0);

  // Close child-1 and verify identical machine check on the closed-agent disk branch
  childRunner.terminate();
  await childRunner.done;
  runners.pop();
  const paths = sessionPaths(env.AMA_SESSION ?? "default", env);
  const dir = agentDir(paths, "child-1");
  const rec = await readRecord(dir);
  if (rec && !rec.closed) {
    rec.closed = {
      at: Date.now(),
      by: "request",
      reason: "test",
      turn: false,
      call: null,
    };
    await writeRecord(dir, rec);
  }

  const remoteSpoofClosed = await runCli([
    "agent",
    "policy",
    "child-1",
    "--caller",
    "other-host:lead-1",
    "--max-waits",
    "0",
  ]);
  expect(remoteSpoofClosed.code).toBe(1);
  expect(remoteSpoofClosed.stderr).toContain(
    "only a human or child-1's parent",
  );

  // Explicit MACHINE:ID parent on closed agent accepts that remote machine and rejects local
  if (rec) {
    rec.parent = "remote-box:lead-1";
    await writeRecord(dir, rec);
  }
  const localDenied = await runCli([
    "agent",
    "policy",
    "child-1",
    "--caller",
    "lead-1",
    "--max-waits",
    "1",
  ]);
  expect(localDenied.code).toBe(1);
  const remoteParentOk = await runCli([
    "agent",
    "policy",
    "child-1",
    "--caller",
    "remote-box:lead-1",
    "--max-waits",
    "1",
  ]);
  expect(remoteParentOk.code).toBe(0);
});
