// ama live apply, undo, and take (BRIEF.org, "The live commit, the
// snapshots, and the apply", and "Live sync"). An apply takes the caller's
// worktree's HEAD, rebases it onto the branch live, runs the gate, makes the
// snapshot, moves current, restarts the server, and checks its health. A
// pass moves the branch live and last-good to the commit. A failure turns
// current back to last-good. A take does the same with another machine's
// live commit, without the gate. One apply or take runs at a time on a
// machine. The apply is a plain process, so the server's restart cannot end
// it.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Env } from "../runner/paths.ts";
import {
  LIVE_SUPPORTED,
  restartService,
  serviceLogHint,
  serviceRuns,
} from "../runner/units.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  codeDir,
  git,
  isAncestor,
  liveRepo,
  lockFile,
  movePointer,
  readPointer,
  snapshot,
  tryRun,
} from "./code.ts";
import { gate } from "./gate.ts";
import { pruneSnapshotsLocked, pruneSummary } from "./prune.ts";
import { moveRunners, moveRunnersBack } from "./runners.ts";

/** Where an apply finds the service that it restarts and checks. */
export interface Service {
  /** The systemd user unit on Linux, or launchd agent label on macOS. */
  unit: string;
  /** The server's address. */
  url: string;
}

/** One line of code/log.jsonl. */
export type LogEntry = ApplyEntry | EvalEntry;

/** An apply, an undo, or a take. */
export interface ApplyEntry {
  at: number;
  kind: "apply" | "undo" | "take";
  /** The live branch's head before, or for a take last-good, or "" for none. */
  from: string;
  /** The commit that the apply tried. */
  to: string;
  /** live: it went live. The others name the step that stopped it. */
  result: "live" | "gate" | "health";
  detail: string;
}

/** An evaluation of ama live eval (eval.ts). */
export interface EvalEntry {
  at: number;
  kind: "eval";
  /** The component that ran the module, such as server. */
  component: string;
  /** The module's path, and its text as it ran. */
  file: string;
  source: string;
  result: "ok" | "error";
  /** The result as JSON, or the error, cut at 10,000 characters. */
  detail: string;
}

/** An error that the caller can fix, such as a dirty worktree. */
export class LiveError extends Error {}

const LOG = "log.jsonl";

/** How long the health check waits for the restarted server. */
const HEALTH_MS = 10_000;

/**
 * Refuses an apply or an undo on an unsupported platform: live changes need
 * systemd on Linux or launchd on macOS (BRIEF.org, "Live changes on other
 * machines").
 */
function supportedPlatform(): void {
  if (!LIVE_SUPPORTED) {
    throw new LiveError(
      "the live changes run on Linux and macOS only, and this machine runs the installed build",
    );
  }
}

/**
 * Applies the worktree's HEAD. With `here`, the live sync keeps the commit
 * off the other machines. Returns the exit code.
 */
export async function apply(
  dir: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
  here = false,
): Promise<number> {
  supportedPlatform();
  const release = await lock(env, say);
  try {
    return await applyLocked(dir, service, env, say, "apply", here);
  } finally {
    release();
  }
}

/**
 * Reverts the commits of the last apply that went live with a new commit in
 * the worktree, and applies that. The worktree may hold no commit that the
 * live branch lacks, since an apply would take it along.
 */
export async function undo(
  dir: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
  here = false,
): Promise<number> {
  supportedPlatform();
  const release = await lock(env, say);
  try {
    // A take is another machine's apply: undo it there.
    const last = (await readLog(env)).findLast(
      (e): e is ApplyEntry =>
        (e.kind === "apply" || e.kind === "undo") && e.result === "live",
    );
    if (!last) throw new LiveError("no apply went live yet");
    if (last.from === last.to) {
      throw new LiveError(`the last apply brought no commit: ${last.to}`);
    }
    await checkWorktree(dir, env);
    const live = await liveHead(dir, env);
    if (last.to !== live) {
      throw new LiveError(
        `the log's last apply brought ${short(last.to)}, but live is at ${short(live)}`,
      );
    }
    if ((await git(dir, ["rev-list", `${live}..HEAD`], env)).trim()) {
      throw new LiveError(
        "this worktree holds commits that live lacks; undo in a worktree at live's head, such as after git switch --detach live",
      );
    }
    await git(dir, ["merge", "--ff-only", "--quiet", live], env);
    // Restore last.from's tree directly rather than `git revert from..to`,
    // which fails when the applied range holds a merge commit (such as after
    // merging origin/main into live).
    const restored = await tryRun(
      ["git", "read-tree", "-u", "--reset", last.from],
      dir,
      env,
    );
    if (restored.code !== 0) {
      throw new LiveError(
        `could not restore ${short(last.from)}'s tree: ${restored.stderr.trim()}`,
      );
    }
    const subject = (
      await git(dir, ["log", "-1", "--format=%s", last.to], env)
    ).trim();
    await git(
      dir,
      [
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        `Undo the apply of "${subject}"`,
      ],
      env,
    );
    return await applyLocked(dir, service, env, say, "undo", here);
  } finally {
    release();
  }
}

async function applyLocked(
  dir: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
  kind: "apply" | "undo",
  here: boolean,
): Promise<number> {
  await checkWorktree(dir, env);
  const base = await applyBase(dir, env);
  const live = base.commit;
  const baseName = base.exists ? "live" : "main";
  if (!base.exists) {
    say(
      `no branch live yet; an apply that goes live starts it from main (${short(live)})`,
    );
  }
  // Skip rebase when the base is already an ancestor of HEAD so merge commits
  // (such as taking origin/main into live) keep their parents intact.
  if (!(await isAncestor(dir, live, "HEAD", env))) {
    const merges = (
      await git(dir, ["rev-list", "--merges", `${live}..HEAD`], env)
    ).trim();
    if (merges) {
      throw new LiveError(
        `${baseName} moved while this branch holds a merge commit; merge ${baseName} into this worktree, and apply again`,
      );
    }
    const rebase = await tryRun(["git", "rebase", "--quiet", live], dir, env);
    if (rebase.code !== 0) {
      const conflicts = await git(
        dir,
        ["diff", "--name-only", "--diff-filter=U"],
        env,
      );
      await tryRun(["git", "rebase", "--abort"], dir, env);
      throw new LiveError(
        `the rebase onto ${baseName} conflicts in: ${conflicts.trim().split("\n").join(", ")}. Rebase onto ${baseName}, and apply again.`,
      );
    }
  }
  const commit = (await git(dir, ["rev-parse", "HEAD"], env)).trim();
  const lastGood = readPointer(env, "last-good");
  // A take may have brought a commit that this repo's live lacks, such as
  // where no Syncthing syncs the checkout (BRIEF.org, "Live sync").
  if (lastGood && !(await isAncestor(dir, lastGood, commit, env))) {
    throw new LiveError(
      `this machine runs ${short(lastGood)}, which ${short(commit)} lacks; merge it into this worktree (git fetch ${await liveRepo(env)} live && git merge FETCH_HEAD), and apply again`,
    );
  }
  // An apply that died after it moved current left a commit that no health
  // check passed. An apply of live's head then checks it again.
  if (
    base.exists &&
    commit === live &&
    readPointer(env, "current") === commit &&
    lastGood === commit &&
    readPointer(env, "here") === (here ? commit : null)
  ) {
    say(`${short(commit)} is live already`);
    return 0;
  }
  const entry = { at: Date.now(), kind, from: live, to: commit };

  say(`the gate on ${short(commit)}`);
  const failed = await gate(dir, live, env);
  if (failed) {
    await log(env, { ...entry, result: "gate", detail: failed.step });
    say(failed.output);
    say(`${failed.step} failed, so nothing changed`);
    return 1;
  }
  // The gate checked the files on disk, and the snapshot takes the commit.
  await checkWorktree(dir, env);
  if ((await git(dir, ["rev-parse", "HEAD"], env)).trim() !== commit) {
    throw new LiveError("HEAD moved during the gate, so nothing changed");
  }

  const problem = await goLive(dir, commit, service, env, say);
  if (problem !== null) {
    await log(env, { ...entry, result: "health", detail: problem });
    return 1;
  }
  // An empty oldvalue asserts refs/heads/live still does not exist.
  const oldRef = base.exists ? live : "";
  await git(dir, ["update-ref", "refs/heads/live", commit, oldRef], env);
  await passed(dir, commit, here, env);
  await log(env, { ...entry, result: "live", detail: "" });
  await pruneAfterLive(env, commit, say);
  say(
    base.exists
      ? `${short(commit)} is live`
      : `started branch live from main (${short(live)}); ${short(commit)} is live`,
  );
  return 0;
}

/**
 * Makes another machine's live commit live here, without the gate, which
 * it passed there (BRIEF.org, "Live sync"). The commit must be in
 * code/repo.git, and must hold last-good. A machine without the dashboard
 * service only moves its runners. Returns the exit code.
 */
export async function take(
  commit: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
): Promise<number> {
  supportedPlatform();
  const repo = await liveRepo(env);
  // A commit that runs here already needs no wait for the lock, which an
  // apply here may hold for minutes. Under the lock, the check runs again.
  if (await holds(repo, commit, env, say)) return 0;
  const release = await lock(env, say);
  try {
    if (await holds(repo, commit, env, say)) return 0;
    const taken = (
      await git(repo, ["rev-parse", `${commit}^{commit}`], env)
    ).trim();
    const lastGood = readPointer(env, "last-good");
    const entry = {
      at: Date.now(),
      kind: "take" as const,
      from: lastGood ?? "",
      to: taken,
    };
    const runs = await serviceRuns(service.unit, env).catch((err) => {
      throw new LiveError(errorMessage(err));
    });
    const problem = await goLive(repo, taken, runs ? service : null, env, say);
    if (problem !== null) {
      await log(env, { ...entry, result: "health", detail: problem });
      // On stderr, for the dashboard that runs the take (src/live/sync.ts).
      throw new LiveError(`${short(taken)} failed here: ${problem}`);
    }
    await passed(repo, taken, false, env);
    await log(env, { ...entry, result: "live", detail: "" });
    await pruneAfterLive(env, taken, say);
    say(`${short(taken)} is live`);
    return 0;
  } finally {
    release();
  }
}

/**
 * Whether this machine runs the commit already, or one that holds it.
 * Throws when the repo lacks the commit, and when the commit lacks
 * last-good: a take is a fast-forward only.
 */
async function holds(
  repo: string,
  commit: string,
  env: Env,
  say: (line: string) => void,
): Promise<boolean> {
  const found = await tryRun(
    ["git", "rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
    repo,
    env,
  );
  if (found.code !== 0) {
    throw new LiveError(`${repo} has no commit ${commit}; push it first`);
  }
  const taken = found.stdout.trim();
  const lastGood = readPointer(env, "last-good");
  if (!lastGood) return false;
  if (await isAncestor(repo, taken, lastGood, env)) {
    say(
      taken === lastGood
        ? `${short(taken)} is live already`
        : `${short(lastGood)} is live, which holds ${short(taken)}`,
    );
    return true;
  }
  if (!(await isAncestor(repo, lastGood, taken, env))) {
    throw new LiveError(
      `this machine runs ${short(lastGood)}, which ${short(taken)} lacks; merge the two in a worktree (git fetch ${repo} ${taken} && git merge FETCH_HEAD), and apply the merge`,
    );
  }
  return false;
}

/**
 * Makes the commit's snapshot current: the server restarts on it and passes
 * its health check, or where no dashboard runs (a null service) the
 * snapshot runs `ama live repo`, which the next take needs, and each runner
 * takes its logic. A failure goes back to last-good. Returns what failed,
 * or null.
 *
 * lessismore: where no dashboard runs, no rollback.sh guards current
 * between takes, so a commit that passes these checks and breaks another
 * command, such as `ama agent watch`, stays until a fix reaches the
 * machine. Revisit when that happens.
 */
async function goLive(
  repo: string,
  commit: string,
  service: Service | null,
  env: Env,
  say: (line: string) => void,
): Promise<string | null> {
  const dir = await snapshot(repo, commit, env).catch((err: Error) => {
    throw new LiveError(
      `the snapshot failed, so nothing changed: ${err.message}`,
    );
  });
  const lastGood = readPointer(env, "last-good");
  let problem: string | null;
  if (service) {
    say(`the server restarts on ${short(commit)}`);
    problem =
      (await restart(service, commit, env)) ??
      (await health(service, commit, env)) ??
      (await moveRunners(commit, env, say));
  } else {
    // Bun by name: a compiled ama runs no Bun commands.
    const load = await tryRun(
      ["bun", join(dir, "src", "main.ts"), "live", "repo"],
      dir,
      env,
    );
    if (load.code !== 0) {
      return `the load check failed, so nothing changed: ${(load.stderr || load.stdout).trim()}`;
    }
    await movePointer(env, "current", commit);
    problem = await moveRunners(commit, env, say);
  }
  if (problem === null) return null;

  const serverBack = service
    ? ((await restart(service, lastGood, env)) ??
      (await health(service, lastGood, env)))
    : await movePointer(env, "current", lastGood).then(() => null);
  const back =
    // Also when the server's way back failed.
    [serverBack, await moveRunnersBack(commit, env)]
      .filter(Boolean)
      .join("; ") || null;
  say(`the health check failed: ${problem}`);
  say(
    back === null
      ? `this machine runs ${lastGood ? short(lastGood) : "the package's build"} again`
      : `the way back failed too: ${back}`,
  );
  return problem;
}

/**
 * After a commit went live: records it in code/repo.git, which the live
 * sync pushes from, marks it to stay here or not, and moves last-good to
 * it. The server waits for last-good before it pushes, so it comes last.
 */
async function passed(
  repo: string,
  commit: string,
  here: boolean,
  env: Env,
): Promise<void> {
  const own = await liveRepo(env);
  await git(
    repo,
    ["push", "--quiet", "--force", own, `${commit}:refs/heads/live`],
    env,
  );
  await movePointer(env, "here", here ? commit : null);
  await movePointer(env, "last-good", commit);
}

/**
 * Refuses the worktrees of main and live, which change only by the merge
 * and by an apply, and a worktree with changes that no commit holds: only a
 * commit goes live.
 */
async function checkWorktree(dir: string, env: Env): Promise<void> {
  const branch = (await git(dir, ["branch", "--show-current"], env)).trim();
  if (branch === "main" || branch === "live") {
    throw new LiveError(
      `an apply takes the commits of a branch of its own or a detached HEAD, not of ${branch}`,
    );
  }
  if ((await git(dir, ["status", "--porcelain"], env)).trim()) {
    throw new LiveError(
      "the worktree has changes that no commit holds; commit them or put them away first",
    );
  }
}

/**
 * The base commit for an apply: the head of `live` when it exists, or else
 * the head of `main` so the first apply on a machine starts `live` from it.
 */
async function applyBase(
  dir: string,
  env: Env,
): Promise<{ commit: string; exists: boolean }> {
  const live = await tryRun(
    ["git", "rev-parse", "--verify", "--quiet", "refs/heads/live^{commit}"],
    dir,
    env,
  );
  if (live.code === 0) return { commit: live.stdout.trim(), exists: true };
  const main = await tryRun(
    ["git", "rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"],
    dir,
    env,
  );
  if (main.code !== 0) {
    throw new LiveError("the repo has no branch live and no branch main");
  }
  return { commit: main.stdout.trim(), exists: false };
}

/** The head of the branch live, which undo and meta-agent starts need. */
export async function liveHead(dir: string, env: Env): Promise<string> {
  const head = await tryRun(
    ["git", "rev-parse", "--verify", "--quiet", "refs/heads/live^{commit}"],
    dir,
    env,
  );
  if (head.code !== 0) {
    throw new LiveError(
      "the repo has no branch live; run a first ama live apply on a detached HEAD at main (such as git worktree add --detach ../x main), or on a branch made from main",
    );
  }
  return head.stdout.trim();
}

/**
 * Moves current to the commit, and restarts the server's service on it.
 * Returns what failed, or null.
 */
async function restart(
  service: Service,
  commit: string | null,
  env: Env,
): Promise<string | null> {
  await movePointer(env, "current", commit);
  // lessismore: the old run's rollback (ExecStopPost on Linux, launchd-serve
  // on macOS) sees the new current, so an old server whose stop fails turns
  // current back, and the apply fails, safely. On Linux a stop and a start
  // would avoid it, but a stop unloads a transient unit, such as the check's
  // service. Revisit when that case shows up.
  return restartService(service.unit, env);
}

/**
 * Waits until the server runs `commit`, answers /api/state, and shows this
 * machine online. With a null commit, it runs the package's build. Returns
 * what failed, or null.
 */
export async function health(
  service: Service,
  commit: string | null,
  env: Env,
): Promise<string | null> {
  let problem = "the server did not answer";
  for (const deadline = Date.now() + HEALTH_MS; Date.now() < deadline; ) {
    // nix/rollback.sh turned current back after the new code ended.
    if (readPointer(env, "current") !== commit) {
      return `the service went back to last-good: the new code ended, or the old server's stop failed (${serviceLogHint(service.unit)})`;
    }
    try {
      const res = await fetch(new URL("/api/state", service.url), {
        signal: AbortSignal.timeout(2000),
      });
      const state = (await res.json()) as {
        code?: string;
        targets?: { id: string; status: string }[];
      };
      const local = state.targets?.find((t) => t.id === "local");
      if (commit !== null && state.code !== commit) {
        problem = `the server runs ${state.code ?? "unnamed code"}`;
      } else if (local?.status !== "online") {
        problem = "this machine does not show online";
      } else {
        return null;
      }
    } catch (err) {
      problem = `the server did not answer: ${err instanceof Error ? err.message : err}`;
    }
    await Bun.sleep(100);
  }
  return problem;
}

async function pruneAfterLive(
  env: Env,
  commit: string,
  say: (line: string) => void,
): Promise<void> {
  try {
    const result = await pruneSnapshotsLocked(env, { keep: [commit] });
    if (result.snapshots.length > 0 || result.modules.length > 0) {
      say(pruneSummary(result));
    }
  } catch (err) {
    say(`warning: could not prune old live snapshots: ${errorMessage(err)}`);
  }
}

/**
 * Holds the machine's live lock until the returned function releases it. A
 * flock child holds the lock and lives until its stdin closes, so the kernel
 * frees the lock also when this process dies.
 */
async function lock(
  env: Env,
  say: (line: string) => void,
): Promise<() => void> {
  await mkdir(codeDir(env), { recursive: true });
  const holder = Bun.spawn(
    ["flock", lockFile(env), "sh", "-c", "echo locked; exec cat"],
    {
      ...(env.PATH ? { env: env as Record<string, string> } : {}),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const waiting = setTimeout(
    () => say("another apply runs; this one waits"),
    200,
  );
  const { value } = await holder.stdout.getReader().read();
  clearTimeout(waiting);
  if (!value) throw new Error("flock could not take the live lock");
  return () => holder.stdin.end();
}

export async function log(env: Env, entry: LogEntry): Promise<void> {
  // An evaluation can come before the first apply made the folder.
  await mkdir(codeDir(env), { recursive: true });
  await appendFile(join(codeDir(env), LOG), `${JSON.stringify(entry)}\n`);
}

/** The entries of code/log.jsonl, oldest first. */
export async function readLog(env: Env): Promise<LogEntry[]> {
  let text = "";
  try {
    text = await readFile(join(codeDir(env), LOG), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEntry);
}

export const short = (commit: string) => commit.slice(0, 7);
