import { expect, test } from "bun:test";
import { isAtBottom, scrolledDown, scrollPlace } from "./scroll-follow.ts";

test("scrollPlace clamps non-overflowing elements to max 0", () => {
  expect(
    scrollPlace({ scrollTop: 0, scrollHeight: 400, clientHeight: 600 }),
  ).toEqual({ top: 0, max: 0 });
  expect(
    scrollPlace({ scrollTop: 5903, scrollHeight: 6556, clientHeight: 633 }),
  ).toEqual({ top: 5903, max: 5923 });
});

test("isAtBottom matches the 40 px bottom threshold", () => {
  expect(isAtBottom({ top: 5923, max: 5923 })).toBe(true);
  expect(isAtBottom({ top: 5883, max: 5923 })).toBe(true);
  expect(isAtBottom({ top: 5882, max: 5923 })).toBe(false);
});

test("small and multi-frame smooth upward scrolls do not count as scrolling down", () => {
  // Single small wheel (-20 px) stays inside the 40 px margin.
  const bottom = { top: 5923, max: 5923 };
  const smallUp = { top: 5903, max: 5923 };
  expect(isAtBottom(smallUp)).toBe(true);
  expect(scrolledDown(bottom, smallUp)).toBe(false);

  // Smooth wheel animation (-120 px across multiple frames).
  const frame1 = { top: 5911, max: 5923 };
  const frame2 = { top: 5890, max: 5923 };
  const frame3 = { top: 5840, max: 5923 };
  const frame4 = { top: 5803, max: 5923 };
  expect(scrolledDown(bottom, frame1)).toBe(false);
  expect(scrolledDown(frame1, frame2)).toBe(false);
  expect(scrolledDown(frame2, frame3)).toBe(false);
  expect(scrolledDown(frame3, frame4)).toBe(false);
});

test("downward scrolls toward the bottom return true", () => {
  expect(scrolledDown({ top: 5903, max: 5923 }, { top: 5923, max: 5923 })).toBe(
    true,
  );
  expect(scrolledDown({ top: 5903, max: 5923 }, { top: 5904, max: 5923 })).toBe(
    true,
  );
  // Downward scroll while content below also grew slightly.
  expect(scrolledDown({ top: 560, max: 2000 }, { top: 600, max: 2020 })).toBe(
    true,
  );
  // No movement does not count as scrolling down.
  expect(scrolledDown({ top: 5923, max: 5923 }, { top: 5923, max: 5923 })).toBe(
    false,
  );
});

test("CSS scroll anchoring and older-page prepends do not count as scrolling down", () => {
  // Content above grew by 200 px; scroll anchoring shifted top by +200 px.
  expect(scrolledDown({ top: 5903, max: 5923 }, { top: 6103, max: 6123 })).toBe(
    false,
  );
  // Sub-pixel rounding difference (< 1 px) during scroll anchoring.
  expect(
    scrolledDown({ top: 5903, max: 5923 }, { top: 6103.6, max: 6123 }),
  ).toBe(false);
});

test("browser clamp when content shrinks does not count as scrolling down", () => {
  // Content below shrank by 50 px, clamping scrollTop down to the new bottom.
  expect(scrolledDown({ top: 5903, max: 5923 }, { top: 5873, max: 5873 })).toBe(
    false,
  );
});
