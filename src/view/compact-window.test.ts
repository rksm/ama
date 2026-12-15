import { expect, test } from "bun:test";
import { autocompactCommand } from "./compact-window.ts";

test("a window becomes Claude's /autocompact with plain tokens", () => {
  expect(autocompactCommand("auto")).toEqual({ command: "/autocompact auto" });
  expect(autocompactCommand(" 300k ")).toEqual({
    command: "/autocompact 300000",
  });
  expect(autocompactCommand("1.5M")).toEqual({
    command: "/autocompact 1500000",
  });
  expect(autocompactCommand("250_000")).toEqual({
    command: "/autocompact 250000",
  });
  expect(autocompactCommand("50k")).toEqual({
    error: "Claude takes a window of at least 100k tokens",
  });
  expect("error" in autocompactCommand("big")).toBe(true);
  expect("error" in autocompactCommand("")).toBe(true);
});
