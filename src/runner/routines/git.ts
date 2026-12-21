// Git in the machine's repo of routines. ama commits as itself, so a
// machine's own git identity, or a test's lack of one, changes nothing.
// Paths are literal, since a run names its files, and no excludes file of
// the machine hides a file that a run wrote.

import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DIFF_MOST, isCommitId } from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import { withLock } from "./store.ts";

/**
 * The paths under `path`, named from the repo, that differ from the last
 * commit, untracked files included.
 */
export async function uncommitted(
  repo: string,
  path: string,
  env: Env,
): Promise<string[]> {
  const out = await git(
    repo,
    [
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      path,
    ],
    env,
  );
  // Each entry is "XY path".
  return out
    .split("\0")
    .filter(Boolean)
    .map((e) => e.slice(3));
}

/**
 * Runs git in `repo` and returns its output. Throws with git's message on
 * a failure. `input` goes to git's stdin, and `index` replaces the repo's index.
 */
export async function git(
  repo: string,
  args: string[],
  env: Env,
  own: { input?: string; index?: string } = {},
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
        ...(own.index && { GIT_INDEX_FILE: own.index }),
      } as Record<string, string>,
      ...(own.input !== undefined && { stdin: new Blob([own.input]) }),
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
 * Commits the changes of `paths` that the caller staged and checked, and
 * only those. Returns the short commit and the changed files as git names
 * them from the repo, or a null commit when nothing changed. Call it under
 * withRepo.
 *
 * lessismore: `git commit -- paths` takes the working files as they are
 * at the commit, so a change between the caller's check and the commit
 * gets through. Revisit when a process changes a routine's folder while
 * ama commits it.
 */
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
 * Commits what `stage` puts into an index of ama's own onto HEAD. `stage`
 * gets the options that point git at that index, and a new folder in .git
 * for its files, out of every run's reach. Neither a working file nor the
 * repo's index goes into the commit, so a process that writes the file
 * meanwhile changes nothing of it. The repo's index then takes `paths` from
 * the commit. Returns the short commit, or null when nothing changed.
 * Call it under withRepo.
 */
export async function commitApart(
  repo: string,
  paths: string[],
  message: string,
  env: Env,
  stage: (own: { index: string }, folder: string) => Promise<void>,
): Promise<string | null> {
  // A fresh folder each time, so a crash leaves no index lock in the way.
  const folder = await mkdtemp(join(repo, ".git", "ama-commit-"));
  const own = { index: join(folder, "index") };
  try {
    const head = (await git(repo, ["rev-parse", "HEAD"], env)).trim();
    await git(repo, ["read-tree", head], env, own);
    await stage(own, folder);
    const tree = (await git(repo, ["write-tree"], env, own)).trim();
    if (tree === (await git(repo, ["rev-parse", `${head}^{tree}`], env)).trim())
      return null;
    const commit = (
      await git(repo, ["commit-tree", tree, "-p", head, "-m", message], env)
    ).trim();
    await git(repo, ["update-ref", "HEAD", commit, head], env);
    await git(repo, ["reset", "--quiet", "--", ...paths], env);
    return (await git(repo, ["rev-parse", "--short", commit], env)).trim();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Commits `texts`, each the text of a file of the repo by its path, onto HEAD in one commit, as commitApart does. */
export function commitTexts(
  repo: string,
  texts: Record<string, string>,
  message: string,
  env: Env,
): Promise<string | null> {
  return commitApart(repo, Object.keys(texts), message, env, async (own) => {
    for (const [path, text] of Object.entries(texts)) {
      const blob = await git(repo, ["hash-object", "-w", "--stdin"], env, {
        input: text,
      });
      const mode =
        (await git(repo, ["ls-tree", "HEAD", "--", path], env)).split(" ")[0] ||
        "100644";
      await git(
        repo,
        [
          "update-index",
          "--add",
          "--cacheinfo",
          `${mode},${blob.trim()},${path}`,
        ],
        env,
        own,
      );
    }
  });
}

/**
 * The diff of `commit` in the routine's folder, with paths from that
 * folder, as the log book names its files: against its first parent, or
 * of everything for a root commit. `names` are the routine's names, its
 * present one first and then its former ones, newest first: a commit from
 * before a rename touched the folder under the name of its time. Past
 * DIFF_MOST characters it is cut at a line's end, and its last line says
 * so. Throws with a plain text for an ID that is no commit's, an unknown
 * commit, and a commit that touches none of the folders.
 * lessismore: a commit of another routine under a former name shows too.
 * Revisit when a page asks for commits outside the routine's log book.
 */
export async function commitDiff(
  repo: string,
  names: string[],
  commit: string,
  env: Env,
): Promise<string> {
  const [name = ""] = names;
  if (!isCommitId(commit))
    throw new Error(
      `${JSON.stringify(commit)} is no commit: give 7 to 40 hex characters`,
    );
  const full = (
    await git(
      repo,
      ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
      env,
    ).catch(() => "")
  ).trim();
  if (!full) throw new Error(`no commit ${commit} in the routines' repo`);
  let diff = "";
  for (const folder of names) {
    diff = await git(
      repo,
      [
        "show",
        "--format=",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--diff-merges=first-parent",
        `--relative=${folder}/`,
        full,
      ],
      env,
    );
    if (diff.trim()) break;
  }
  if (!diff.trim())
    throw new Error(`commit ${commit} changes nothing in ${name}`);
  if (diff.length <= DIFF_MOST) return diff;
  const cut = diff.lastIndexOf("\n", DIFF_MOST) + 1;
  return `${diff.slice(0, cut)}… ama cut the diff here, at ${Math.round(cut / 1000)} of its ${Math.round(diff.length / 1000)} kB: git show ${commit} -- ${name} shows all of it.\n`;
}

/**
 * Runs `work` while it holds the repo's lock: the routines of a machine
 * share one git index, so one writer at a time.
 */
export function withRepo<T>(repo: string, work: () => Promise<T>): Promise<T> {
  return withLock(join(repo, ".git", "ama"), work);
}
