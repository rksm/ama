import { expect, test } from "bun:test";
import { tickOfLaunchd, tickOfSystemd } from "./units";

const unit = "ama-routine-tick.service";

/** `systemctl --user show --timestamp=unix -p …` of the timer and the tick's unit, as storm prints it. */
const show = (timer: string, service: string) =>
  `LoadState=${timer}\nActiveState=active\nResult=success\n\n${service}\n`;

test("tickOfSystemd reads the timer's and the last tick's state", () => {
  expect(
    tickOfSystemd(
      unit,
      show(
        "loaded",
        "LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStartTimestamp=@1796605164\nExecMainStatus=0",
      ),
    ),
  ).toEqual({ unit, active: true, lastAt: 1796605164000, lastResult: "ok" });
  expect(
    tickOfSystemd(
      unit,
      show(
        "loaded",
        "LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainStartTimestamp=@1796605164\nExecMainStatus=1",
      ),
    )?.lastResult,
  ).toBe("exit 1");
  expect(
    tickOfSystemd(
      unit,
      show(
        "loaded",
        "LoadState=loaded\nActiveState=activating\nResult=success\nExecMainStartTimestamp=@1796605164\nExecMainStatus=0",
      ),
    )?.lastResult,
  ).toBe("running");
  // Before the first tick: no start time, so no result.
  expect(
    tickOfSystemd(
      unit,
      show(
        "loaded",
        "LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStartTimestamp=\nExecMainStatus=0",
      ),
    ),
  ).toEqual({ unit, active: true, lastAt: null, lastResult: null });
  // No timer on this machine: not set up.
  expect(
    tickOfSystemd(
      unit,
      show(
        "not-found",
        "LoadState=not-found\nActiveState=inactive\nResult=success\nExecMainStartTimestamp=\nExecMainStatus=0",
      ),
    ),
  ).toBeNull();
});

test("tickOfLaunchd reads the last exit code and a running tick", () => {
  const print = (body: string) =>
    `gui/501/org.nix-community.home.ama-routine-tick = {\n\tactive count = 0\n${body}}\n`;
  expect(tickOfLaunchd(unit, print("\tstate = not running\n"))).toEqual({
    unit,
    active: true,
    lastAt: null,
    lastResult: null,
  });
  expect(
    tickOfLaunchd(unit, print("\tstate = not running\n\tlast exit code = 0\n"))
      .lastResult,
  ).toBe("ok");
  expect(
    tickOfLaunchd(unit, print("\tstate = not running\n\tlast exit code = 1\n"))
      .lastResult,
  ).toBe("exit 1");
  expect(
    tickOfLaunchd(unit, print("\tstate = running\n\tlast exit code = 0\n"))
      .lastResult,
  ).toBe("running");
});
