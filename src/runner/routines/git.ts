// Git in the machine's repo of routines. ama commits as itself, so a
// machine's own git identity, or a test's lack of one, changes nothing.

import type { Env } from "../paths.ts";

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
      ...args,
    ],
    { env: rest as Record<string, string>, stdout: "pipe", stderr: "pipe" },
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
