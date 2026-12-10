import { expect, test } from "bun:test";
import {
  buildSearchRegex,
  DEFAULT_SEARCH_LIMIT,
  EXPORT_LINE_CHARS,
  PREVIEW_SNIPPETS,
  parseSearchQuery,
  previewSnippetIndices,
  type SearchQuery,
  type SearchResultJson,
  type SearchSnippetKind,
  searchExportText,
  searchQueryParams,
  searchRegexError,
} from "./search.ts";

const parse = (query: string) => parseSearchQuery(new URLSearchParams(query));

const error = (query: string): string => {
  const parsed = parse(query);
  if (parsed.ok) throw new Error(`"${query}" parsed`);
  return parsed.error;
};

test("a bare q takes every default", () => {
  expect(parse("q=deploy")).toEqual({
    ok: true,
    query: {
      q: "deploy",
      regex: false,
      word: false,
      case: "ignore",
      machine: "all",
      state: "all",
      harness: "all",
      limit: DEFAULT_SEARCH_LIMIT,
      excludeAgent: null,
    },
  });
});

test("q keeps its spaces, but must hold more than spaces", () => {
  const parsed = parse("q=%20two%20words%20");
  expect(parsed.ok && parsed.query.q).toBe(" two words ");
  expect(error("")).toContain("give q");
  expect(error("q=")).toContain("give q");
  expect(error("q=%20%20")).toContain("give q");
});

test("every parameter reads its value", () => {
  expect(
    parse(
      "q=a.b&regex=true&word=1&case=smart&machine=storm&state=closed&harness=codex&limit=100&exclude_agent=storm:x-1",
    ),
  ).toEqual({
    ok: true,
    query: {
      q: "a.b",
      regex: true,
      word: true,
      case: "smart",
      machine: "storm",
      state: "closed",
      harness: "codex",
      limit: 100,
      excludeAgent: "storm:x-1",
    },
  });
  const off = parse("q=x&regex=0&word=false&exclude_agent=&machine=");
  expect(off.ok && off.query).toMatchObject({
    regex: false,
    word: false,
    excludeAgent: null,
    machine: "all",
  });
});

test("bad values, unknown and repeated parameters fail together", () => {
  const message = error(
    "q=x&regex=yes&word=2&case=upper&state=gone&harness=vim&limit=0&search=y&q=z",
  );
  for (const part of [
    'regex must be 1, true, 0, or false, not "yes"',
    'word must be 1, true, 0, or false, not "2"',
    "case must be one of ignore, smart, sensitive",
    "state must be one of all, open, closed, outside",
    "harness must be one of all, claude, codex, pi, antigravity, grok",
    'limit must be a whole number from 1 to 100, not "0"',
    'unknown parameter "search"',
    'give "q" only once',
  ])
    expect(message).toContain(part);
  for (const limit of ["101", "1.5", "-1", "ten", ""])
    expect(error(`q=x&limit=${limit}`)).toContain("limit must be");
});

test("a regex that does not compile fails with the reason", () => {
  expect(error("q=a(b&regex=1")).toContain("q is no valid regex:");
  // The same text without regex is plain text.
  expect(parse("q=a(b").ok).toBe(true);
});

test("searchQueryParams writes only what differs from the defaults and parses back", () => {
  expect(searchQueryParams({ q: "x" }).toString()).toBe("q=x");
  expect(
    searchQueryParams({
      q: "x",
      regex: false,
      word: false,
      case: "ignore",
      machine: "all",
      state: "all",
      harness: "all",
      limit: DEFAULT_SEARCH_LIMIT,
      excludeAgent: null,
    }).toString(),
  ).toBe("q=x");
  const query: SearchQuery = {
    q: "a b&c",
    regex: true,
    word: true,
    case: "sensitive",
    machine: "agent-1",
    state: "outside",
    harness: "pi",
    limit: 7,
    excludeAgent: "storm:quiet-otter-k7m2x",
  };
  const params = searchQueryParams(query);
  expect(params.toString()).toBe(
    "q=a+b%26c&regex=1&word=1&case=sensitive&machine=agent-1&state=outside&harness=pi&limit=7&exclude_agent=storm%3Aquiet-otter-k7m2x",
  );
  expect(parseSearchQuery(params)).toEqual({ ok: true, query });
});

const regex = (q: string, more: Partial<SearchQuery> = {}) =>
  buildSearchRegex({
    q,
    regex: false,
    word: false,
    case: "ignore",
    ...more,
  });

const matches = (re: RegExp | null, text: string) =>
  [...text.matchAll(re ?? /$^/g)].map((m) => m[0]);

test("plain text matches literally, ignoring case by default", () => {
  const re = regex("a.b (c)");
  expect(re?.global).toBe(true);
  expect(matches(re, "A.B (C) axb (c) a.b (c)")).toEqual([
    "A.B (C)",
    "a.b (c)",
  ]);
  expect(matches(regex("[x]\\y*"), "[X]\\y*")).toEqual(["[X]\\y*"]);
});

test("regex reads the text as a pattern", () => {
  expect(matches(regex("fo+", { regex: true }), "f fo FOOO")).toEqual([
    "fo",
    "FOOO",
  ]);
  expect(
    matches(regex("\\p{Lu}", { regex: true, case: "sensitive" }), "aÄb"),
  ).toEqual(["Ä"]);
});

test("word matches whole words only, also around an alternation", () => {
  expect(matches(regex("cat", { word: true }), "cat concat cats Cat")).toEqual([
    "cat",
    "Cat",
  ]);
  expect(
    matches(regex("cat|dog", { regex: true, word: true }), "cat catdog dog"),
  ).toEqual(["cat", "dog"]);
});

test("word counts letters and digits beyond ASCII as word characters", () => {
  expect(
    matches(regex("über", { word: true }), "wir sprechen über das"),
  ).toEqual(["über"]);
  expect(
    matches(regex("zebra", { word: true }), "zebraä äzebra 2zebra"),
  ).toEqual([]);
  expect(matches(regex("zebra", { word: true }), "(zebra)-zebra")).toEqual([
    "zebra",
    "zebra",
  ]);
});

test("case: sensitive, and smart by a capital letter", () => {
  expect(matches(regex("Foo", { case: "sensitive" }), "foo Foo")).toEqual([
    "Foo",
  ]);
  expect(matches(regex("foo", { case: "smart" }), "foo Foo")).toEqual([
    "foo",
    "Foo",
  ]);
  expect(matches(regex("Foo", { case: "smart" }), "foo Foo")).toEqual(["Foo"]);
});

test("an empty text or a broken regex builds no regex", () => {
  expect(regex("")).toBeNull();
  expect(regex("a(", { regex: true })).toBeNull();
  expect(regex("a(")).not.toBeNull();
  expect(
    searchRegexError({ q: "a(", regex: true, word: false, case: "ignore" }),
  ).toStartWith("q is no valid regex:");
  expect(
    searchRegexError({ q: "a(", regex: false, word: false, case: "ignore" }),
  ).toBeNull();
});

test("previewSnippetIndices keeps all snippets that fit, in their order", () => {
  const kinds: SearchSnippetKind[] = ["tool", "thinking", "reply", "tool"];
  expect(previewSnippetIndices(kinds.map((kind) => ({ kind })))).toEqual([
    0, 1, 2, 3,
  ]);
  expect(previewSnippetIndices([])).toEqual([]);
});

test("previewSnippetIndices puts prompts and replies before thinking and tool runs", () => {
  // Newest first: tool results bury the older reply and prompt.
  const kinds: SearchSnippetKind[] = [
    "tool",
    "tool",
    "thinking",
    "tool",
    "tool",
    "tool",
    "reply",
    "tool",
    "prompt",
  ];
  const snippets = kinds.map((kind) => ({ kind }));
  expect(PREVIEW_SNIPPETS).toBe(5);
  expect(previewSnippetIndices(snippets)).toEqual([0, 1, 2, 6, 8]);
  expect(previewSnippetIndices(snippets, 2)).toEqual([6, 8]);
  expect(previewSnippetIndices(snippets, 1)).toEqual([6]);
});

test("searchExportText writes a grep buffer: a heading per session, a file:line: line per match, cut to EXPORT_LINE_CHARS", () => {
  const long = `${"x".repeat(1000)} needle ${"y".repeat(1000)}`;
  const session = (
    machine: string,
    snippets: SearchResultJson["snippets"],
  ): SearchResultJson => ({
    key: `${machine}:a`,
    machine,
    target: machine,
    state: "closed",
    agentId: "a",
    parentId: null,
    name: "fix\nthe build",
    harness: "claude",
    model: "opus",
    workspace: null,
    cwd: "/src",
    configDir: null,
    work: null,
    switched: null,
    closedAt: null,
    modifiedAt: "2026-12-10T07:00:00Z",
    address: null,
    amaLink: `ama:${machine}:a`,
    resumeCommand: null,
    matches: snippets.length,
    snippets,
  });
  const snippet = (text: string, file?: string, line?: number) => ({
    kind: "reply" as const,
    time: null,
    block: null,
    address: null,
    amaLink: null,
    text,
    ...(file ? { file, line } : {}),
  });
  const text = searchExportText(
    {
      q: "needle",
      regex: false,
      word: false,
      case: "ignore",
      machine: "all",
      state: "all",
      harness: "all",
    },
    [
      session("storm", [
        snippet("a needle\nhere", "/t/a.jsonl", 3),
        snippet("no file needle"),
      ]),
      session("agent-1", [snippet(long, "/t/b.jsonl", 12)]),
    ],
    (machine, file) => (machine === "storm" ? file : `/ssh:${machine}:${file}`),
    new Date("2026-12-10T07:00:00Z"),
  );
  const lines = text.split("\n");
  expect(lines[0]).toBe("-*- mode: grep -*-");
  expect(lines[1]).toStartWith(
    'ama search for "needle" (literal, case ignore, state all, harness all, all machines) at 2026-12-10',
  );
  expect(lines).toContain(
    "fix the build · storm · claude opus · closed · /src · 2 matches · ama:storm:a",
  );
  expect(lines).toContain("/t/a.jsonl:3:reply a needle here");
  expect(lines).toContain("  reply no file needle");
  const far = lines.find((l) => l.startsWith("/ssh:agent-1:/t/b.jsonl:12:"));
  // The text starts a little before the match, and stops at the cap.
  expect(far?.slice("/ssh:agent-1:/t/b.jsonl:12:".length)).toHaveLength(
    EXPORT_LINE_CHARS,
  );
  expect(far).toContain("needle");
  expect(far).toEndWith("…");
  // No text of a transcript stands after the last form feed, where Emacs reads local variables.
  expect(text.slice(text.lastIndexOf("\f"))).toBe(
    "\f\n3 matches in 2 sessions\n",
  );
});
