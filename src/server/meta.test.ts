import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowEnvrc, nextName } from "./meta.ts";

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
  expect(nextName([])).toBe("meta 1");
  expect(nextName(named("meta 2", "fix", "meta 10", "meta x"))).toBe("meta 11");
  expect(nextName(named("meta agent", "my meta 3"))).toBe("meta 1");
});
