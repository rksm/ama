import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentFolder,
  type Env,
  sessionPaths,
  socketFile,
} from "../runner/paths.ts";
import {
  type AgentRecord,
  PROTO,
  readRecord,
  writeRecord,
} from "../runner/record.ts";
import { routineCommand } from "../runner/routines/commands.ts";
import { codeDir, lockFile, movePointer } from "./code.ts";
import {
  pruneSnapshotsLocked,
  pruneSummary,
  snapshotRetentionDays,
  tryPruneSnapshots,
} from "./prune.ts";

const DAY_MS = 86_400_000;
const root = await mkdtemp(join(tmpdir(), "ama-prune-"));

afterAll(() => rm(root, { recursive: true, force: true }));

const hex = (ch: string) => ch.repeat(40);

let seq = 0;
async function sandbox(): Promise<{ dir: string; env: Env }> {
  const dir = join(root, `case-${++seq}`);
  const state = join(dir, "state");
  const runtime = join(dir, "run");
  await mkdir(codeDir({ AMA_STATE_DIR: state }), { recursive: true });
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const env: Env = {
    ...process.env,
    AMA_STATE_DIR: state,
    AMA_RUNTIME_DIR: runtime,
    AMA_CONFIG: join(dir, "config.yaml"),
    AMA_ROUTINES_DIR: join(dir, "routines"),
    AMA_SESSION: "test",
  };
  return { dir, env };
}

async function makeSnapshot(
  env: Env,
  commit: string,
  mtimeMs: number,
  moduleHash?: string,
): Promise<string> {
  const dir = join(codeDir(env), commit);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "commit"), `${commit}\n`);
  if (moduleHash) {
    const modDir = join(codeDir(env), "modules", moduleHash, "node_modules");
    await mkdir(modDir, { recursive: true });
    await symlink(
      join("..", "modules", moduleHash, "node_modules"),
      join(dir, "node_modules"),
    );
  }
  const at = new Date(mtimeMs);
  await utimes(dir, at, at);
  return dir;
}

function fakeRecord(
  id: string,
  version: string,
  options: { closed?: boolean; holderVersion?: string } = {},
): AgentRecord {
  return {
    proto: PROTO,
    rev: 0,
    id,
    session: "test",
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: root,
    name: id,
    workspace: { id: "w1", name: "w", folder: root },
    parent: null,
    createdAt: 1,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: options.closed ? "closed" : "idle",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    closed: options.closed
      ? { at: 2, by: "request", reason: "requested", turn: false, call: null }
      : null,
    run: {
      pid: 999999,
      bootId: "boot",
      version,
      startedAt: 1,
      holder: options.holderVersion
        ? {
            pid: 999998,
            proto: 1,
            version: options.holderVersion,
            startedAt: 1,
          }
        : undefined,
    },
  };
}

async function listenUnix(path: string): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}

test("default 5-day retention works without config.yaml and keeps non-snapshot entries untouched", async () => {
  const { env } = await sandbox();
  expect(snapshotRetentionDays(env)).toBe(5);

  const now = 1_800_000_000_000;
  const active = hex("1");
  const fresh = hex("2");
  const boundary = hex("3");
  const old = hex("4");

  await makeSnapshot(env, active, now - 30 * DAY_MS);
  await makeSnapshot(env, fresh, now - 4 * DAY_MS);
  await makeSnapshot(env, boundary, now - 5 * DAY_MS);
  await makeSnapshot(env, old, now - 6 * DAY_MS);
  await movePointer(env, "current", active);
  await movePointer(env, "last-good", active);

  // Non-snapshot entries in code/ must never be removed.
  const repoDir = join(codeDir(env), "repo.git");
  const tempDir = join(codeDir(env), `${hex("9")}.12345.new`);
  const logFile = join(codeDir(env), "log.jsonl");
  await mkdir(repoDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  await writeFile(logFile, "{}\n");

  const result = await pruneSnapshotsLocked(env, { now });
  expect(result.snapshots.sort()).toEqual([boundary, old].sort());
  expect(result.modules).toEqual([]);

  expect(existsSync(join(codeDir(env), active))).toBe(true);
  expect(existsSync(join(codeDir(env), fresh))).toBe(true);
  expect(existsSync(join(codeDir(env), boundary))).toBe(false);
  expect(existsSync(join(codeDir(env), old))).toBe(false);
  expect(existsSync(repoDir)).toBe(true);
  expect(existsSync(tempDir)).toBe(true);
  expect(existsSync(logFile)).toBe(true);
});

test("custom live.snapshot-days in config.yaml controls retention, including fractions", async () => {
  const { env } = await sandbox();
  await writeFile(env.AMA_CONFIG as string, "live:\n  snapshot-days: 0.5\n");
  expect(snapshotRetentionDays(env)).toBe(0.5);

  const now = 1_800_000_000_000;
  const keepRecent = hex("a");
  const pruneOld = hex("b");
  await makeSnapshot(env, keepRecent, now - 6 * 3_600_000); // 6 hours
  await makeSnapshot(env, pruneOld, now - 13 * 3_600_000); // 13 hours

  const result = await pruneSnapshotsLocked(env, { now });
  expect(result.snapshots).toEqual([pruneOld]);
  expect(existsSync(join(codeDir(env), keepRecent))).toBe(true);
  expect(existsSync(join(codeDir(env), pruneOld))).toBe(false);
});

test("live.snapshot-days: 0 keeps only protected snapshots regardless of age", async () => {
  const { env } = await sandbox();
  await writeFile(env.AMA_CONFIG as string, "live:\n  snapshot-days: 0\n");

  const now = 1_800_000_000_000;
  const current = hex("1");
  const lastGood = hex("2");
  const here = hex("3");
  const extra = hex("4");
  const brandNew = hex("5");

  // Even 30-day-old protected snapshots stay; brand-new unprotected snapshot goes.
  await makeSnapshot(env, current, now - 30 * DAY_MS);
  await makeSnapshot(env, lastGood, now - 30 * DAY_MS);
  await makeSnapshot(env, here, now - 30 * DAY_MS);
  await makeSnapshot(env, extra, now - 30 * DAY_MS);
  await makeSnapshot(env, brandNew, now);

  await movePointer(env, "current", current);
  await movePointer(env, "last-good", lastGood);
  await movePointer(env, "here", here);

  const result = await pruneSnapshotsLocked(env, { now, keep: [extra] });
  expect(result.snapshots).toEqual([brandNew]);
  for (const kept of [current, lastGood, here, extra]) {
    expect(existsSync(join(codeDir(env), kept))).toBe(true);
  }
  expect(existsSync(join(codeDir(env), brandNew))).toBe(false);
});

test("live agent runners protect their logic and holder snapshots, while closed and dead runners do not", async () => {
  const { env } = await sandbox();
  const now = 1_800_000_000_000;
  const liveLogic = hex("1");
  const liveHolder = hex("2");
  const closedLogic = hex("3");
  const deadLogic = hex("4");

  for (const commit of [liveLogic, liveHolder, closedLogic, deadLogic]) {
    await makeSnapshot(env, commit, now - 10 * DAY_MS);
  }

  const paths = sessionPaths("test", env);
  const writeAgent = async (id: string, record: AgentRecord) => {
    const dir = agentFolder("test", id, env);
    await mkdir(dir, { recursive: true });
    await writeRecord(dir, record);
    expect(await readRecord(dir)).not.toBeNull();
  };

  await writeAgent(
    "live-agent",
    fakeRecord("live-agent", liveLogic, { holderVersion: liveHolder }),
  );
  await writeAgent(
    "closed-agent",
    fakeRecord("closed-agent", closedLogic, { closed: true }),
  );
  await writeAgent("dead-agent", fakeRecord("dead-agent", deadLogic));

  const closeSock = await listenUnix(socketFile(paths, "live-agent"));
  try {
    const result = await pruneSnapshotsLocked(env, { days: 0, now });
    expect(result.snapshots.sort()).toEqual([closedLogic, deadLogic].sort());
    expect(existsSync(join(codeDir(env), liveLogic))).toBe(true);
    expect(existsSync(join(codeDir(env), liveHolder))).toBe(true);
    expect(existsSync(join(codeDir(env), closedLogic))).toBe(false);
    expect(existsSync(join(codeDir(env), deadLogic))).toBe(false);
  } finally {
    await closeSock();
  }
});

test("a live dashboard server protects its running commit, and an unresponsive live server aborts pruning safely", async () => {
  const { env } = await sandbox();
  const now = 1_800_000_000_000;
  const serverCommit = hex("a");
  const oldCommit = hex("b");
  await makeSnapshot(env, serverCommit, now - 20 * DAY_MS);
  await makeSnapshot(env, oldCommit, now - 20 * DAY_MS);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ code: serverCommit }),
  });
  // Stale socket (nobody listening) must not block pruning.
  await writeFile(join(env.AMA_RUNTIME_DIR as string, "server-1.sock"), "");
  const closeEval = await listenUnix(
    join(env.AMA_RUNTIME_DIR as string, `server-${server.port}.sock`),
  );
  try {
    const result = await pruneSnapshotsLocked(env, { days: 0, now });
    expect(result.snapshots).toEqual([oldCommit]);
    expect(existsSync(join(codeDir(env), serverCommit))).toBe(true);
    expect(existsSync(join(codeDir(env), oldCommit))).toBe(false);
  } finally {
    await closeEval();
    server.stop(true);
  }

  // Now simulate a live eval socket whose HTTP server returns 500: fail safe.
  const failing = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("oops", { status: 500 }),
  });
  await makeSnapshot(env, oldCommit, now - 20 * DAY_MS);
  const closeFailing = await listenUnix(
    join(env.AMA_RUNTIME_DIR as string, `server-${failing.port}.sock`),
  );
  try {
    const result = await pruneSnapshotsLocked(env, { days: 0, now });
    expect(result).toEqual({ snapshots: [], modules: [] });
    expect(existsSync(join(codeDir(env), oldCommit))).toBe(true);
  } finally {
    await closeFailing();
    failing.stop(true);
  }
});

test("unreferenced code/modules/<lockHash> folders are pruned while referenced and temp ones stay", async () => {
  const { env } = await sandbox();
  const now = 1_800_000_000_000;
  const keptCommit = hex("1");
  const prunedCommit = hex("2");
  const sharedCommit = hex("3");
  const keptMod = hex("a");
  const orphanMod = hex("b");
  const sharedMod = hex("c");

  await makeSnapshot(env, keptCommit, now, keptMod);
  await makeSnapshot(env, prunedCommit, now - 10 * DAY_MS, orphanMod);
  await makeSnapshot(env, sharedCommit, now - 10 * DAY_MS, sharedMod);
  // A second kept snapshot also links sharedMod.
  const keptShared = hex("4");
  await makeSnapshot(env, keptShared, now, sharedMod);
  await movePointer(env, "current", keptCommit);

  const tempMod = join(codeDir(env), "modules", `${hex("d")}.99.new`);
  await mkdir(tempMod, { recursive: true });

  const result = await pruneSnapshotsLocked(env, { days: 5, now });
  expect(result.snapshots.sort()).toEqual([prunedCommit, sharedCommit].sort());
  expect(result.modules).toEqual([orphanMod]);

  expect(existsSync(join(codeDir(env), "modules"))).toBe(true);
  expect(existsSync(join(codeDir(env), "modules", keptMod))).toBe(true);
  expect(existsSync(join(codeDir(env), "modules", sharedMod))).toBe(true);
  expect(existsSync(join(codeDir(env), "modules", orphanMod))).toBe(false);
  expect(existsSync(tempMod)).toBe(true);
});

test("broken config.yaml skips pruning safely", async () => {
  const { env } = await sandbox();
  await writeFile(env.AMA_CONFIG as string, "unknown-key: true\n");
  expect(snapshotRetentionDays(env)).toBeNull();

  const now = 1_800_000_000_000;
  const old = hex("1");
  await makeSnapshot(env, old, now - 30 * DAY_MS);

  const result = await pruneSnapshotsLocked(env, { now });
  expect(result).toEqual({ snapshots: [], modules: [] });
  expect(existsSync(join(codeDir(env), old))).toBe(true);
});

test("tryPruneSnapshots skips when code/lock is held and prunes once released", async () => {
  const { env } = await sandbox();
  const now = 1_800_000_000_000;
  const active = hex("1");
  const old = hex("2");
  await makeSnapshot(env, active, now);
  await makeSnapshot(env, old, now - 10 * DAY_MS);
  await movePointer(env, "current", active);

  // Hold code/lock with flock, just as apply/take does.
  const holder = Bun.spawn(
    ["flock", lockFile(env), "sh", "-c", "echo locked; exec cat"],
    {
      env: env as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const { value } = await holder.stdout.getReader().read();
  expect(value).toBeTruthy();
  try {
    expect(await tryPruneSnapshots(env, { now })).toBeNull();
    expect(existsSync(join(codeDir(env), old))).toBe(true);
  } finally {
    holder.stdin.end();
    await holder.exited;
  }

  const result = await tryPruneSnapshots(env, { now });
  expect(result).toEqual({ snapshots: [old], modules: [] });
  expect(existsSync(join(codeDir(env), old))).toBe(false);
  expect(existsSync(join(codeDir(env), active))).toBe(true);
});

test("tryPruneSnapshots prunes orphaned modules even when no snapshots are expired", async () => {
  const { env } = await sandbox();
  const now = 1_800_000_000_000;
  const active = hex("1");
  const keptMod = hex("a");
  const orphanMod = hex("b");

  await makeSnapshot(env, active, now, keptMod);
  await movePointer(env, "current", active);
  await mkdir(join(codeDir(env), "modules", orphanMod, "node_modules"), {
    recursive: true,
  });

  const result = await tryPruneSnapshots(env, { now });
  expect(result).toEqual({ snapshots: [], modules: [orphanMod] });
  expect(existsSync(join(codeDir(env), "modules", keptMod))).toBe(true);
  expect(existsSync(join(codeDir(env), "modules", orphanMod))).toBe(false);
});

test("ama routine tick --waits-only --once prunes old snapshots on a headless host without config.yaml", async () => {
  const { env } = await sandbox();
  const now = Date.now();
  const active = hex("1");
  const old = hex("2");
  const activeMod = hex("a");
  const oldMod = hex("b");

  await makeSnapshot(env, active, now - DAY_MS, activeMod);
  await makeSnapshot(env, old, now - 10 * DAY_MS, oldMod);
  await movePointer(env, "current", active);
  await movePointer(env, "last-good", active);

  const code = await routineCommand(
    ["tick", "--waits-only", "--once", "--session", "test"],
    env,
  );
  expect(code).toBe(0);
  expect(existsSync(join(codeDir(env), active))).toBe(true);
  expect(existsSync(join(codeDir(env), old))).toBe(false);
  expect(existsSync(join(codeDir(env), "modules", activeMod))).toBe(true);
  expect(existsSync(join(codeDir(env), "modules", oldMod))).toBe(false);
});

test("pruneSummary formats singular and plural counts", () => {
  expect(pruneSummary({ snapshots: [hex("1")], modules: [] })).toBe(
    "pruned 1 old live snapshot",
  );
  expect(
    pruneSummary({ snapshots: [hex("1"), hex("2")], modules: [hex("a")] }),
  ).toBe("pruned 2 old live snapshots and 1 unused modules folder");
  expect(pruneSummary({ snapshots: [], modules: [hex("a"), hex("b")] })).toBe(
    "pruned 2 unused modules folders",
  );
});
