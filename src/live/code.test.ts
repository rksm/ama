import { afterAll, expect, test } from "bun:test";
import { existsSync, readlinkSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeDir, git, movePointer, readPointer, snapshot } from "./code.ts";

const root = await mkdtemp(join(tmpdir(), "ama-code-"));
const env = {
  ...process.env,
  AMA_STATE_DIR: join(root, "state"),
  // Robert's git config may sign commits or run hooks.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

afterAll(() => rm(root, { recursive: true, force: true }));

test("a pointer moves to a commit, back to another, and goes", async () => {
  await mkdir(codeDir(env), { recursive: true });
  expect(readPointer(env, "current")).toBeNull();
  await movePointer(env, "current", "a".repeat(40));
  await movePointer(env, "current", "b".repeat(40));
  expect(readPointer(env, "current")).toBe("b".repeat(40));
  expect(readPointer(env, "last-good")).toBeNull();
  await movePointer(env, "current", null);
  expect(readPointer(env, "current")).toBeNull();
});

test("a snapshot holds the commit's source, names its commit, and links the modules of its lock", async () => {
  const repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await git(repo, ["init", "--quiet"], env);
  for (const file of ["package.json", "bun.lock", "tsconfig.json"]) {
    await copyFile(new URL(`../../${file}`, import.meta.url), join(repo, file));
  }
  await writeFile(join(repo, "src", "main.ts"), 'console.log("one");\n');
  await writeFile(join(repo, "README"), "not in a snapshot\n");
  await git(repo, ["add", "."], env);
  const commit = async (message: string) => {
    await git(
      repo,
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "--all",
        "--quiet",
        "-m",
        message,
      ],
      env,
    );
    return (await git(repo, ["rev-parse", "HEAD"], env)).trim();
  };
  const first = await commit("one");
  await writeFile(join(repo, "src", "main.ts"), 'console.log("two");\n');
  const second = await commit("two");

  const dir = await snapshot(repo, first, env);
  expect(dir).toBe(join(codeDir(env), first));
  expect(await readFile(join(dir, "src", "main.ts"), "utf8")).toContain("one");
  expect(await readFile(join(dir, "commit"), "utf8")).toBe(`${first}\n`);
  expect(existsSync(join(dir, "README"))).toBe(false);
  expect(existsSync(join(dir, "node_modules", "markdown-it"))).toBe(true);
  // Dev dependencies stay out.
  expect(existsSync(join(dir, "node_modules", "@types"))).toBe(false);

  // The second commit has the same lock, so it shares the modules.
  const other = await snapshot(repo, second, env);
  expect(await readFile(join(other, "src", "main.ts"), "utf8")).toContain(
    "two",
  );
  expect(readlinkSync(join(other, "node_modules"))).toBe(
    readlinkSync(join(dir, "node_modules")),
  );
  // A snapshot that is there stays as it is.
  await writeFile(join(dir, "src", "main.ts"), "changed");
  await snapshot(repo, first, env);
  expect(await readFile(join(dir, "src", "main.ts"), "utf8")).toBe("changed");
});
