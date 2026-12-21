import { expect, test } from "bun:test";
import { transposeWords } from "./transpose.ts";

/** Applies transposeWords to text marked with | at point (and optionally ^ at mark). */
function run(marked: string, arg = 1): string {
  let point = -1;
  let mark: number | undefined;
  let value = "";
  for (const ch of marked) {
    if (ch === "|") point = value.length;
    else if (ch === "^") mark = value.length;
    else value += ch;
  }
  if (point === -1) throw new Error(`missing | in ${JSON.stringify(marked)}`);
  const res = transposeWords(value, point, arg, mark);
  if (typeof res === "string") return `ERR: ${res}`;
  const after = value.slice(0, res.from) + res.text + value.slice(res.to);
  if (res.mark === undefined)
    return `${after.slice(0, res.point)}|${after.slice(res.point)}`;
  if (res.point <= res.mark) {
    return (
      after.slice(0, res.point) +
      "|" +
      after.slice(res.point, res.mark) +
      "^" +
      after.slice(res.mark)
    );
  }
  return (
    after.slice(0, res.mark) +
    "^" +
    after.slice(res.mark, res.point) +
    "|" +
    after.slice(res.point)
  );
}

test("swaps words around point and leaves point after them, preserving separators", () => {
  expect(run("foo| bar")).toBe("bar foo|");
  expect(run("foo |bar")).toBe("bar foo|");
  expect(run("foo |  bar")).toBe("bar   foo|");
  expect(run("foo|, bar!")).toBe("bar, foo|!");
  expect(run("foo, |bar!")).toBe("bar, foo|!");
  expect(run("foo---|bar")).toBe("bar---foo|");
  expect(run("foo-bar| baz")).toBe("foo-baz bar|");
  expect(run("foo-|bar baz")).toBe("bar-foo| baz");
  expect(run("foo_bar baz".replace("_", "_|"))).toBe("bar_foo| baz");
  expect(run("foo|\nbar")).toBe("bar\nfoo|");
  expect(run("foo|\n\nbar")).toBe("bar\n\nfoo|");
  expect(run("foo\n|\nbar")).toBe("bar\n\nfoo|");
  expect(run("123| 456")).toBe("456 123|");
  expect(run("über| café")).toBe("café über|");
});

test("mid-word point swaps that word with the next word, matching Emacs", () => {
  expect(run("f|oo bar")).toBe("bar foo|");
  expect(run("fo|o bar")).toBe("bar foo|");
  expect(run("|foo bar")).toBe("bar foo|");
  expect(run("foo b|ar baz")).toBe("foo baz bar|");
  expect(run("foo ba|r baz")).toBe("foo baz bar|");
  expect(run("foo |bar baz")).toBe("bar foo| baz");
  expect(run("foo bar| baz")).toBe("foo baz bar|");
});

test("leading non-word characters before the first word follow Emacs transpose-subr", () => {
  expect(run("|  foo bar")).toBe("bar   foo|");
  expect(run(" | foo bar")).toBe("bar   foo|");
  expect(run("|...foo bar")).toBe("bar ...foo|");
  expect(run("...|foo bar")).toBe("bar ...foo|");
});

test("errors when there are not two words to transpose, and is a no-op on empty text", () => {
  const err = "ERR: Don't have two things to transpose";
  expect(run("foo b|ar")).toBe(err);
  expect(run("foo bar|")).toBe(err);
  expect(run("foo bar|   ")).toBe(err);
  expect(run("foo bar   |")).toBe(err);
  expect(run("f|oo")).toBe(err);
  expect(run("|foo")).toBe(err);
  expect(run("foo|")).toBe(err);
  expect(run("foo|   ")).toBe(err);
  expect(run("|   foo")).toBe(err);
  expect(run(" |  ")).toBe(err);
  expect(run("|")).toBe("|");
});

test("positive prefix arg drags the word forward past N words", () => {
  expect(run("one| two three four", 2)).toBe("two three one| four");
  expect(run("o|ne two three four", 2)).toBe("two three one| four");
  expect(run("|one two three four", 2)).toBe("two three one| four");
  expect(run("one| two three four", 3)).toBe("two three four one|");
  expect(run("one| two three   ", 2)).toBe("two three one|   ");
  expect(run("one|, two; three! four", 2)).toBe("two; three, one|! four");
  expect(run("one| two three four", 5)).toBe(
    "ERR: Don't have two things to transpose",
  );
  expect(run("one| two three   ", 3)).toBe(
    "ERR: Don't have two things to transpose",
  );
});

test("negative prefix arg drags the word backward past |N| words", () => {
  expect(run("one two three| four", -1)).toBe("one three| two four");
  expect(run("one two th|ree four", -1)).toBe("one three| two four");
  expect(run("one two three |four", -1)).toBe("one three| two four");
  expect(run("one two three four|", -1)).toBe("one two four| three");
  expect(run("one two three four|", -2)).toBe("one four| two three");
  expect(run("one two three| four", -2)).toBe("three| one two four");
  expect(run("one two| three four", -1)).toBe("two| one three four");
  expect(run("  foo bar|  ", -1)).toBe("  bar| foo  ");
  expect(run("  foo bar  |", -1)).toBe("  bar| foo  ");
  expect(run("   one two three|", -2)).toBe("   three| one two");
  expect(run("one, two; three|! four", -2)).toBe("three|; one, two! four");
  expect(run("one| two three four", -1)).toBe(
    "ERR: Don't have two things to transpose",
  );
  expect(run("foo |bar baz", -1)).toBe(
    "ERR: Don't have two things to transpose",
  );
  expect(run("   one two three|", -3)).toBe(
    "ERR: Don't have two things to transpose",
  );
});

test("zero prefix arg swaps words at point and mark and exchanges them", () => {
  expect(run("o|ne two three f^our", 0)).toBe("^four two three one|");
  expect(run("one| two three ^four", 0)).toBe("one^ four three |two");
  expect(run("o^ne two three f|our", 0)).toBe("|four two three one^");
  expect(run("|one two three four^", 0)).toBe("^four two three one|");
  expect(run("|alpha beta gamma ^delta", 0)).toBe("^delta beta gamma |alpha");
  expect(run("al|pha beta gamma de^lta", 0)).toBe("^delta beta gamma alpha|");
  expect(run("alpha| beta ^gamma delta", 0)).toBe("alpha^ gamma |beta delta");
  expect(run("alpha^ beta |gamma delta", 0)).toBe("alpha| gamma ^beta delta");
  expect(run("one| two ^three", 0)).toBe("one^ three |two");
  expect(run("one^ two |three", 0)).toBe("one| three ^two");
  expect(run("o|n^e two", 0)).toBe("ERR: Don't have two things to transpose");
  expect(run("o|ne two", 0)).toBe("ERR: No mark set");
});
