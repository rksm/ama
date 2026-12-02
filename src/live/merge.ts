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
  const remoteInMain =
    (
      await tryRun(
        ["git", "merge-base", "--is-ancestor", remoteHead, before],
        dir,
        env,
      )
    ).code === 0;
  let base = before;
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
    const liveInRemote =
      (
        await tryRun(
          ["git", "merge-base", "--is-ancestor", live, remoteHead],
          dir,
          env,
        )
      ).code === 0;
    if (!remoteInLive && !liveInRemote) {
      throw new LiveError(
        `${remote}/main (${short(remoteHead)}) has commits that live lacks, so main did not change; take them into live through an apply first (in a clean worktree: git fetch ${remote} main && git switch --detach live && git merge ${remote}/main && nix develop -c ama live apply), then merge again`,
      );
    }
    base = remoteHead;
  }

  // Build the merge commit without touching main's worktree or ref, so a
  // conflict or a failed push (such as a locked key on airy) leaves main and
  // its worktree untouched.
  const merged = await tryRun(
    ["git", "merge-base", "--is-ancestor", live, base],
    dir,
    env,
  );
  let target = base;
  if (merged.code !== 0) {
    const tree = await tryRun(
      ["git", "merge-tree", "--write-tree", "--no-messages", base, live],
      dir,
      env,
    );
    if (tree.code !== 0) {
      throw new LiveError(
        `the merge of live into main conflicts, so main did not change: ${(tree.stdout + tree.stderr).trim()}`,
      );
    }
    const sign =
      (
        await tryRun(["git", "config", "--bool", "commit.gpgsign"], dir, env)
      ).stdout.trim() === "true";
    const commitArgs = [
      "commit-tree",
      tree.stdout.trim(),
      "-p",
      base,
      "-p",
      live,
      ...(sign ? ["-S"] : []),
      "-m",
      "Merge branch 'live'",
    ];
    target = (await git(dir, commitArgs, env)).trim();
  }

  // Also with nothing to merge: an earlier push may have failed, or main
  // may need to fast-forward to remoteHead.
  const push = await tryRun(
    ["git", "push", "--quiet", remote, `${target}:refs/heads/main`],
    dir,
    env,
  );
  if (push.code !== 0) {
    throw new LiveError(
      `the push of main failed, so main did not change: ${push.stderr.trim()}. Fix that, and merge again.`,
    );
  }
  if (target !== before) {
    const ff = await tryRun(
      ["git", "merge", "--ff-only", "--no-overwrite-ignore", "--quiet", target],
      dir,
      env,
    );
    if (ff.code !== 0) {
      throw new LiveError(
        `pushed ${short(target)} to ${remote}/main, but could not fast-forward the local worktree of main: ${(ff.stdout + ff.stderr).trim()}. Clear the file in ${dir}, and merge again.`,
      );
    }
  }
  return merged.code === 0 ? null : target;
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
