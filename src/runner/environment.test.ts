import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessSetup } from "./environment.ts";
import { fakeTools, type Tools } from "./fixtures/tools.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-env-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true });
});

async function setup(tools: Tools, unitEnv: Record<string, string> = {}) {
  const bin = await fakeTools(dir, tools);
  const lines: string[] = [];
  const result = await harnessSetup({
    cwd: dir,
    unitEnv: { PATH: bin, ...unitEnv },
    profile: {
      name: "fake",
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

test("a command that is not in the unit's PATH fails", async () => {
  await expect(
    harnessSetup({
      cwd: dir,
      unitEnv: { PATH: dir },
      profile: { name: "claude", command: "claude", args: [], env: {} },
      agentEnv: {},
      log: () => {},
    }),
  ).rejects.toThrow("claude is not in the PATH");
});
