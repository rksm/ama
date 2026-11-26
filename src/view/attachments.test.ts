import { expect, test } from "bun:test";
import { quoteText } from "../page/quote.ts";
import {
  isImage,
  numberAttachments,
  placeAttachments,
  placeholderNumbers,
  splitPlaceholders,
  withoutPlaceholder,
} from "./attachments.ts";

const PNG = "data:image/png;base64,iVBO";
const PDF = "data:application/pdf;base64,JVBE";

test("a text splits at its placeholders of both kinds, and starts and ends with text", () => {
  expect(splitPlaceholders("See [Image #2] and [File #10]")).toEqual([
    "See ",
    { kind: "Image", n: 2 },
    " and ",
    { kind: "File", n: 10 },
    "",
  ]);
  expect(splitPlaceholders("[File #1]")).toEqual([
    "",
    { kind: "File", n: 1 },
    "",
  ]);
  // Only a number that reads back as written: no leading zero, six digits.
  const odd = "[Image] [File #x] [Image #007] [File #0] [Image #1234567]";
  expect(splitPlaceholders(odd)).toEqual([odd]);
  expect(placeholderNumbers("[Image #3] then [File #1] [Image #3]")).toEqual([
    3, 1, 3,
  ]);
});

test("a quote's placeholders stay text, and the draft's own still name its attachments", () => {
  const quote = quoteText({
    source: "a",
    link: "ama:a",
    what: "prompt",
    text: "Look at [Image #1] and [File #2]",
  });
  // The draft's own images after the quote, also one in a fence of its own.
  const draft = `${quote}Like this: [Image #1]\n\n\`\`\`\n[Image #2]\n\`\`\`\n`;
  expect(placeholderNumbers(draft)).toEqual([1, 2]);
  const other = "data:image/png;base64,AAAA";
  expect(
    placeAttachments(
      draft,
      new Map([
        [1, { n: 1, url: PNG }],
        [2, { n: 2, url: other }],
      ]),
    ),
  ).toEqual({ text: draft, images: [PNG, other], files: [] });
  expect(splitPlaceholders(quote)).toEqual([quote]);
});

test("an attachment is an image by its data URL's type", () => {
  expect(isImage(PNG)).toBe(true);
  expect(isImage("data:image/svg+xml;base64,PHN2")).toBe(false);
  expect(isImage(PDF)).toBe(false);
});

test("a prompt sends the attachments that its placeholders name, numbered per kind in their order", () => {
  const attachments = new Map([
    [2, { n: 2, url: PNG }],
    [5, { n: 5, url: PDF, name: "report.pdf" }],
    [7, { n: 7, url: PNG }],
  ]);
  expect(
    placeAttachments(
      "See [File #5], [Image #7], then [Image #2].",
      attachments,
    ),
  ).toEqual({
    text: "See [File #1], [Image #1], then [Image #2].",
    images: [PNG, PNG],
    files: [{ name: "report.pdf", url: PDF }],
  });
  // A placeholder of no attachment stays, and the kind follows the data.
  expect(placeAttachments("[Image #9] [File #2]", attachments)).toEqual({
    text: "[Image #9] [Image #1]",
    images: [PNG],
    files: [],
  });
});

test("removing an attachment takes each of its placeholders out, with the space after it", () => {
  expect(withoutPlaceholder("See [Image #1] and [File #2] here", 1)).toBe(
    "See and [File #2] here",
  );
  expect(withoutPlaceholder("[File #2] a [File #2]", 2)).toBe("a ");
  expect(withoutPlaceholder("[Image #12]", 1)).toBe("[Image #12]");
});

test("a prompt back in a draft numbers its attachments from the first free number, per kind in the order of its marks", () => {
  // Claude Code numbers images across its session.
  expect(
    numberAttachments(
      "[Image #4] fix [File #1] and [Image #5]",
      ["a", "b"],
      [{ name: "r.pdf", url: "c" }],
      3,
    ),
  ).toEqual({
    text: "[Image #3] fix [File #4] and [Image #5]",
    attachments: [
      { n: 3, url: "a" },
      { n: 4, url: "c", name: "r.pdf" },
      { n: 5, url: "b" },
    ],
  });
  // One without a mark goes in front, and a mark without one goes.
  expect(numberAttachments("fix it", ["a"], [], 1).text).toBe(
    "[Image #1] fix it",
  );
  expect(
    numberAttachments("[Image #1] [Image #2] fix", ["a"], [], 5).text,
  ).toBe("[Image #5]  fix");
  expect(numberAttachments("[File #3] fix", [], [], 1)).toEqual({
    text: " fix",
    attachments: [],
  });
});
