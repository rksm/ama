import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { parseOrg } from "../shared/org.ts";
import {
  projectFiles,
  projectKey,
  projectPath,
  remoteKey,
  startList,
} from "./project.ts";

test("a remote's key is its host and path, without user, port, and .git", () => {
  for (const url of [
    "git@github.com:rksm/all-my-agents.git",
    "https://github.com/rksm/all-my-agents.git",
    "ssh://git@github.com:22/rksm/all-my-agents.git",
    "https://github.com/rksm/all-my-agents/",
  ])
    expect(remoteKey(url)).toBe("github.com/rksm/all-my-agents");
  expect(remoteKey("/srv/git/tidepool.git")).toBe("/srv/git/tidepool");
  expect(remoteKey("file:///srv/git/tidepool.git")).toBe("/srv/git/tidepool");
});

test("a project's file is under agents/, with a _ before each part that starts with a dot (O11)", () => {
  expect(projectPath("github.com/acme/tidepool")).toBe(
    "agents/github.com/acme/tidepool/ama.org",
  );
  expect(projectPath("github.com/rksm/.emacs.d")).toBe(
    "agents/github.com/rksm/_.emacs.d/ama.org",
  );
  expect(projectPath("/home/sample/../x/.cfg")).toBe(
    "agents/home/sample/_../x/_.cfg/ama.org",
  );
});

test("the list at the start names the project's files and titles, with a cap", () => {
  const key = "github.com/acme/tidepool";
  const notes = new Map([
    [
      "a.org",
      parseOrg(
        `#+ama_project: ${key}\n* TODO Relay plan :relay:\n** Token\n* Findings\n`,
      ),
    ],
    ["b.org", parseOrg("#+ama_project: other\n* Not this one\n")],
    [
      "c.org",
      parseOrg(
        `#+ama_project: ${key}\n${Array.from({ length: 40 }, (_, i) => `* Note ${i}\n`).join("")}`,
      ),
    ],
  ]);
  expect(projectFiles(notes, key)).toEqual(["a.org", "c.org"]);
  const list = startList(notes, key).split("\n");
  expect(list.slice(0, 6)).toEqual([
    `The notes of your project ${key}, as of your start (\`ama notes list\` shows them as they are now):`,
    "a.org:",
    "- Relay plan",
    "  - Token",
    "- Findings",
    "c.org:",
  ]);
  expect(list.filter((line) => line.includes("- "))).toHaveLength(30);
  expect(list.at(-1)).toBe("… and 13 more.");
  expect(startList(notes, "github.com/acme/none")).toBe("");
});

test("a project's key is the remote, else the main repo's path for each worktree, else the folder", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-project-")));
  try {
    const repo = join(dir, "repo");
    const git = (cwd: string, ...args: string[]) =>
      $`git -C ${cwd} ${args}`.env(process.env).quiet();
    await $`git init -q -b main ${repo}`.env(process.env).quiet();
    await git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
    await git(repo, "worktree", "add", "-q", join(dir, "tree"));
    expect(await projectKey(join(repo))).toBe(repo);
    expect(await projectKey(join(dir, "tree"))).toBe(repo);
    await git(
      repo,
      "remote",
      "add",
      "origin",
      "git@github.com:acme/tidepool.git",
    );
    expect(await projectKey(join(dir, "tree"))).toBe(
      "github.com/acme/tidepool",
    );
    expect(await projectKey(dir)).toBe(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
