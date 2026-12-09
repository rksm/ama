import { expect, test } from "bun:test";
import {
  routineConfigDir,
  switchedMode,
  withRoutineProfile,
} from "./profiles.ts";

test("a harness switch keeps plan where the next harness has it, and else takes the next profile's mode", () => {
  expect(switchedMode("codex", "plan", "full-access")).toBe("plan");
  expect(switchedMode("claude", "plan", "bypassPermissions")).toBe("plan");
  expect(switchedMode("pi", "plan", null)).toBeNull();
  expect(switchedMode("codex", "default", "full-access")).toBe("full-access");
});

test("each lean profile of the routines gets a bare config folder in ama's state folder, unless it names one", () => {
  const environment = { AMA_STATE_DIR: "/state" };
  const lean = { name: "routine", env: {} };
  expect(routineConfigDir("claude", lean, environment)).toEqual({
    variable: "CLAUDE_CONFIG_DIR",
    dir: "/state/routine-claude",
  });
  const codex = { name: "routine-codex", env: {} };
  expect(routineConfigDir("codex", codex, environment)).toEqual({
    variable: "CODEX_HOME",
    dir: "/state/routine-codex",
  });
  const own = { name: "routine", env: { CLAUDE_CONFIG_DIR: "/mine" } };
  expect(routineConfigDir("claude", own, environment)).toBeNull();
  // A profile of the name in config.yaml may run another harness.
  expect(routineConfigDir("codex", lean, environment)).toBeNull();
  expect(routineConfigDir("claude", codex, environment)).toBeNull();
  for (const name of ["claude", "constructor"])
    expect(
      routineConfigDir("claude", { name, env: {} }, environment),
    ).toBeNull();
});

test("every machine has the lean profiles, and config.yaml's profiles go over them", () => {
  const profiles = withRoutineProfile({});
  // Claude Code's asks, since its run does without a question only what
  // its routine allows. Codex takes no such rules, and asks nothing.
  expect(profiles.routine).toMatchObject({
    harness: "claude",
    permissionMode: "default",
  });
  expect(profiles["routine-codex"]).toMatchObject({
    harness: "codex",
    command: "codex",
    permissionMode: "full-access",
  });
  const own = {
    harness: "claude" as const,
    command: "my-claude",
    args: [],
    env: {},
    permissionMode: null,
  };
  expect(withRoutineProfile({ routine: own }).routine).toBe(own);
});
