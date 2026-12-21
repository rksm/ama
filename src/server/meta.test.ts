import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import type { MachineClient, Target } from "./machine.ts";
import { nextName, removeMetaWorktree, startMetaAgent } from "./meta.ts";
import { agentOf } from "./records.ts";
import { Store } from "./state.ts";

let dir: string;
let env: Record<string, string>;

beforeEach(() => {
  // Real, since git names the folders as $PWD has them, and macOS's /tmp is a link.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-meta-test-")));
  env = { PATH: process.env.PATH ?? "" };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Git's settings of the scratch repos' own. */
const GIT_IDENTITY = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

test("a meta agent starts on the named machine, in a worktree of the repo under that machine's home", async () => {
  // A stand-in for another machine: its own home folder, where the repo
  // sits at meta-repo's place under this machine's home.
  const remoteHome = join(dir, "home");
  const name = `ama-meta-test-${process.pid}`;
  const repo = join(remoteHome, "projects", name);
  mkdirSync(repo, { recursive: true });
  const gitEnv = { ...env, ...GIT_IDENTITY };
  const git = (cwd: string, ...args: string[]) =>
    Bun.$`git ${args}`.cwd(cwd).env(gitEnv).quiet().text();
  await git(repo, "init", "--quiet", "--initial-branch=main");
  await git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
  await git(repo, "branch", "live");
  const targets: Target[] = [
    { id: "local", label: "airy", session: "s1", ssh: null },
    {
      id: "storm",
      label: "storm",
      session: "s2",
      ssh: ["env", `HOME=${remoteHome}`],
    },
  ];
  const store = new Store(targets);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      metaRepo: join(homedir(), "projects", name),
      profiles: {
        meta: {
          harness: "claude",
          command: "claude",
          args: [],
          env: {},
          permissionMode: null,
        },
      },
    },
    null,
  );
  const starts: { args: string[]; stdin: string }[] = [];
  const client: MachineClient = {
    call: async () => ({ ok: true }),
    run: async (args, stdin) => {
      const text = typeof stdin === "string" ? stdin : "";
      starts.push({ args, stdin: text });
      if (args[0] === "agent") {
        const { id, workspace, folder } = JSON.parse(text);
        store.applySnapshot("storm", {
          workspaces: [
            { id: workspace, label: "ama meta", number: 1, folder: repo },
          ],
          agents: [
            agentOf(
              record({
                id,
                cwd: folder,
                workspace: { id: workspace, name: "ama meta", folder: repo },
              }),
            ),
          ],
        });
      }
      return "";
    },
    stream: () => ({ stop: () => {} }),
    stop: () => {},
  };
  const machines = new Map([["storm", client]]);
  const post = (body: object) =>
    startMetaAgent(
      new Request("http://127.0.0.1/api/meta-agents", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { timeout: () => {} },
      store,
      targets,
      machines,
    );

  expect(
    (await post({ id: "m1", workspaceId: "w1", machine: "nope" })).status,
  ).toBe(404);
  const res = await post({ id: "m1", workspaceId: "w1", machine: "storm" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    workspace: "w1",
    agentId: "m1",
    conversation: "/agents/storm/m1",
  });
  const folder = `${repo}.meta-m1`;
  expect((await git(folder, "branch", "--show-current")).trim()).toBe(
    "meta-m1",
  );
  expect(JSON.parse(starts[0]?.stdin ?? "{}")).toMatchObject({
    name: "ama meta",
    folder: repo,
  });
  expect(JSON.parse(starts[1]?.stdin ?? "{}")).toMatchObject({
    id: "m1",
    folder,
  });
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
  const gitEnv = { ...env, ...GIT_IDENTITY };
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
