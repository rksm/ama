import { expect, test } from "bun:test";
import {
  numberImages,
  placeholderNumbers,
  placeImages,
  splitPlaceholders,
  withoutPlaceholder,
} from "./images.ts";

test("a text splits at its placeholders, and starts and ends with text", () => {
  expect(splitPlaceholders("See [Image #2] and [Image #10]")).toEqual([
    "See ",
    2,
    " and ",
    10,
    "",
  ]);
  expect(splitPlaceholders("[Image #1]")).toEqual(["", 1, ""]);
  expect(splitPlaceholders("no images, [Image] or [Image #x]")).toEqual([
    "no images, [Image] or [Image #x]",
  ]);
  // Only a number that reads back as written: no leading zero, six digits.
  const odd = "[Image #007] [Image #0] [Image #1234567]";
  expect(splitPlaceholders(odd)).toEqual([odd]);
  expect(placeholderNumbers("[Image #3] then [Image #1] [Image #3]")).toEqual([
    3, 1, 3,
  ]);
});

test("a prompt sends the images that its placeholders name, numbered in their order", () => {
  const images = new Map([
    [2, "data:b"],
    [5, "data:e"],
  ]);
  expect(placeImages("See [Image #5], then [Image #2].", images)).toEqual({
    text: "See [Image #1], then [Image #2].",
    images: ["data:e", "data:b"],
  });
  // A placeholder of no image stays, and the same image twice goes twice.
  expect(placeImages("[Image #7] [Image #2] [Image #2]", images)).toEqual({
    text: "[Image #7] [Image #1] [Image #2]",
    images: ["data:b", "data:b"],
  });
  expect(placeImages("just text", images)).toEqual({
    text: "just text",
    images: [],
  });
});

test("removing an image takes each of its placeholders out, with the space after it", () => {
  expect(withoutPlaceholder("See [Image #1] and [Image #2] here", 1)).toBe(
    "See and [Image #2] here",
  );
  expect(withoutPlaceholder("[Image #2] a [Image #2]", 2)).toBe("a ");
  expect(withoutPlaceholder("[Image #12]", 1)).toBe("[Image #12]");
});

test("a prompt back in a draft numbers its images from the first free number, in the order of its marks", () => {
  // Claude Code numbers across its session.
  expect(numberImages("[Image #4] fix [Image #5]", ["a", "b"], 3)).toEqual({
    text: "[Image #3] fix [Image #4]",
    images: [
      { n: 3, url: "a" },
      { n: 4, url: "b" },
    ],
  });
  // An image without a mark goes in front, and a mark without an image goes.
  expect(numberImages("fix it", ["a"], 1).text).toBe("[Image #1] fix it");
  expect(numberImages("[Image #1] [Image #2] fix", ["a"], 5).text).toBe(
    "[Image #5]  fix",
  );
  expect(numberImages("[Image #3] fix", [], 1)).toEqual({
    text: " fix",
    images: [],
  });
});
