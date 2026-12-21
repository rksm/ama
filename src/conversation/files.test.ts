import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFiles } from "./files.ts";

let home: string;
// The machine, as the SSH prefix of runScript: here, with its own home folder.
let machine: string[];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "files-test-"));
  machine = ["env", `HOME=${home}`];
  await mkdir(join(home, "org"));
  await mkdir(join(home, "repo/src"), { recursive: true });
  await writeFile(join(home, "org/private.org"), "");
  await writeFile(join(home, "repo/WIP.org"), "");
  await writeFile(join(home, "repo/src/postgres.rs"), "");
  await writeFile(join(home, "it's here.md"), "");
  await writeFile(join(home, "repo/2026-11-06.md"), "");
});

afterAll(() => rm(home, { recursive: true, force: true }));

test("finds absolute, home, and relative paths, as full paths in order", async () => {
  const repo = join(home, "repo");
  const files = await findFiles(
    [
      "src/postgres.rs",
      `${home}/it's here.md`,
      "~/org/private.org",
      "WIP.org",
      "missing.md",
      "src",
      "../repo/WIP.org",
    ],
    repo,
    machine,
  );
  expect(files).toEqual([
    join(repo, "src/postgres.rs"),
    join(home, "it's here.md"),
    join(home, "org/private.org"),
    join(repo, "WIP.org"),
  ]);
});

test("drops a line, a file URL's scheme, or an Org search option, and ignores relative paths without a directory", async () => {
  const repo = join(home, "repo");
  expect(
    await findFiles(
      [
        "src/postgres.rs:42",
        "WIP.org:3:7",
        "src/postgres.rs#L10-L12",
        "src/postgres.rs:12-30",
        "WIP.org#L3C2",
        "WIP.org#L10C1-L12C4",
        "WIP.org::*A heading: with a colon",
        "2026-11-06.md",
      ],
      repo,
      machine,
    ),
  ).toEqual([
    join(repo, "src/postgres.rs"),
    join(repo, "WIP.org"),
    join(repo, "2026-11-06.md"),
  ]);
  expect(
    await findFiles(
      [`file://${repo}/WIP.org`, "WIP.org", "a\nb"],
      null,
      machine,
    ),
  ).toEqual([join(repo, "WIP.org")]);
  expect(await findFiles([], repo, machine)).toEqual([]);
});

test("counts a relative path from the folders that the other paths name", async () => {
  const review = join(home, "docs/plans/review");
  await mkdir(join(review, "notes"), { recursive: true });
  await mkdir(join(home, "docs/plans/e2ee"));
  await writeFile(join(review, "report.html"), "");
  await writeFile(join(review, "notes/pr-1.org"), "");
  await writeFile(join(home, "repo/pr-1.org"), "");
  // As a reply names them: a folder in ~, a path from its parent's parent,
  // and then a folder and a file next to that path's file.
  const said = [
    "~/docs/plans/e2ee",
    "plans/review/report.html",
    "notes/",
    "pr-1.org",
  ];
  expect(await findFiles(said, join(home, "elsewhere"), machine)).toEqual([
    join(review, "report.html"),
    join(review, "notes/pr-1.org"),
  ]);
  // The working directory comes first.
  expect(await findFiles(said, join(home, "repo"), machine)).toEqual([
    join(review, "report.html"),
    join(home, "repo/pr-1.org"),
  ]);
});

test("checks no path that a join leaves outside ~ or /", async () => {
  // Such a path could end the check script's here-document.
  expect(await findFiles(["../../END", "../x"], "~/repo", machine)).toEqual([]);
});
