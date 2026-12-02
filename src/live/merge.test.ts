import { afterAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./code.ts";
import { merge } from "./merge.ts";

const root = await mkdtemp(join(tmpdir(), "ama-merge-"));
const env = {
  ...process.env,
  // Robert's git config may sign commits or run hooks.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const origin = join(root, "origin.git");
const repo = join(root, "repo");

afterAll(() => rm(root, { recursive: true, force: true }));

async function commit(file: string) {
  await writeFile(join(repo, file), `${file}\n`);
  await git(repo, ["add", file], env);
  await git(repo, ["commit", "--quiet", "-m", `Add ${file}`], env);
}

test("merge puts live into main with a merge commit and pushes main, but not live", async () => {
  await git(root, ["init", "--quiet", "--bare", origin], env);
  await git(root, ["clone", "--quiet", origin, repo], env);
  await git(repo, ["switch", "--quiet", "-c", "main"], env);
  await commit("base");
  await git(repo, ["push", "--quiet", "-u", "origin", "main"], env);
  await git(repo, ["branch", "live", "main"], env);
  await git(repo, ["switch", "--quiet", "live"], env);
  await commit("one");
  await commit("two");

  // The merge needs a worktree of main, and runs there from any worktree.
  await expect(merge(repo, env)).rejects.toThrow("no worktree of this repo");
  await git(repo, ["switch", "--quiet", "main"], env);
  const other = join(root, "other");
  await git(repo, ["worktree", "add", "--quiet", "--detach", other], env);
  const merged = await merge(other, env);
  expect(merged).not.toBeNull();
  const parents = await git(repo, ["log", "-1", "--format=%P", "main"], env);
  const live = (await git(repo, ["rev-parse", "live"], env)).trim();
  expect(parents.trim().split(" ")).toHaveLength(2);
  expect(parents).toContain(live);
  expect((await git(origin, ["rev-parse", "main"], env)).trim()).toBe(
    merged as string,
  );
  expect(await git(origin, ["branch", "--list", "live"], env)).toBe("");

  // Nothing new on live: nothing to merge.
  expect(await merge(repo, env)).toBeNull();
});

test("a failed fetch or push leaves main unchanged, and a retry merges and pushes", async () => {
  await git(repo, ["switch", "--quiet", "live"], env);
  await commit("three");
  await git(repo, ["switch", "--quiet", "main"], env);
  const before = (await git(repo, ["rev-parse", "main"], env)).trim();

  // Unreachable remote fails at fetch and leaves main untouched.
  await git(repo, ["remote", "set-url", "origin", join(root, "gone.git")], env);
  await expect(merge(repo, env)).rejects.toThrow("so main did not change");
  expect((await git(repo, ["rev-parse", "main"], env)).trim()).toBe(before);
  await git(repo, ["remote", "set-url", "origin", origin], env);

  // A push rejected by the remote (such as a locked key) leaves main and any
  // ignored file in main's worktree completely untouched.
  await writeFile(join(repo, ".git", "info", "exclude"), "three\n");
  await writeFile(join(repo, "three"), "local ignored\n");
  const hook = join(origin, "hooks", "pre-receive");
  await writeFile(hook, "#!/bin/sh\necho 'key locked' >&2\nexit 1\n");
  await chmod(hook, 0o755);
  try {
    await expect(merge(repo, env)).rejects.toThrow(
      "the push of main failed, so main did not change",
    );
    expect((await git(repo, ["rev-parse", "main"], env)).trim()).toBe(before);
    expect(await readFile(join(repo, "three"), "utf8")).toBe("local ignored\n");
  } finally {
    await rm(hook, { force: true });
    await rm(join(repo, "three"), { force: true });
    await writeFile(join(repo, ".git", "info", "exclude"), "");
  }

  // Once the remote accepts the push, the retry creates the merge and pushes.
  const merged = await merge(repo, env);
  expect(merged).not.toBeNull();
  expect((await git(origin, ["rev-parse", "main"], env)).trim()).toBe(
    merged as string,
  );
  expect((await git(repo, ["rev-parse", "main"], env)).trim()).toBe(
    merged as string,
  );
});

test("merge stops without changing main when origin/main has commits that live lacks, and succeeds once live took them in", async () => {
  // Simulate another machine pushing a commit to origin/main.
  const other = join(root, "machine-b");
  await git(root, ["clone", "--quiet", "-b", "main", origin, other], env);
  await writeFile(join(other, "from-b"), "from-b\n");
  await git(other, ["add", "from-b"], env);
  await git(other, ["commit", "--quiet", "-m", "From machine B"], env);
  await git(other, ["push", "--quiet", "origin", "main"], env);
  const remoteMain = (await git(origin, ["rev-parse", "main"], env)).trim();

  // This machine also has a commit on live, without machine B's commit yet.
  await git(repo, ["switch", "--quiet", "live"], env);
  await commit("from-a");
  await git(repo, ["switch", "--quiet", "main"], env);
  const before = (await git(repo, ["rev-parse", "main"], env)).trim();

  await expect(merge(repo, env)).rejects.toThrow(
    "has commits that live lacks, so main did not change",
  );
  expect((await git(repo, ["rev-parse", "main"], env)).trim()).toBe(before);

  // Once live has taken origin/main in, merge fast-forwards main and merges live.
  await git(repo, ["switch", "--quiet", "live"], env);
  await git(repo, ["merge", "--no-edit", "--quiet", remoteMain], env);
  await git(repo, ["switch", "--quiet", "main"], env);

  // An untracked file in main's worktree blocking the local fast-forward raises
  // LiveError after pushing, and retrying once cleared fast-forwards main.
  await writeFile(join(repo, "from-b"), "local untracked\n");
  await expect(merge(repo, env)).rejects.toThrow(
    "could not fast-forward the local worktree of main",
  );
  expect((await git(repo, ["rev-parse", "main"], env)).trim()).toBe(before);
  await rm(join(repo, "from-b"));

  // Retry after clearing the untracked file fast-forwards main to the pushed merge.
  expect(await merge(repo, env)).toBeNull();
  const merged = (await git(repo, ["rev-parse", "main"], env)).trim();
  const parents = (await git(repo, ["log", "-1", "--format=%P", "main"], env))
    .trim()
    .split(" ");
  expect(parents).toEqual([
    remoteMain,
    (await git(repo, ["rev-parse", "live"], env)).trim(),
  ]);
  expect((await git(origin, ["rev-parse", "main"], env)).trim()).toBe(merged);
});

test("merge refuses a worktree of main with changes, but not with an untracked file", async () => {
  await writeFile(join(repo, "untracked"), "a tool's file\n");
  expect(await merge(repo, env)).toBeNull();
  await rm(join(repo, "untracked"));
  await writeFile(join(repo, "base"), "changed\n");
  await expect(merge(repo, env)).rejects.toThrow(
    "changes that no commit holds",
  );
  await git(repo, ["checkout", "--", "base"], env);
});

test("merge skips a worktree of main whose folder is gone, also a locked one", async () => {
  const gone = join(root, "gone-main");
  await git(repo, ["switch", "--quiet", "--detach"], env);
  await git(repo, ["worktree", "add", "--quiet", gone, "main"], env);
  // Git then does not mark it as prunable.
  await git(repo, ["worktree", "lock", gone], env);
  await rm(gone, { recursive: true, force: true });
  await expect(merge(repo, env)).rejects.toThrow("no worktree of this repo");
  await git(repo, ["worktree", "unlock", gone], env);
  await git(repo, ["worktree", "prune"], env);
  await git(repo, ["switch", "--quiet", "main"], env);
});
