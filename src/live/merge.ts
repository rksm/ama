// ama live merge (BRIEF.org, "The branches"): merges the branch live into main
// with a merge commit and pushes main, on Robert's word. Nothing pushes live,
// which stays on this machine. When the remote cannot be reached, when
// origin/main holds commits that live lacks, or when the push fails (such as
// while a machine's GitHub key is locked), main does not change.

import { existsSync } from "node:fs";
import type { Env } from "../runner/paths.ts";
import { LiveError, liveHead, short } from "./apply.ts";
import { git, tryRun } from "./code.ts";

/**
 * Merges live into main in the worktree of main of the repo that holds
 * `from`, and pushes main to its remote. That worktree must be clean.
 * Stops without changing main when the remote cannot be reached, when
 * `<remote>/main` holds commits that live lacks, or when the push fails.
 * Returns the merge commit, or null when main had live already.
 */
export async function merge(from: string, env: Env): Promise<string | null> {
  const dir = await mainWorktree(from, env);
  // An untracked file, such as a tool's folder, cannot change the merge.
  const status = ["status", "--porcelain", "--untracked-files=no"];
  if ((await git(dir, status, env)).trim()) {
    throw new LiveError(
      "the worktree of main has changes that no commit holds",
    );
  }
  const live = await liveHead(dir, env);
  const remote =
    (
      await tryRun(["git", "config", "branch.main.remote"], dir, env)
    ).stdout.trim() || "origin";
  const fetched = await tryRun(
    ["git", "fetch", "--quiet", remote, "main"],
    dir,
    env,
  );
  if (fetched.code !== 0) {
    throw new LiveError(
      `could not fetch ${remote}/main, so main did not change: ${fetched.stderr.trim()}. Fix that, and merge again.`,
    );
  }
  const before = (await git(dir, ["rev-parse", "HEAD"], env)).trim();
  const remoteHead = (await git(dir, ["rev-parse", "FETCH_HEAD"], env)).trim();
  const resetIfMoved = async (): Promise<string> => {
    if ((await git(dir, ["rev-parse", "HEAD"], env)).trim() === before) {
      return "so main did not change";
    }
    const reset = await tryRun(
      ["git", "reset", "--hard", "--quiet", before],
      dir,
      env,
    );
    return reset.code === 0
      ? "so main did not change"
      : `and resetting main back to ${short(before)} also failed (${reset.stderr.trim()})`;
  };
  const remoteInMain =
    (
      await tryRun(
        ["git", "merge-base", "--is-ancestor", remoteHead, before],
        dir,
        env,
      )
    ).code === 0;
  if (!remoteInMain) {
    const mainInRemote =
      (
        await tryRun(
          ["git", "merge-base", "--is-ancestor", before, remoteHead],
          dir,
          env,
        )
      ).code === 0;
    if (!mainInRemote) {
      throw new LiveError(
        `local main (${short(before)}) and ${remote}/main (${short(remoteHead)}) have diverged, so main did not change; align local main with ${remote}/main first`,
      );
    }
    const remoteInLive =
      (
        await tryRun(
          ["git", "merge-base", "--is-ancestor", remoteHead, live],
          dir,
          env,
        )
      ).code === 0;
    if (!remoteInLive) {
      throw new LiveError(
        `${remote}/main (${short(remoteHead)}) has commits that live lacks, so main did not change; take them into live through an apply first (in a clean worktree: git fetch ${remote} main && git switch --detach live && git merge ${remote}/main && nix develop -c ama live apply), then merge again`,
      );
    }
    const ff = await tryRun(
      [
        "git",
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        "--quiet",
        remoteHead,
      ],
      dir,
      env,
    );
    if (ff.code !== 0) {
      throw new LiveError(
        `could not fast-forward main to ${remote}/main (${short(remoteHead)}), so main did not change: ${(ff.stdout + ff.stderr).trim()}`,
      );
    }
  }

  const merged = await tryRun(
    ["git", "merge-base", "--is-ancestor", live, "HEAD"],
    dir,
    env,
  );
  if (merged.code !== 0) {
    const result = await tryRun(
      [
        "git",
        "merge",
        "--no-ff",
        "--no-edit",
        "--no-overwrite-ignore",
        "--quiet",
        live,
      ],
      dir,
      env,
    );
    if (result.code !== 0) {
      await tryRun(["git", "merge", "--abort"], dir, env);
      const state = await resetIfMoved();
      throw new LiveError(
        `the merge of live into main conflicts, ${state}: ${(result.stdout + result.stderr).trim()}`,
      );
    }
  }
  // Also with nothing to merge: an earlier push may have failed, or main
  // may have fast-forwarded to remoteHead.
  const push = await tryRun(
    ["git", "push", "--quiet", remote, "main"],
    dir,
    env,
  );
  if (push.code !== 0) {
    const state = await resetIfMoved();
    throw new LiveError(
      `the push of main failed, ${state}: ${push.stderr.trim()}. Fix that, and merge again.`,
    );
  }
  return merged.code === 0
    ? null
    : (await git(dir, ["rev-parse", "HEAD"], env)).trim();
}

/**
 * The worktree of the repo at `dir` that has main checked out, but not one
 * whose folder is gone. NULs separate the fields, since a path may hold a
 * line break.
 */
async function mainWorktree(dir: string, env: Env): Promise<string> {
  const list = await git(dir, ["worktree", "list", "--porcelain", "-z"], env);
  for (const entry of list.split("\0\0")) {
    const fields = entry.split("\0");
    const path = fields.find((f) => f.startsWith("worktree "))?.slice(9);
    // Git marks a worktree whose folder is gone as prunable, but not a
    // locked one.
    if (path && fields.includes("branch refs/heads/main") && existsSync(path))
      return path;
  }
  throw new LiveError(
    "no worktree of this repo has main checked out; check it out in one, and merge again",
  );
}
