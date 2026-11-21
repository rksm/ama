import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("a merge whose push failed pushes main the next time", async () => {
  await git(repo, ["switch", "--quiet", "live"], env);
  await commit("three");
  await git(repo, ["switch", "--quiet", "main"], env);
  await git(repo, ["remote", "set-url", "origin", join(root, "gone.git")], env);
  await expect(merge(repo, env)).rejects.toThrow("the push of main failed");
  await git(repo, ["remote", "set-url", "origin", origin], env);
  expect(await merge(repo, env)).toBeNull();
  expect(await git(origin, ["rev-parse", "main"], env)).toBe(
    await git(repo, ["rev-parse", "main"], env),
  );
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
