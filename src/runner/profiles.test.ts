import { expect, test } from "bun:test";
import { switchedMode } from "./profiles.ts";

test("a harness switch keeps plan where the next harness has it, and else takes the next profile's mode", () => {
  expect(switchedMode("codex", "plan", "full-access")).toBe("plan");
  expect(switchedMode("claude", "plan", "bypassPermissions")).toBe("plan");
  expect(switchedMode("pi", "plan", null)).toBeNull();
  expect(switchedMode("codex", "default", "full-access")).toBe("full-access");
});
