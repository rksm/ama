import { expect, test } from "bun:test";
import { routineConfigDir, switchedMode } from "./profiles.ts";

test("a harness switch keeps plan where the next harness has it, and else takes the next profile's mode", () => {
  expect(switchedMode("codex", "plan", "full-access")).toBe("plan");
  expect(switchedMode("claude", "plan", "bypassPermissions")).toBe("plan");
  expect(switchedMode("pi", "plan", null)).toBeNull();
  expect(switchedMode("codex", "default", "full-access")).toBe("full-access");
});

test("the routine profile gets a bare config folder in ama's state folder, unless it names one", () => {
  const environment = { AMA_STATE_DIR: "/state" };
  const lean = { name: "routine", env: {} };
  expect(routineConfigDir("claude", lean, environment)).toBe(
    "/state/routine-claude",
  );
  const own = { name: "routine", env: { CLAUDE_CONFIG_DIR: "/mine" } };
  expect(routineConfigDir("claude", own, environment)).toBeNull();
  expect(routineConfigDir("codex", lean, environment)).toBeNull();
  const other = { name: "claude", env: {} };
  expect(routineConfigDir("claude", other, environment)).toBeNull();
});
