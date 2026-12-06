// Git in the machine's repo of routines. ama commits as itself, so a
// machine's own git identity, or a test's lack of one, changes nothing.
// Paths are literal, since a run names its files, and no excludes file of
// the machine hides a file that a run wrote.

import { join } from "node:path";
import type { Env } from "../paths.ts";
import { withLock } from "./store.ts";

/** Runs git in `repo` and returns its output. Throws with git's message on a failure. */
export async function git(
  repo: string,
  args: string[],
  env: Env,
): Promise<string> {
  // Without the variables that point git at another repo, which a git hook
  // passes on (docs/lessons.md).
  const {
    GIT_DIR: _dir,
    GIT_WORK_TREE: _tree,
    GIT_INDEX_FILE: _index,
    ...rest
  } = env;
  const child = Bun.spawn(
    [
      "git",
      "-C",
      repo,
      "-c",
      "user.name=ama",
      "-c",
      "user.email=ama@localhost",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.excludesFile=/dev/null",
      ...args,
    ],
    {
      // A read, such as the view's status, takes no index lock that a commit would meet.
      env: {
        ...rest,
        GIT_LITERAL_PATHSPECS: "1",
        GIT_OPTIONAL_LOCKS: "0",
      } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`git ${args[0]}: ${err.trim() || `exit ${code}`}`);
  }
  return out;
}

/**
 * Commits the changes in `paths`, and only those, as `git add -A` stages
 * them: a file that the repo's .gitignore names stays out. Returns the
 * short commit and the changed files as git names them from the repo, or
 * a null commit when nothing changed. Call it under withRepo.
 */
export async function commitPaths(
  repo: string,
  paths: string[],
  message: string,
  env: Env,
): Promise<{ commit: string | null; files: string[] }> {
  await git(repo, ["add", "-A", "--", ...paths], env);
  return commitStaged(repo, paths, message, env);
}

/** Commits what the index holds for `paths`, as commitPaths does after its add. */
export async function commitStaged(
  repo: string,
  paths: string[],
  message: string,
  env: Env,
): Promise<{ commit: string | null; files: string[] }> {
  const files = (
    await git(
      repo,
      ["diff", "--cached", "--no-renames", "--name-only", "-z", "--", ...paths],
      env,
    )
  )
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) return { commit: null, files };
  await git(repo, ["commit", "--quiet", "-m", message, "--", ...paths], env);
  const commit = (
    await git(repo, ["rev-parse", "--short", "HEAD"], env)
  ).trim();
  return { commit, files };
}

/**
 * Runs `work` while it holds the repo's lock: the routines of a machine
 * share one git index, so one writer at a time.
 */
export function withRepo<T>(repo: string, work: () => Promise<T>): Promise<T> {
  return withLock(join(repo, ".git", "ama"), work);
}
