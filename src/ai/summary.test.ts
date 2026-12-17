import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTeamDigest, isTeamMilestone } from "../view/team-digest.ts";
import {
  type AgentSummary,
  agentPrompt,
  askModel,
  checkAgentSummary,
  checkWorkspaceLine,
  codexTokens,
  DEFAULT_CODEX,
  DEFAULT_SUMMARY_PROMPT,
  summarizeAgent,
  summarizeWorkspace,
  type WorkerInput,
} from "./summary.ts";

const summary: AgentSummary = {
  work: "Add a dark mode",
  status: "needs_you",
  next: "Merge the PR.",
  links: [{ label: "PR #7", url: "https://github.com/example/app/pull/7" }],
  files: [],
  labels: [],
};
const input = "Agent:\nOpened https://github.com/example/app/pull/7.";

test("a valid summary passes, with trimmed text", () => {
  expect(
    checkAgentSummary(
      { ...summary, work: "  Add a dark mode\n", next: " Merge the PR. " },
      input,
    ),
  ).toEqual(summary);
});

test("output that does not match the schema throws", () => {
  for (const bad of [
    null,
    "text",
    { ...summary, status: "blocked" },
    { ...summary, work: 3 },
    { ...summary, next: undefined },
    { ...summary, work: "  " },
    { ...summary, next: "" },
    { ...summary, links: "none" },
  ]) {
    expect(() => checkAgentSummary(bad, input)).toThrow("does not match");
  }
});

test("only links whose URL appears in the input stay", () => {
  const links = [
    // No label: a later link to the same URL still counts.
    { label: "  ", url: "https://github.com/example/app/pull/7" },
    { label: "PR #7", url: "https://github.com/example/app/pull/7" },
    // Made up: not in the input.
    { label: "PR #8", url: "https://github.com/example/app/pull/8" },
    // Changed: the input has no trailing slash.
    { label: "PR #7", url: "https://github.com/example/app/pull/7/" },
    // Shortened: a different PR than the one in the input.
    { label: "PR #7", url: "https://github.com/example/app/pull/" },
    // A duplicate.
    { label: "again", url: "https://github.com/example/app/pull/7" },
    // Not a web link, even though the text appears in the input.
    { label: "Agent", url: "Agent" },
    // Broken items.
    { label: "no url" },
    null,
  ];
  expect(checkAgentSummary({ ...summary, links }, input).links).toEqual(
    summary.links,
  );
  const script = "javascript:alert(1)";
  expect(
    checkAgentSummary(
      { ...summary, links: [{ label: "x", url: script }] },
      `see ${script}`,
    ).links,
  ).toEqual([]);
});

test("a link must match a whole URL of the input", () => {
  const text =
    "See [PR #12](https://github.com/example/app/pull/12), **https://linear.app/x/issue/AB-34**, and https://github.com/example/app/pull/1234.";
  const links = [
    "https://github.com/example/app/pull/12",
    "https://linear.app/x/issue/AB-34",
    "https://github.com/example/app/pull/1234",
    "https://github.com/example/app/pull/123",
    "https://linear.app/x/issue/AB-3",
  ].map((url) => ({ label: "x", url }));
  expect(
    checkAgentSummary({ ...summary, links }, text).links.map((l) => l.url),
  ).toEqual(links.slice(0, 3).map((l) => l.url));
});

test("only files whose path appears in the input stay, as written", () => {
  const text =
    "Saved the draft to `/tmp/pr-6249-comment.md` and updated WIP.org.";
  const files = [
    " /tmp/pr-6249-comment.md ",
    "WIP.org",
    // Made up: not in the input.
    "~/.ssh/id_ed25519",
    // A duplicate, and broken items.
    "WIP.org",
    "",
    3,
    null,
  ];
  expect(checkAgentSummary({ ...summary, files }, text).files).toEqual([
    "/tmp/pr-6249-comment.md",
    "WIP.org",
  ]);
  // An answer without files, as when config.yaml turns them off.
  const { files: _, ...withoutFiles } = summary;
  expect(checkAgentSummary(withoutFiles, input).files).toEqual([]);
  // At most five.
  const six = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
  expect(
    checkAgentSummary({ ...summary, files: six }, six.join(" ")).files,
  ).toEqual(six.slice(0, 5));
});

test("a workspace line is a non-empty string", () => {
  expect(checkWorkspaceLine({ line: " Dark mode waits for a merge. " })).toBe(
    "Dark mode waits for a merge.",
  );
  for (const bad of [null, {}, { line: "  " }, { line: 1 }]) {
    expect(() => checkWorkspaceLine(bad)).toThrow("does not match");
  }
});

// The fake codex in fixtures/bin records how it was called, in a folder of
// this run: two runs side by side wrote and deleted one file in the repo.
// All test files share one process, so put back every variable these tests
// change.
const logDir = await mkdtemp(join(tmpdir(), "fake-codex-"));
const log = join(logDir, "codex.log");
afterAll(() => rm(logDir, { recursive: true, force: true }));
const changed = [
  "PATH",
  "FAKE_CODEX_LOG",
  "FAKE_CODEX_OUTPUT",
  "FAKE_CODEX_EXIT",
  "FAKE_CODEX_EVENT",
  "FAKE_CLAUDE_EXIT",
  "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH",
];
const saved = changed.map((name) => [name, process.env[name]] as const);
beforeEach(() => {
  process.env.PATH = `${join(import.meta.dir, "fixtures", "bin")}:${process.env.PATH}`;
  process.env.FAKE_CODEX_LOG = log;
  process.env.HERDR_PANE_ID = "w1:p1";
  process.env.HERDR_SOCKET_PATH = "/tmp/herdr.sock";
});
afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(log, { force: true });
});

test("summarizeAgent runs an isolated codex and checks its answer", async () => {
  process.env.FAKE_CODEX_OUTPUT = JSON.stringify(summary);
  const result = await summarizeAgent(
    {
      agent: {
        harness: "claude",
        id: "w1:p1",
        cwd: "/tmp/demo",
        status: "idle",
      },
      workspace: "demo",
      text: input,
      nameFiles: false,
      labels: [],
      instructions: DEFAULT_SUMMARY_PROMPT,
      ssh: null,
    },
    { ...DEFAULT_CODEX, effort: "none" },
  );
  expect(result).toEqual(summary);

  const calls = await Bun.file(log).text();
  expect(calls).toContain(
    'args: exec --ignore-user-config --ephemeral --skip-git-repo-check -s read-only -c approval_policy="never" -m gpt-6-luna -c model_reasoning_effort=none -c features.plugins=false -c features.skill_mcp_dependency_install=false -c features.tool_call_mcp_elicitation=false -c features.enable_mcp_apps=false -c features.shell_tool=false -c features.unified_exec=false -c features.view_image=false -c features.multi_agent=false -c features.image_generation=false --output-schema schema.json -o out.json --json\n',
  );
  expect(calls).not.toContain("HERDR_");
  expect(calls).toContain('"enum":["needs_you","in_progress","done"]');
  // Without files, Codex is not asked for them.
  expect(calls).not.toContain('"files"');
  expect(calls).not.toContain("- files:");
  expect(calls).toContain("Workspace: demo\n");
  expect(calls).toContain("State: idle\n");
  // Closed summaries have no numbered evidence, but use the same status rule.
  expect(calls).toContain(
    "A recommendation in a completed review alone needs no answer.",
  );
  expect(calls).toContain(input);
  // It ran in a temporary directory, removed afterwards.
  const cwd = calls.match(/^cwd: (.*)$/m)?.[1] ?? "";
  expect(cwd).toContain("ama-codex-");
  expect(existsSync(cwd)).toBe(false);
});

test("only new, cited findings advance history and a question keeps its own source", async () => {
  const prior = {
    summary,
    lastActivity: 100,
    stateChangeSeq: 1,
    ranAt: 120,
    runMs: 20,
    effort: "low",
  };
  const request = {
    agent: { id: "p", status: "working" },
    workspace: "workspace",
    text: "Agent:\nMay I merge?",
    nameFiles: false,
    instructions: DEFAULT_SUMMARY_PROMPT,
    labels: [],
    ssh: null,
    evidence: {
      previous: prior,
      messages: [
        { offset: 0, at: 80, block: "12.0.a", role: "assistant" as const },
      ],
      actions: [
        { at: 50, text: "Old activity" },
        { at: 140, text: "Test command failed", block: "15.1.b" },
      ],
      context: ["Waiting for CI"],
    },
  };
  const ask = (milestoneSource: number, questionSource = 1) => {
    process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
      ...summary,
      questionSource,
      milestone: "Tests\nfailed.",
      milestoneSource,
    });
    return summarizeAgent(request, DEFAULT_CODEX);
  };
  expect(await ask(2)).toMatchObject({
    questionBlock: "12.0.a",
    milestone: { block: "15.1.b", text: "Tests failed", at: 140 },
  });
  const calls = await Bun.file(log).text();
  expect(calls).toContain("headline of 4–9 words");
  expect(calls).toContain(
    "plain, simple language for someone who has not read the conversation",
  );
  expect(calls).toContain("[2 new] Test command failed");
  expect(calls).not.toContain("Old activity");
  expect((await ask(1)).milestone).toBeUndefined();
  const invalid = await ask(9, 2);
  expect(invalid.milestone).toBeUndefined();
  expect(invalid.questionBlock).toBeUndefined();
});

test("one outcome can join nonadjacent reports and new evidence, with no invented or reused sources", async () => {
  const progress = [
    { key: "#11.0.a", title: "Relay patch merged" },
    { key: "#9.0.b", title: "New layout shipped" },
    { key: "lab:agent#7.0.c", title: "Relay timeout isolated" },
  ];
  process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
    ...summary,
    milestone: "Relay restored",
    milestoneSource: 1,
    outcomes: [
      ["P2", "P6"],
      ["P2", "team"],
      ["P2", "P2"],
      ["lead", "P1", "P3"],
      ["P3", "P2"],
    ],
  });
  const result = await summarizeAgent(
    {
      agent: { id: "lead", status: "idle" },
      workspace: "one",
      text: "Agent: Relay restored",
      evidence: {
        previous: null,
        progress,
        messages: [{ role: "assistant", at: 5, block: "12.0.d", offset: 0 }],
        actions: [],
        context: [],
      },
      ssh: null,
      nameFiles: false,
      instructions: DEFAULT_SUMMARY_PROMPT,
      labels: [],
    },
    DEFAULT_CODEX,
  );
  expect(result.outcomes).toEqual([
    {
      title: "Relay patch merged",
      keys: ["#11.0.a", "lab:agent#7.0.c", "#12.0.d"],
    },
  ]);
  const prompt = await Bun.file(log).text();
  expect(prompt).toContain("P3 Relay timeout isolated");
  expect(prompt).not.toContain("lab:agent#7.0.c");
});

test("waiting on a handoff requires an in-progress summary and a real message, even on refresh", async () => {
  const request = {
    agent: { id: "p", status: "idle" },
    workspace: "one",
    text: "Agent:\nI handed off the migration to the database team.",
    nameFiles: false,
    instructions: DEFAULT_SUMMARY_PROMPT,
    labels: [],
    ssh: null,
    evidence: {
      previous: {
        summary,
        lastActivity: 100,
        stateChangeSeq: 1,
        ranAt: 120,
        runMs: 20,
        effort: "low",
      },
      messages: [
        { offset: 0, at: 80, block: "12.0.a", role: "assistant" as const },
      ],
      actions: [{ at: 140, text: "Test command returned", block: "15.1.b" }],
      context: [],
    },
  };
  const ask = async (waitSource: number, status = "in_progress") => {
    process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
      ...summary,
      status,
      waitingOn: " the database team ",
      waitSource,
    });
    return (await summarizeAgent(request, DEFAULT_CODEX)).waitingOn;
  };
  expect(await ask(1)).toEqual({
    text: "the database team",
    at: 80,
    block: "12.0.a",
  });
  expect(await ask(2)).toBeUndefined();
  expect(await ask(0)).toBeUndefined();
  expect(await ask(1, "needs_you")).toBeUndefined();
});

test("summarizeAgent asks for files and keeps those on the agent's machine, as full paths", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "summary-files-"));
  try {
    await writeFile(join(cwd, "WIP.org"), "");
    const text = "Agent:\nNotes are in WIP.org, the draft in draft.md.";
    process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
      ...summary,
      files: ["WIP.org", "draft.md"],
    });
    const result = await summarizeAgent(
      {
        agent: { harness: "claude", id: "w1:p1", cwd, status: "idle" },
        workspace: "demo",
        text,
        nameFiles: true,
        labels: [],
        instructions: DEFAULT_SUMMARY_PROMPT,
        ssh: null,
      },
      DEFAULT_CODEX,
    );
    // draft.md is not on the machine.
    expect(result.files).toEqual([join(cwd, "WIP.org")]);
    const calls = await Bun.file(log).text();
    expect(calls).toContain(
      '"required":["work","status","next","links","files"]',
    );
    expect(calls).toContain("- files: up to five files");

    // A failed check, as over a dropped SSH connection, keeps the summary.
    const failed = await summarizeAgent(
      {
        agent: { harness: "claude", id: "w1:p1", cwd, status: "idle" },
        workspace: "demo",
        text,
        nameFiles: true,
        labels: [],
        instructions: DEFAULT_SUMMARY_PROMPT,
        ssh: ["sh", "-c", "exit 255"],
      },
      DEFAULT_CODEX,
    );
    expect([failed.work, failed.files]).toEqual([summary.work, []]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("summarizeWorkspace sends the agent summaries, with the model and fast mode it gets", async () => {
  process.env.FAKE_CODEX_OUTPUT = '{"line":"Dark mode waits for a merge."}';
  const codex = {
    program: "codex",
    model: "gpt-x",
    effort: "low",
    fast: true,
  } as const;
  expect(await summarizeWorkspace("demo", [summary], codex)).toBe(
    "Dark mode waits for a merge.",
  );
  const calls = await Bun.file(log).text();
  expect(calls).toContain(
    "-m gpt-x -c model_reasoning_effort=low -c service_tier=fast -c features.plugins=false",
  );
  expect(calls).toContain('workspace "demo"');
  expect(calls).toContain("- [needs_you] Add a dark mode. Next: Merge the PR.");
});

test("a failed codex run throws with its error output", async () => {
  process.env.FAKE_CODEX_OUTPUT = "";
  process.env.FAKE_CODEX_EXIT = "3";
  const usage: unknown[] = [];
  await expect(
    summarizeWorkspace("demo", [summary], {
      ...DEFAULT_CODEX,
      onUsage: (use, failed) => usage.push({ use, failed }),
    }),
  ).rejects.toThrow("codex failed (exit 3): fake codex error");

  expect(usage).toEqual([
    {
      failed: true,
      use: {
        model: "gpt-6-luna",
        input: 400,
        cacheRead: 600,
        cacheWrite: 0,
        output: 5,
      },
    },
  ]);
  // The error event on stdout names the cause better than stderr does.
  process.env.FAKE_CODEX_EVENT =
    '{"type":"turn.failed","error":{"message":"stream disconnected"}}';
  await expect(
    summarizeWorkspace("demo", [summary], DEFAULT_CODEX),
  ).rejects.toThrow("codex failed (exit 3): stream disconnected");
});

test("summarizeWorkspace on claude runs claude -p with the schema, and counts the full model", async () => {
  process.env.FAKE_CODEX_OUTPUT = '{"line":"Dark mode waits for a merge."}';
  const uses: unknown[] = [];
  const run = {
    program: "claude",
    model: "haiku",
    effort: "low",
    fast: false,
    onUsage: (use: unknown, failed: boolean) => uses.push([use, failed]),
  } as const;
  expect(await summarizeWorkspace("demo", [summary], run)).toBe(
    "Dark mode waits for a merge.",
  );
  const calls = await Bun.file(log).text();
  expect(calls).toContain(
    "--tools  --model haiku --effort low --output-format json --json-schema {",
  );
  expect(calls).toContain("stdin: ");
  expect(uses).toEqual([
    [
      {
        model: "claude-haiku-5-5-20261101",
        input: 30,
        cacheRead: 4000,
        cacheWrite: 200,
        output: 5,
      },
      false,
    ],
  ]);
  process.env.FAKE_CLAUDE_EXIT = "1";
  await expect(summarizeWorkspace("demo", [summary], run)).rejects.toThrow(
    "claude failed (exit 1): fake claude error",
  );
  expect(uses.at(-1)).toEqual([null, true]);
});

test("askModel on codex returns the call's tokens, without the cached ones in input", async () => {
  process.env.FAKE_CODEX_OUTPUT = '{"label":"none"}';
  const { answer, use } = await askModel("Which?", {}, DEFAULT_CODEX);
  expect(answer).toEqual({ label: "none" });
  expect(use).toEqual({
    model: "gpt-6-luna",
    input: 400,
    cacheRead: 600,
    cacheWrite: 0,
    output: 5,
  });
  expect(codexTokens('{"type":"turn.completed"}')).toBeNull();
  expect(codexTokens('{"type":"thread.started"}\nnot json\n')).toBeNull();
});

test("Codex summaries count cache reads and writes once across turns", () => {
  const event = JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 1000,
      cached_input_tokens: 600,
      cache_write_input_tokens: 350,
      output_tokens: 5,
    },
  });
  expect(codexTokens([event, event].join("\n"))).toEqual({
    input: 100,
    cacheRead: 1200,
    cacheWrite: 700,
    output: 10,
  });
});

test("the prompt carries the first prompt", () => {
  const agent = { harness: "claude", id: "w1:p1", status: "idle" };
  const input = {
    agent,
    workspace: "GmbH Move",
    text: "User:\nBook the notary photo test.",
    nameFiles: true,
    labels: [],
    instructions: DEFAULT_SUMMARY_PROMPT,
  };
  const withFirst = agentPrompt({
    ...input,
    firstPrompt: "Move the GmbH seat to Berlin.",
  });
  expect(withFirst).toContain(
    "The session's first prompt:\n-----\nMove the GmbH seat to Berlin.\n-----",
  );
  // The first prompt comes before the recent messages.
  expect(withFirst.indexOf("Move the GmbH")).toBeLessThan(
    withFirst.indexOf("Book the notary"),
  );

  const without = agentPrompt({ ...input, firstPrompt: null });
  expect(without).not.toContain("first prompt:");
});

test("the instructions lead the prompt, and the files field follows them while open-files is on", () => {
  const input = {
    agent: { harness: "claude", id: "w1:p1", status: "idle" },
    workspace: "demo",
    text: "User:\nFix the build.",
    instructions: "Say what the agent does.\n\nFields:\n- work: the task.",
  };
  expect(agentPrompt({ ...input, nameFiles: true, labels: [] })).toStartWith(
    "Say what the agent does.\n\nFields:\n- work: the task.\n- files: up to five files",
  );
  expect(agentPrompt({ ...input, nameFiles: false, labels: [] })).toStartWith(
    "Say what the agent does.\n\nFields:\n- work: the task.\n\nState is",
  );
});

test("summarizeAgent asks for labels from a list and keeps only those", async () => {
  process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
    ...summary,
    labels: ["urgent", "made-up", "herdr"],
  });
  const result = await summarizeAgent(
    {
      agent: { harness: "claude", id: "w1:p1", status: "idle" },
      workspace: "demo",
      text: input,
      nameFiles: false,
      instructions: DEFAULT_SUMMARY_PROMPT,
      labels: ["herdr", "in-review", "urgent"],
      ssh: null,
    },
    DEFAULT_CODEX,
  );
  expect(result.labels).toEqual(["herdr", "urgent"]);
  const calls = await Bun.file(log).text();
  expect(calls).toContain('"enum":["herdr","in-review","urgent"]');
  expect(calls).toContain(
    "- labels: the labels from this list that clearly fit the work: herdr, in-review, urgent.",
  );
});

test("the prompt lists what still runs for the agent, which keeps an idle agent in progress", () => {
  const input = {
    agent: { harness: "claude", id: "w1:p1", status: "idle" },
    workspace: "infra",
    text: "Agent:\nPR #239 waits for CI and for robbot's review.",
    nameFiles: false,
    labels: [],
    instructions: DEFAULT_SUMMARY_PROMPT,
  };
  const prompt = agentPrompt({
    ...input,
    background: ["Wait until the phase 1 worker ends its turn"],
    workers: ["1: deploy view"],
  });
  expect(prompt).toContain(
    "State: idle\nStill running: the agent's background tasks and workers below run on without Robert.",
  );
  expect(prompt).toContain(
    "its status is in_progress, unless it also asks Robert something.\n- background task: Wait until the phase 1 worker ends its turn\n- worker: 1: deploy view\n\nRecent messages",
  );
  // Without anything that runs, the prompt says nothing about it.
  const idle = agentPrompt(input);
  expect(idle).toContain("State: idle\n\nRecent messages");
  expect(idle).not.toContain("Still running");
});

test("the lead cites workers from the same call and keeps an outstanding step until resolved", async () => {
  const followUp = { at: 20, block: "2.0.b", text: "Merge the patch." };
  const previous = {
    id: "local:build",
    stamp: "old",
    work: "Build",
    next: "Verify",
    followUp,
  };
  const build: WorkerInput = {
    id: previous.id,
    stamp: "new",
    name: "Builder",
    state: "idle",
    previous,
    messages: [
      { role: "user", at: 30, block: "3.0.c", text: "Check the build" },
      { role: "assistant", at: 40, block: "4.0.d", text: "Build passed" },
    ],
  };
  const tests: WorkerInput = {
    id: "local:tests",
    stamp: "tests",
    name: "Tester",
    state: "idle",
    messages: [
      {
        role: "assistant",
        at: 50,
        block: "5.0.e",
        text: "Tests passed. Please tag the release.",
      },
    ],
  };
  const request = {
    agent: { id: "lead", status: "idle" },
    workspace: "demo",
    text: "Agent: I will read the reports.",
    nameFiles: false,
    instructions: DEFAULT_SUMMARY_PROMPT,
    labels: [],
    ssh: null,
    team: {
      workers: [build, tests],
      topics: ["Release"],
      roster: [
        { id: tests.id, name: tests.name },
        { id: "lab:third", name: "Ship another package" },
      ],
    },
  };
  const a = {
    worker: 1,
    id: "forged",
    work: "Build",
    next: "Done",
    result: "Build passed",
    resultSource: "W1",
    followUp: "",
    followUpSource: "",
  };
  const b = {
    worker: 2,
    work: "Test",
    next: "Done",
    result: "Tests passed",
    resultSource: "W2",
    followUp: "Tag the release",
    followUpSource: "W2",
  };
  const text = "Release passes build and tests";
  const ask = (team: unknown[], teamMilestoneSources = ["W2", "W1"]) => {
    process.env.FAKE_CODEX_OUTPUT = JSON.stringify({
      ...summary,
      team,
      groups: [
        { topic: "release", members: [2, 1, 42] },
        { topic: "Duplicates", members: [1] },
      ],
      teamMilestone: `${text}.`,
      teamMilestoneSources,
    });
    return summarizeAgent(request, DEFAULT_CODEX);
  };
  const result = await ask([b, a]);
  const calls = await Bun.file(log).text();
  expect(calls).toContain('"teamMilestoneSources"');
  expect(calls).toContain(
    "Name the affected feature or problem and what changed",
  );
  expect(calls).toContain('"source":"W1"');
  expect(calls).toContain(followUp.text);
  expect(calls).not.toContain("4.0.d");
  const built = { at: 40, block: "4.0.d", text: a.result };
  const tested = { at: 50, block: "5.0.e", text: b.result };
  expect(calls).toContain("Ship another package");
  expect(result.teamTopics).toEqual({
    [tests.id]: "Release",
    "lab:third": "Release",
  });
  expect(result.team).toEqual([
    {
      id: tests.id,
      stamp: tests.stamp,
      work: b.work,
      next: b.next,
      result: tested,
      followUp: { ...tested, text: b.followUp },
    },
    { ...previous, stamp: build.stamp, next: a.next, result: built },
  ]);
  expect(result.teamMilestone).toEqual({
    ...tested,
    text,
    worker: tests.id,
    related: [{ ...built, worker: build.id }],
  });
  expect(result.team?.every(isTeamDigest)).toBe(true);
  expect(isTeamMilestone(result.teamMilestone)).toBe(true);
  expect(
    isTeamDigest({ ...previous, followUp: { ...followUp, block: "bad" } }),
  ).toBe(false);
  expect(isTeamMilestone({ ...result.teamMilestone, related: [built] })).toBe(
    false,
  );

  const invalid = await ask([
    { ...a, followUpSource: "resolved" },
    { ...b, resultSource: "W1", followUpSource: "W99" },
  ]);
  expect(invalid.team?.[0]?.followUp).toBeUndefined();
  expect(invalid.team?.[1]?.followUp).toBeUndefined();
  expect(invalid.team?.[1]?.result).toBeUndefined();
  expect(invalid.teamMilestone).toBeUndefined();

  build.previous = { ...previous, result: built };
  expect((await ask([a], ["W1"])).teamMilestone).toBeUndefined();
  request.team.workers = [];
  expect((await ask([])).teamTopics?.["lab:third"]).toBe("Release");
  request.team.roster = [];
  expect((await ask([a])).team).toBeUndefined();
  expect(await Bun.file(log).text()).not.toContain("teamMilestone");
});
