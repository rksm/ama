import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowEnvrc, nextName, removeMetaWorktree } from "./meta.ts";

let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
  // Real, since direnv names the folder as $PWD has it, and macOS's /tmp is a link.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-meta-test-")));
  // A stand-in for direnv, which notes its arguments and its folder.
  const direnv = join(dir, "direnv");
  await Bun.write(direnv, `#!/bin/sh\necho "$* in $PWD" >> "${dir}/calls"\n`);
  chmodSync(direnv, 0o755);
  env = { PATH: `${dir}:${process.env.PATH}` };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const calls = () => {
  try {
    return readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  } catch {
    return [];
  }
};

test("a meta agent's worktree with an .envrc gets it allowed, in that folder", async () => {
  const folder = join(dir, "worktree");
  await Bun.write(join(folder, ".envrc"), "use flake\n");
  await allowEnvrc(folder, env);
  expect(calls()).toEqual([`allow in ${folder}`]);
});

test("a worktree without an .envrc, and a machine without direnv, ask direnv nothing", async () => {
  const folder = join(dir, "plain");
  await Bun.write(join(folder, "README"), "");
  await allowEnvrc(folder, env);
  await Bun.write(join(folder, ".envrc"), "use flake\n");
  await allowEnvrc(folder, { PATH: join(dir, "no-such-folder") });
  expect(calls()).toEqual([]);
});

test("a meta agent gets the number after the highest of the agents named meta <n>", () => {
  const named = (...names: string[]) =>
    names.map((name) => ({ record: { name } }));
  expect(nextName("meta", [])).toBe("meta 1");
  expect(nextName("meta", named("meta 2", "fix", "meta 10", "meta x"))).toBe(
    "meta 11",
  );
  expect(nextName("meta", named("meta agent", "my meta 3"))).toBe("meta 1");
});

test("a meta agent that closed on request loses its worktree and branch, unless that loses work", async () => {
  const gitEnv = {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  const repo = join(dir, "app");
  const git = (cwd: string, ...args: string[]) =>
    Bun.$`git ${args}`.cwd(cwd).env(gitEnv).quiet().text();
  await Bun.write(join(repo, "README"), "");
  await git(dir, "init", "--quiet", "-b", "live", repo);
  await git(repo, "add", "README");
  await git(repo, "commit", "--quiet", "-m", "start");
  const worktree = async (id: string) => {
    const folder = `${repo}.meta-${id}`;
    await git(repo, "worktree", "add", "--quiet", "-b", `meta-${id}`, folder);
    return folder;
  };
  // The waits of an agent end just before its worktree goes (S28).
  const ends: string[] = [];
  const close = (id: string, by: "request" | "shutdown") =>
    removeMetaWorktree(
      repo,
      {
        id,
        cwd: `${repo}.meta-${id}`,
        closed: { at: 1, by, reason: "", turn: false, call: null },
      },
      gitEnv,
      async () => {
        ends.push(id);
      },
    );
  const branches = async () =>
    (await git(repo, "branch", "--format=%(refname:short)")).trim().split("\n");

  const done = await worktree("done");
  const dirty = await worktree("dirty");
  await Bun.write(join(dirty, "new"), "");
  const ahead = await worktree("ahead");
  await git(ahead, "commit", "--quiet", "--allow-empty", "-m", "not applied");
  const restarted = await worktree("restarted");

  await close("done", "request");
  await close("dirty", "request");
  await close("ahead", "request");
  await close("restarted", "shutdown");
  expect([done, dirty, ahead, restarted].map(existsSync)).toEqual([
    false,
    true,
    true,
    true,
  ]);
  expect(ends).toEqual(["done"]);
  expect((await branches()).sort()).toEqual([
    "live",
    "meta-ahead",
    "meta-dirty",
    "meta-restarted",
  ]);
});
