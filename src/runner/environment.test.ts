import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowWorktreeEnvrc,
  harnessSetup,
  isGitWorktree,
} from "./environment.ts";
import { fakeTools, type Tools } from "./fixtures/tools.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-env-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true });
});

async function setup(
  tools: Tools,
  unitEnv: Record<string, string> = {},
  name = "fake",
) {
  const bin = await fakeTools(dir, tools);
  const lines: string[] = [];
  const result = await harnessSetup({
    cwd: dir,
    unitEnv: { PATH: bin, ...unitEnv },
    harness:
      name === "routine"
        ? "claude"
        : name === "routine-codex"
          ? "codex"
          : "fake",
    profile: {
      name,
      command: "direnv",
      args: [],
      env: { FROM: "profile" },
    },
    agentEnv: { AMA_AGENT: "a1" },
    log: (line) => lines.push(line),
  });
  return { ...result, lines, bin };
}

test("an allowed .envrc comes between the unit's and the profile's variables", async () => {
  const { command, env, lines, bin } = await setup(
    {
      envrc: {
        allowed: 0,
        exported: {
          PATH: `/devshell/bin:${dir}/bin`,
          FROM: "envrc",
          ENVRC: "yes",
          GONE: null,
        },
      },
    },
    { GONE: "unit", KEPT: "unit", HERDR_PANE_ID: "p1", CLAUDECODE: "1" },
  );
  // The command comes from the unit's PATH, not the dev shell's.
  expect(command).toBe(join(bin, "direnv"));
  expect(env).toEqual({
    PATH: `/devshell/bin:${dir}/bin`,
    KEPT: "unit",
    FROM: "profile",
    ENVRC: "yes",
    AMA_AGENT: "a1",
  });
  expect(lines).toEqual(["direnv: direnv: loading .envrc"]);
});

test("a denied .envrc and a folder without one leave direnv out", async () => {
  const denied = await setup({ envrc: { allowed: 2, exported: { X: "1" } } });
  expect(denied.env.X).toBeUndefined();
  expect(denied.lines[0]).toContain("is denied");
  const none = await setup({});
  expect(none.env).toEqual({
    PATH: none.bin,
    FROM: "profile",
    AMA_AGENT: "a1",
  });
});

test("an .envrc that is not allowed fails with the reason", async () => {
  await expect(setup({ envrc: { allowed: 1 } })).rejects.toThrow(
    "the folder's .envrc is not allowed: run direnv allow",
  );
});

test("the routine runs' lean profiles each get a bare config folder in ama's state folder", async () => {
  const state = join(dir, "state");
  const { env } = await setup({}, { AMA_STATE_DIR: state }, "routine");
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(state, "routine-claude"));
  expect(await readdir(join(state, "routine-claude"))).toEqual([]);
  const codex = await setup({}, { AMA_STATE_DIR: state }, "routine-codex");
  expect(codex.env.CODEX_HOME).toBe(join(state, "routine-codex"));
  expect(codex.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(await readdir(join(state, "routine-codex"))).toEqual([]);
});

test("a command that is not in the unit's PATH fails", async () => {
  await expect(
    harnessSetup({
      cwd: dir,
      unitEnv: { PATH: dir },
      harness: "claude",
      profile: { name: "claude", command: "claude", args: [], env: {} },
      agentEnv: {},
      log: () => {},
    }),
  ).rejects.toThrow("claude is not in the PATH");
});

test("isGitWorktree distinguishes linked worktrees from main repos and submodules", async () => {
  const wt = join(dir, "wt");
  const wtSub = join(wt, "nested", "sub");
  await mkdir(wtSub, { recursive: true });
  await writeFile(
    join(wt, ".git"),
    "gitdir: /repo/.git/worktrees/my-feature\n",
  );
  expect(await isGitWorktree(wt)).toBe(true);
  expect(await isGitWorktree(wtSub)).toBe(true);

  const main = join(dir, "main");
  await mkdir(join(main, ".git"), { recursive: true });
  expect(await isGitWorktree(main)).toBe(false);

  const sub = join(dir, "submodule");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
  expect(await isGitWorktree(sub)).toBe(false);

  const plain = join(dir, "plain");
  await mkdir(plain, { recursive: true });
  expect(await isGitWorktree(plain)).toBe(false);
});

test("allowWorktreeEnvrc allows unallowed .envrc in a git worktree but skips non-worktrees and denied files", async () => {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const callsLog = join(dir, "direnv-calls");
  const direnvScript = join(bin, "direnv");
  await writeFile(
    direnvScript,
    `#!/bin/sh
if [ "$1" = "status" ]; then
  printf '{"state":{"foundRC":{"path":"%s","allowed":%s}}}\\n' "$FAKE_RC_PATH" "$FAKE_ALLOWED"
  exit 0
fi
printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}
`,
  );
  await chmod(direnvScript, 0o755);

  const wt = join(dir, "repo.branch");
  await mkdir(wt, { recursive: true });
  await writeFile(join(wt, ".git"), "gitdir: /repo/.git/worktrees/branch\n");
  const wtRc = join(wt, ".envrc");
  await writeFile(wtRc, "use flake\n");

  // Unallowed (1) in a worktree -> runs `direnv allow`.
  expect(
    await allowWorktreeEnvrc(wt, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_RC_PATH: wtRc,
      FAKE_ALLOWED: "1",
    }),
  ).toBe(true);
  expect((await readFile(callsLog, "utf8")).trim()).toBe(`allow ${wtRc}`);

  // Explicitly denied (2) in a worktree -> never overrides deny.
  expect(
    await allowWorktreeEnvrc(wt, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_RC_PATH: wtRc,
      FAKE_ALLOWED: "2",
    }),
  ).toBe(false);

  // Unallowed (1) in a normal repo (.git dir, not a worktree) -> skipped.
  const main = join(dir, "repo");
  await mkdir(join(main, ".git"), { recursive: true });
  const mainRc = join(main, ".envrc");
  await writeFile(mainRc, "use flake\n");
  expect(
    await allowWorktreeEnvrc(main, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_RC_PATH: mainRc,
      FAKE_ALLOWED: "1",
    }),
  ).toBe(false);
});
