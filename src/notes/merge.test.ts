import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeTexts } from "./merge.ts";

const BASE = "* Eviction\nEvict on the read path.\n\n* Replay\nIt sleeps.\n";

/** Runs `run` with these variables in the environment, and puts the old ones back. */
async function withEnv(
  env: Record<string, string>,
  run: () => Promise<void>,
): Promise<void> {
  const before = Object.keys(env).map((name) => [name, process.env[name]]);
  Object.assign(process.env, env);
  try {
    await run();
  } finally {
    for (const [name, value] of before as [string, string | undefined][]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Makes a repo in the folder `repo`, with `config` at the end of its config. */
async function initRepo(repo: string, config: string): Promise<void> {
  const init = Bun.spawn(["git", "init", "--quiet", repo], {
    env: { PATH: process.env.PATH, HOME: scratch },
  });
  expect(await init.exited).toBe(0);
  await writeFile(join(repo, ".git/config"), config, { flag: "a" });
}

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "ama-merge-test-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test("changes in different places both stay", async () => {
  const yours = BASE.replace("read path", "write path");
  const file = `${BASE}\n* An agent's note\nNew.\n`;
  expect(await mergeTexts(BASE, yours, file)).toEqual({
    text: "* Eviction\nEvict on the write path.\n\n* Replay\nIt sleeps.\n\n* An agent's note\nNew.\n",
    conflict: false,
  });
});

test("changes of the same lines stay both, between marks without the base", async () => {
  const yours = BASE.replace("read path", "write path, within 2 percent");
  const file = BASE.replace("read path", "write path, within 1 percent");
  expect(await mergeTexts(BASE, yours, file)).toEqual({
    text: [
      "* Eviction",
      "<<<<<<< yours",
      "Evict on the write path, within 2 percent.",
      "=======",
      "Evict on the write path, within 1 percent.",
      ">>>>>>> the file",
      "",
      "* Replay",
      "It sleeps.",
      "",
    ].join("\n"),
    conflict: true,
  });
});

test("texts that are the same merge into that text", async () => {
  const edit = BASE.replace("sleeps", "waits");
  const same = { conflict: false };
  expect(await mergeTexts(BASE, BASE, BASE)).toEqual({ ...same, text: BASE });
  // Only one side changed.
  expect(await mergeTexts(BASE, edit, BASE)).toEqual({ ...same, text: edit });
  expect(await mergeTexts(BASE, BASE, edit)).toEqual({ ...same, text: edit });
  // Both made the same change.
  expect(await mergeTexts(BASE, edit, edit)).toEqual({ ...same, text: edit });
  expect(await mergeTexts("", "", "")).toEqual({ ...same, text: "" });
});

test("an empty base", async () => {
  expect(await mergeTexts("", "* Mine\n", "")).toEqual({
    text: "* Mine\n",
    conflict: false,
  });
  expect(await mergeTexts("", "* Same\n", "* Same\n")).toEqual({
    text: "* Same\n",
    conflict: false,
  });
  expect(await mergeTexts("", "* Mine\n", "* Theirs\n")).toEqual({
    text: "<<<<<<< yours\n* Mine\n=======\n* Theirs\n>>>>>>> the file\n",
    conflict: true,
  });
});

test("a text without a newline at its end", async () => {
  // Changes in different places: the end stays as both have it.
  expect(
    await mergeTexts("a\nb\nc\nd\ne", "A\nb\nc\nd\ne", "a\nb\nc\nd\nE"),
  ).toEqual({ text: "A\nb\nc\nd\nE", conflict: false });
  // One side adds the newline.
  expect(await mergeTexts("a\nb\nc\nd", "a\nb\nc\nd\n", "A\nb\nc\nd")).toEqual({
    text: "A\nb\nc\nd\n",
    conflict: false,
  });
  // Both changed the last line: each mark still gets a line of its own.
  expect(await mergeTexts("a\nb", "a\nB1", "a\nB2")).toEqual({
    text: "a\n<<<<<<< yours\nB1\n=======\nB2\n>>>>>>> the file\n",
    conflict: true,
  });
});

test("lines that are no ASCII, and more conflicts than git's exit code counts", async () => {
  // 150 changed lines, each with five lines between it and the next, which
  // keep git from joining two conflicts into one.
  const lines = (word: string) =>
    Array.from({ length: 900 }, (_, i) =>
      i % 6 ? `· gleich ${i}` : `· ${word} ${i} äöü →`,
    ).join("\n");
  const merged = await mergeTexts(lines("alt"), lines("meins"), lines("deins"));
  expect(merged.conflict).toBe(true);
  expect(merged.text.match(/^<<<<<<< yours$/gm)).toHaveLength(150);
  expect(merged.text).toContain(
    "<<<<<<< yours\n· meins 894 äöü →\n=======\n· deins 894 äöü →\n>>>>>>> the file\n· gleich 895",
  );
});

test("a git config that asks for the marks with the base changes nothing", async () => {
  // As Robert's own config does: for the user, and in a repo that holds the
  // merge's temporary folder.
  const repo = join(scratch, "repo");
  const home = join(scratch, "home");
  const config = "[merge]\n\tconflictStyle = diff3\n";
  await mkdir(join(home, ".config/git"), { recursive: true });
  await initRepo(repo, config);
  await mkdir(join(repo, "tmp"));
  await writeFile(join(home, ".gitconfig"), config);
  await writeFile(join(home, ".config/git/config"), config);
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    TMPDIR: join(repo, "tmp"),
  };
  await withEnv(env, async () => {
    expect(await mergeTexts("a\nb\n", "a\nmine\n", "a\ntheirs\n")).toEqual({
      text: "a\n<<<<<<< yours\nmine\n=======\ntheirs\n>>>>>>> the file\n",
      conflict: true,
    });
  });
  // The repo stays as it was, and the merge's files are gone.
  expect(await readdir(join(repo, "tmp"))).toEqual([]);
  expect((await readdir(repo)).sort()).toEqual([".git", "tmp"]);
});

test("git's own variables do not reach git", async () => {
  // Each of them stops git: a repo and a user's config that do not parse,
  // and a count of settings without the settings.
  const repo = join(scratch, "repo");
  await initRepo(repo, "[merge\n");
  await writeFile(join(scratch, "config"), "[merge\n");
  const env = {
    GIT_DIR: join(repo, ".git"),
    GIT_WORK_TREE: repo,
    GIT_CONFIG_GLOBAL: join(scratch, "config"),
    GIT_CONFIG_COUNT: "1",
  };
  await withEnv(env, async () => {
    expect(await mergeTexts("a\n", "b\n", "a\n")).toEqual({
      text: "b\n",
      conflict: false,
    });
  });
});

test("a broken repo above the temporary folder does not stop the merge", async () => {
  await writeFile(join(scratch, ".git"), "gitdir: /nonexistent/repo\n");
  await mkdir(join(scratch, "tmp"));
  await withEnv({ TMPDIR: join(scratch, "tmp") }, async () => {
    expect(await mergeTexts("a\n", "b\n", "a\n")).toEqual({
      text: "b\n",
      conflict: false,
    });
  });
});

test("without git, the merge fails and says so", async () => {
  await withEnv({ PATH: scratch, TMPDIR: scratch }, async () => {
    await expect(mergeTexts("a\n", "b\n", "c\n")).rejects.toThrow(
      "the merge of an edit needs git, which is not on the PATH",
    );
  });
  expect(await readdir(scratch)).toEqual([]);
});

test("a merge that git cannot make fails with git's words, and leaves no file", async () => {
  // A stand-in for git that fails as git does.
  const bin = join(scratch, "bin");
  await mkdir(join(scratch, "tmp"));
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    "#!/bin/sh\necho 'fatal: made up' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  await withEnv(
    { PATH: `${bin}:${process.env.PATH}`, TMPDIR: join(scratch, "tmp") },
    async () => {
      await expect(mergeTexts("a\n", "b\n", "c\n")).rejects.toThrow(
        "git merge-file failed: fatal: made up",
      );
    },
  );
  expect(await readdir(join(scratch, "tmp"))).toEqual([]);
});
