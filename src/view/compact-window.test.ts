import { expect, test } from "bun:test";
import {
  autocompactCommand,
  autocompactWindow,
  contextWithin,
} from "./compact-window.ts";

test("a window becomes /autocompact with plain tokens", () => {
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
    error: "the window takes at least 100k tokens",
  });
  expect("error" in autocompactCommand("big")).toBe(true);
  expect("error" in autocompactCommand("")).toBe(true);
});

test("an adapter reads the window of an /autocompact prompt, and only of one", () => {
  expect(autocompactWindow("/autocompact 300000")).toBe(300_000);
  expect(autocompactWindow(" /autocompact auto\n")).toBe(null);
  expect(autocompactWindow("/autocompactx 3")).toBeUndefined();
  expect(autocompactWindow("please /autocompact 300k")).toBeUndefined();
  expect(() => autocompactWindow("/autocompact")).toThrow("in tokens");
  expect(() => autocompactWindow("/autocompact 5")).toThrow("at least 100k");
});

test("the page's window is the compact window when that is smaller", () => {
  const context = { tokens: 50_000, window: 258_000 };
  expect(contextWithin(context, 200_000)).toEqual({
    tokens: 50_000,
    window: 200_000,
  });
  expect(contextWithin(context, 400_000)).toBe(context);
  expect(contextWithin(context, null)).toBe(context);
  expect(contextWithin(null, 200_000)).toBe(null);
});
