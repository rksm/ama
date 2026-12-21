import { expect, test } from "bun:test";
import { parseAnsi } from "./ansi.ts";

test("plain text stays one span, without carriage returns", () => {
  expect(parseAnsi("one\r\ntwo\r\n")).toEqual([
    { text: "one\ntwo\n", css: "" },
  ]);
});

test("SGR sequences style the text until a reset", () => {
  expect(
    parseAnsi("\x1b[1;31mred\x1b[0m plain \x1b[2;3;4mquiet\x1b[m"),
  ).toEqual([
    { text: "red", css: "color: var(--ansi-1); font-weight: bold" },
    { text: " plain ", css: "" },
    {
      text: "quiet",
      css: "opacity: 0.6; font-style: italic; text-decoration: underline",
    },
  ]);
});

test("base colors follow the theme, bright ones too", () => {
  expect(parseAnsi("\x1b[37;100ma\x1b[97;40mb")).toEqual([
    { text: "a", css: "color: var(--ansi-7); background: var(--ansi-8)" },
    { text: "b", css: "color: var(--ansi-15); background: var(--ansi-0)" },
  ]);
});

test("256 colors and true colors become RGB values", () => {
  expect(
    parseAnsi(
      "\x1b[38;5;1ma\x1b[38;5;33mb\x1b[38;5;244mc\x1b[38;2;10;200;10;48;2;1;2;3md",
    ),
  ).toEqual([
    { text: "a", css: "color: var(--ansi-1)" },
    { text: "b", css: "color: rgb(0, 135, 255)" },
    { text: "c", css: "color: rgb(128, 128, 128)" },
    { text: "d", css: "color: rgb(10, 200, 10); background: rgb(1, 2, 3)" },
  ]);
});

test("codes 22 to 29, 39, and 49 turn single attributes off", () => {
  const styled = "\x1b[1;3;4;7;9;31;42m";
  expect(
    parseAnsi(`${styled}a\x1b[22;23;24;27;29mb\x1b[39mc\x1b[49md`),
  ).toEqual([
    {
      text: "a",
      css: "color: var(--ansi-2); background: var(--ansi-1); font-weight: bold; font-style: italic; text-decoration: underline line-through",
    },
    { text: "b", css: "color: var(--ansi-1); background: var(--ansi-2)" },
    { text: "c", css: "background: var(--ansi-2)" },
    { text: "d", css: "" },
  ]);
});

test("inverse swaps the colors, and the default ones too", () => {
  expect(parseAnsi("\x1b[7ma\x1b[31mb")).toEqual([
    { text: "a", css: "color: var(--ansi-bg); background: var(--ansi-fg)" },
    { text: "b", css: "color: var(--ansi-bg); background: var(--ansi-1)" },
  ]);
});

test("other escape sequences and control characters go", () => {
  const text =
    "\x1b[2J\x1b[?25l\x1b]0;title\x07\x1b]8;;https://x.test\x1b\\link\x1b]8;;\x1b\\\x1b=a\x07b\x1b[38:2::1:2:3mc";
  expect(parseAnsi(text)).toEqual([{ text: "linkabc", css: "" }]);
});

test("a bad color leaves the pen as it was", () => {
  expect(parseAnsi("\x1b[38;5;300ma\x1b[38;2;1mb\x1b[38m\x1b[1mc")).toEqual([
    { text: "ab", css: "" },
    { text: "c", css: "font-weight: bold" },
  ]);
});

test("text that looks like HTML stays text", () => {
  expect(parseAnsi("\x1b[31m<b>&amp;</b>")).toEqual([
    { text: "<b>&amp;</b>", css: "color: var(--ansi-1)" },
  ]);
});
