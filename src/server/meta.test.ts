import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowEnvrc } from "./meta.ts";

let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ama-meta-test-"));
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
