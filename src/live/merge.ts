// ama live merge (LIVE.org, "The branches"): merges the branch live into main
// with a merge commit and pushes main, on Robert's word. Nothing pushes live,
// which stays on this machine.

import type { Env } from "../runner/paths.ts";
import { LiveError } from "./apply.ts";
import { git, tryRun } from "./code.ts";

/**
 * Merges live into main in `dir`, a clean worktree on main, and pushes main
 * to its remote. Returns the merge commit, or null when main had live
 * already.
 */
export async function merge(dir: string, env: Env): Promise<string | null> {
  const branch = (await git(dir, ["branch", "--show-current"], env)).trim();
  if (branch !== "main") {
    throw new LiveError(
      `merge runs in the worktree of main, not of ${branch || "a detached HEAD"}`,
    );
  }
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
