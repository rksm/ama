import { afterAll, expect, test } from "bun:test";
import { existsSync, readlinkSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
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
  // A snapshot that is there stays as it is, with its timestamp refreshed.
  await writeFile(join(dir, "src", "main.ts"), "changed");
  const oldTime = new Date(Date.now() - 10 * 86_400_000);
  await utimes(dir, oldTime, oldTime);
  await snapshot(repo, first, env);
  expect(await readFile(join(dir, "src", "main.ts"), "utf8")).toBe("changed");
  expect((await lstat(dir)).mtimeMs).toBeGreaterThan(oldTime.getTime());
});

test("launchd-serve rolls current back on a failed exit, and leaves it alone on a clean stop", async () => {
  const wrapper = new URL("../../nix/launchd-serve.sh", import.meta.url)
    .pathname;
  const rollback = new URL("../../nix/rollback.sh", import.meta.url).pathname;
  const state = join(root, "launchd-state");
  const wenv = { ...env, AMA_STATE_DIR: state, AMA_ROLLBACK: rollback };
  const good = "a".repeat(40);
  const bad = "b".repeat(40);
  await mkdir(codeDir(wenv), { recursive: true });
  await movePointer(wenv, "last-good", good);
  await movePointer(wenv, "current", bad);

  // Clean stop via SIGTERM when the child handles SIGTERM and exits 0.
  const ready = join(root, "ready");
  const clean = Bun.spawn(
    [
      wrapper,
      "bash",
      "-c",
      `trap 'exit 0' TERM; : > "${ready}"; sleep 30 & wait $!`,
    ],
    { env: wenv, stdout: "ignore", stderr: "pipe" },
  );
  for (let i = 0; i < 200 && !existsSync(ready); i++) await Bun.sleep(10);
  expect(existsSync(ready)).toBe(true);
  clean.kill("SIGTERM");
  expect(await clean.exited).toBe(0);
  expect(readPointer(wenv, "current")).toBe(bad);

  // Clean stop via SIGTERM when the child dies from the forwarded SIGTERM.
  const ready2 = join(root, "ready2");
  const termChild = Bun.spawn(
    [wrapper, "bash", "-c", `: > "${ready2}"; exec sleep 30`],
    { env: wenv, stdout: "ignore", stderr: "pipe" },
  );
  for (let i = 0; i < 200 && !existsSync(ready2); i++) await Bun.sleep(10);
  expect(existsSync(ready2)).toBe(true);
  termChild.kill("SIGTERM");
  expect(await termChild.exited).toBe(143);
  expect(readPointer(wenv, "current")).toBe(bad);

  // Stop via SIGTERM when the child exits non-zero during stop rolls back.
  const ready3 = join(root, "ready3");
  const failOnTerm = Bun.spawn(
    [
      wrapper,
      "bash",
      "-c",
      `trap 'exit 1' TERM; : > "${ready3}"; sleep 30 & wait $!`,
    ],
    { env: wenv, stdout: "ignore", stderr: "pipe" },
  );
  for (let i = 0; i < 200 && !existsSync(ready3); i++) await Bun.sleep(10);
  expect(existsSync(ready3)).toBe(true);
  failOnTerm.kill("SIGTERM");
  expect(await failOnTerm.exited).toBe(1);
  expect(readPointer(wenv, "current")).toBe(good);
  await movePointer(wenv, "current", bad);

  // Non-zero exit rolls current back to last-good.
  const failed = Bun.spawn([wrapper, "bash", "-c", "exit 1"], {
    env: wenv,
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await failed.exited).toBe(1);
  expect(await new Response(failed.stderr).text()).toContain(
    `ended with exit-code on ${bad}, so it goes back to ${good}`,
  );
  expect(readPointer(wenv, "current")).toBe(good);

  // Child killed by SIGKILL rolls current back to last-good.
  await movePointer(wenv, "current", bad);
  const killed = Bun.spawn([wrapper, "bash", "-c", "kill -KILL $$"], {
    env: wenv,
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await killed.exited).toBe(137);
  expect(await new Response(killed.stderr).text()).toContain(
    `ended with signal on ${bad}, so it goes back to ${good}`,
  );
  expect(readPointer(wenv, "current")).toBe(good);

  // Without last-good, a failed exit removes current so the package build runs.
  await movePointer(wenv, "last-good", null);
  await movePointer(wenv, "current", bad);
  const noGood = Bun.spawn([wrapper, "bash", "-c", "exit 1"], {
    env: wenv,
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await noGood.exited).toBe(1);
  expect(readPointer(wenv, "current")).toBeNull();
});
