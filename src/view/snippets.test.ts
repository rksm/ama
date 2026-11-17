// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a snippet writes its fields as ${1:default}

import { expect, test } from "bun:test";
import {
  expand,
  keyBefore,
  parseSnippet,
  resize,
  type Snippet,
  snippetNameProblem,
  snippetTemplate,
  tabOrder,
  trackEdit,
} from "./snippets.ts";

const body = (text: string) => parseSnippet("file", text).body;
const place = (n: number, text = "", more = {}) => ({
  n,
  text,
  mirror: false,
  choices: null,
  ...more,
});

test("a file's header gives the name and the key", () => {
  const snippet = parseSnippet(
    "rf",
    "# -*- mode: snippet -*-\n# name: review and fix\n# key: rf\n# group: ignored\n# --\nRun /review-and-fix.\n",
  );
  expect(snippet).toEqual({
    name: "review and fix",
    file: "rf",
    key: "rf",
    body: ["Run /review-and-fix."],
  });
});

test("a file without a header is all body, named after the file", () => {
  expect(parseSnippet("ship", "Commit and push.\n\n")).toEqual({
    name: "ship",
    file: "ship",
    key: null,
    body: ["Commit and push.\n"],
  });
});

test("a key with a space is an error that names its line", () => {
  expect(() => parseSnippet("f", "# name: n\n# key: a b\n# --\nx")).toThrow(
    'line 2: the key "a b" holds a space',
  );
});

test("a file with a byte order mark and CRLF line ends parses as one without", () => {
  expect(
    parseSnippet("f", "\uFEFF# key: rv\r\n# --\r\nReview ${1:x}\r\nnow\r\n"),
  ).toEqual({
    name: "f",
    file: "f",
    key: "rv",
    body: ["Review ", place(1, "x"), "\nnow"],
  });
});

test("the body holds fields, defaults, values, and the exit", () => {
  expect(
    body("Review ${1:the diff} with ${2|codex,claude|}.\n$3 ${4}$0"),
  ).toEqual([
    "Review ",
    place(1, "the diff"),
    " with ",
    place(2, "codex", { choices: ["codex", "claude"] }),
    ".\n",
    place(3),
    " ",
    place(4),
    place(0),
  ]);
});

test("a number that comes again mirrors the place with the default", () => {
  expect(body("$1 and ${1:x} and $1")).toEqual([
    place(1, "x", { mirror: true }),
    " and ",
    place(1, "x"),
    " and ",
    place(1, "x", { mirror: true }),
  ]);
});

test("backticks, lone dollar signs, and shell variables are plain text", () => {
  expect(body("Run `ls $HOME` for ${USER}, 5$")).toEqual([
    "Run `ls $HOME` for ${USER}, 5$",
  ]);
});

test("a backslash escapes what would start or end a place", () => {
  expect(body("\\$1 \\\\ ${1:a\\}b\\$2} ${2|a\\,b,c\\|d|} \\n")).toEqual([
    "$1 \\ ",
    place(1, "a}b$2"),
    " ",
    place(2, "a,b", { choices: ["a,b", "c|d"] }),
    " \\n",
  ]);
});

test("a broken body names the problem and its line in the file", () => {
  const problem = (text: string) => {
    try {
      parseSnippet("f", `# key: k\n# --\nfirst\n${text}`);
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };
  expect(problem("${1:in ${2:this file}}")).toBe(
    "line 4: the default of ${1:…} cannot hold another field. Write \\$ for a dollar sign",
  );
  expect(problem("${1:open")).toContain(
    "line 4: the default of ${1:…} has no end",
  );
  // A place without its end names the line where it starts.
  expect(problem("${1:open\nmore\ntext")).toContain("line 4: the default");
  expect(problem("ok\n${1|a,b}\nmore")).toContain(
    "line 5: the values of ${1|…|} has no end",
  );
  expect(problem("${1|a,|}")).toContain("needs values");
  expect(problem("${1|a|b}")).toContain("must end with |}");
  expect(problem("${1 x}")).toContain("must go on with");
  expect(problem("${1:a}\n${1:b}")).toBe("line 5: field 1 has two defaults");
  expect(problem("$0 $0")).toContain("$0 is where the cursor ends");
  expect(problem("${0:x}")).toContain("$0 is where the cursor ends");
});

const snippet: Snippet = parseSnippet("f", "a ${2:two} b ${1:one} c $2$0 d");

test("expand gives the text and the stops at their places", () => {
  const { text, stops } = expand(snippet, 10);
  expect(text).toBe("a two b one c two d");
  expect(stops.map((s) => [s.n, s.start, s.end, s.mirror])).toEqual([
    [2, 12, 15, false],
    [1, 18, 21, false],
    [2, 24, 27, true],
    [0, 27, 27, false],
  ]);
  expect(stops.map((s) => text.slice(s.start - 10, s.end - 10))).toEqual([
    "two",
    "one",
    "two",
    "",
  ]);
});

test("without $0, the exit is the end of the snippet", () => {
  const { stops } = expand(parseSnippet("f", "do $1 now"), 0);
  expect(stops.at(-1)).toEqual({
    n: 0,
    start: 7,
    end: 7,
    mirror: false,
    choices: null,
  });
});

test("TAB goes through the fields by number, then to the exit", () => {
  expect(tabOrder(expand(snippet, 0).stops)).toEqual([1, 0, 3]);
});

test("an edit in a field resizes it and moves the stops after it", () => {
  const { stops } = expand(snippet, 0);
  // "two" at 2..5 becomes "twelve".
  expect(trackEdit(stops, 0, 3, 5, 3)).toBe(0);
  expect(stops.map((s) => [s.start, s.end])).toEqual([
    [2, 8],
    [11, 14],
    [17, 20],
    [20, 20],
  ]);
  // The mirror follows by resize.
  resize(stops, 2, 3);
  expect(stops.map((s) => [s.start, s.end])).toEqual([
    [2, 8],
    [11, 14],
    [17, 23],
    [23, 23],
  ]);
});

test("an edit outside the fields, or in a mirror, ends the snippet", () => {
  const { stops } = expand(snippet, 0);
  expect(trackEdit(stops, 0, 0, 1, 1)).toBe(-1);
  expect(trackEdit(stops, 0, 15, 15, 1)).toBe(-1);
  expect(trackEdit(stops, 0, 4, 9, -2)).toBe(-1);
});

test("an edit in another field than the current one finds that field", () => {
  const { stops } = expand(snippet, 0);
  expect(trackEdit(stops, 0, 9, 9, 1)).toBe(1);
});

test("empty fields at one place: the current one takes the typed text", () => {
  const { stops } = expand(parseSnippet("f", "$1$2"), 0);
  expect(trackEdit(stops, 1, 0, 0, 1)).toBe(1);
  expect(stops.map((s) => [s.n, s.start, s.end])).toEqual([
    [1, 0, 0],
    [2, 0, 1],
    [0, 1, 1],
  ]);
});

test("the key is the text before the cursor back to a space", () => {
  expect(keyBefore("please rv", 9)).toBe("rv");
  expect(keyBefore("please (rv", 10)).toBe("(rv");
  expect(keyBefore(";fix", 4)).toBe(";fix");
  expect(keyBefore("line\n/fix more", 9)).toBe("/fix");
  expect(keyBefore("rv ", 3)).toBe("");
});

test("a new snippet's file gives the text as it is, or the exit without text", () => {
  const text = "Pay $5 to `$USER`, ${1:not a field}, C:\\dir \\$ \\n";
  expect(parseSnippet("f", snippetTemplate("My name", text))).toEqual({
    name: "My name",
    file: "f",
    key: null,
    body: [text],
  });
  expect(snippetTemplate("n", "")).toBe(
    "# -*- mode: snippet -*-\n# name: n\n# key: \n# --\n$0\n",
  );
});

test("a snippet's name is a file name that the folder reads", () => {
  expect(snippetNameProblem("Review and fix")).toBeNull();
  for (const bad of ["", "a/b", "two\nlines", ".hidden", "#auto#", "backup~"])
    expect(snippetNameProblem(bad)).not.toBeNull();
  expect(snippetNameProblem("x".repeat(101))).toContain("100");
});
