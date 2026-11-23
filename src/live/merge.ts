// ama live merge (BRIEF.org, "The branches"): merges the branch live into main
// with a merge commit and pushes main, on Robert's word. Nothing pushes live,
// which stays on this machine.

import { existsSync } from "node:fs";
import type { Env } from "../runner/paths.ts";
import { LiveError } from "./apply.ts";
import { git, tryRun } from "./code.ts";

/**
 * Merges live into main in the worktree of main of the repo that holds
 * `from`, and pushes main to its remote. That worktree must be clean.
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
  const merged = await tryRun(
    ["git", "merge-base", "--is-ancestor", "live", "main"],
    dir,
    env,
  );
  if (merged.code !== 0) {
    const result = await tryRun(
      ["git", "merge", "--no-ff", "--no-edit", "--quiet", "live"],
      dir,
      env,
    );
    if (result.code !== 0) {
      await tryRun(["git", "merge", "--abort"], dir, env);
      throw new LiveError(
        `the merge of live into main conflicts: ${(result.stdout + result.stderr).trim()}`,
      );
    }
  }
  // Also with nothing to merge: an earlier push may have failed.
  const remote =
    (
      await tryRun(["git", "config", "branch.main.remote"], dir, env)
    ).stdout.trim() || "origin";
  const push = await tryRun(
    ["git", "push", "--quiet", remote, "main"],
    dir,
    env,
  );
  if (push.code !== 0) {
    throw new LiveError(
      `the push of main failed: ${push.stderr.trim()}. Fix that, and merge again.`,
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
