// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a snippet writes its fields as ${1:default}

import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readSnippets,
  type Snippets,
  snippetsDir,
  watchSnippets,
} from "./snippets.ts";

test("the snippets' folder sits next to config.yaml", () => {
  expect(snippetsDir("/home/r/.config/herdr-dashboard/config.yaml")).toBe(
    "/home/r/.config/herdr-dashboard/snippets",
  );
});

test("the folder's files are the snippets, by name, without Emacs's side files and subfolders", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-snippets-"));
  try {
    await Bun.write(join(dir, "ship"), "Commit and push.\n");
    await Bun.write(join(dir, "rv"), "# name: Review\n# key: rv\n# --\n$1");
    await Bun.write(join(dir, "bad"), "# --\n${1:open");
    for (const side of ["rv~", "#rv#", ".hidden"])
      await Bun.write(join(dir, side), "side file");
    await Bun.write(join(dir, "group", "inner"), "in a subfolder");
    // A link that leads nowhere is no file. One that loops is a problem of
    // its own, and the other snippets load.
    await symlink(join(dir, "gone"), join(dir, "dangling"));
    await symlink(join(dir, "loop"), join(dir, "loop"));
    const { snippets, problems } = readSnippets(dir);
    expect(snippets.map((s) => [s.name, s.key])).toEqual([
      ["Review", "rv"],
      ["ship", null],
    ]);
    expect(problems).toEqual([
      `${join(dir, "bad")}: line 2: the default of \${1:…} has no end. The dashboard skips this snippet`,
      expect.stringMatching(/\/loop: ELOOP.*The dashboard skips this snippet$/),
    ]);
    expect(readSnippets(join(dir, "missing"))).toEqual({
      snippets: [],
      problems: [],
    });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("the watch reads the folder at once and again after each change", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-dashboard-snippets-"));
  const dir = join(root, "snippets");
  const seen: Snippets[] = [];
  const names = () => seen.at(-1)?.snippets.map((s) => s.name);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
  };
  const stop = watchSnippets(dir, (snippets) => seen.push(snippets), 20);
  try {
    // A missing folder holds no snippets.
    expect(seen).toEqual([{ snippets: [], problems: [] }]);

    await mkdir(dir);
    await Bun.write(join(dir, "one"), "first");
    await until(() => names()?.length === 1);
    expect(names()).toEqual(["one"]);

    // Editors save by writing a new file and renaming it over the old one.
    await Bun.write(join(dir, "one.tmp"), "# name: renamed\n# --\nsecond");
    await rename(join(dir, "one.tmp"), join(dir, "one"));
    await until(() => names()?.[0] === "renamed");
    expect(names()).toEqual(["renamed"]);

    await Bun.write(join(dir, "one"), "${1|a,|}");
    await until(() => seen.at(-1)?.problems.length === 1);
    expect(seen.at(-1)?.snippets).toEqual([]);

    // A file that becomes readable loads, though its text did not change.
    await Bun.write(join(dir, "one"), "locked");
    await chmod(join(dir, "one"), 0o000);
    await until(() => seen.at(-1)?.problems[0]?.includes("EACCES") ?? false);
    await chmod(join(dir, "one"), 0o644);
    await until(() => names()?.[0] === "one");
    expect(seen.at(-1)).toEqual({
      snippets: [{ name: "one", key: null, body: ["locked"] }],
      problems: [],
    });
    await Bun.write(join(dir, "one"), "${1|a,|}");
    await until(() => seen.at(-1)?.problems.length === 1);

    // Nothing changed, so nothing is read again.
    const reads = seen.length;
    await Bun.sleep(60);
    expect(seen.length).toBe(reads);

    await rm(join(dir, "one"));
    await until(() => seen.at(-1)?.problems.length === 0);
    expect(seen.at(-1)).toEqual({ snippets: [], problems: [] });
  } finally {
    stop();
    await rm(root, { recursive: true });
  }
});
