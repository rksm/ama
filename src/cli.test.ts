// The CLI: its arguments, its Markdown, and the real executable against a
// fake dashboard that records the requests. The smoke test runs the CLI
// against the real server.

import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchesMarkdown,
  closedMarkdown,
  codeSpan,
  markdown,
  noteMarkdown,
  notesMarkdown,
  parseCommand,
  pricesMarkdown,
  searchMarkdown,
} from "./cli.ts";
import type { FamilyJson } from "./view/branches.ts";
import type { ClosedAgentJson, ClosedAgentsJson } from "./view/closed.ts";
import type { Note } from "./view/notes.ts";
import type {
  SearchAnswerJson,
  SearchResultJson,
  SearchSnippetJson,
} from "./view/search.ts";
import { type AgentJson, type AgentsJson, when } from "./view/view.ts";

const MAIN = join(import.meta.dir, "main.ts");

test("filters pass on as query parameters, and --url and the environment pick the server", () => {
  const command = parseCommand(
    [
      "agents",
      "--show",
      "you",
      "--machine",
      "agent-1",
      "--unread",
      "only",
      "--label",
      "Herdr,urgent",
      "--format",
      "json",
    ],
    { AMA_URL: "http://localhost:4790" },
  );
  expect(command.name).toBe("agents");
  expect(command.format).toBe("json");
  expect(command.url.href).toBe("http://localhost:4790/");
  expect(command.query.toString()).toBe(
    "show=you&machine=agent-1&unread=only&label=herdr%2Curgent",
  );
  expect(command.refresh).toBeUndefined();
  const defaults = parseCommand(["agents"], {});
  expect([defaults.url.origin, defaults.format]).toEqual([
    "http://127.0.0.1:4781",
    "md",
  ]);
  expect(
    parseCommand(["agents", "--url", "http://127.0.0.1:4791"], {
      AMA_URL: "http://127.0.0.1:4790",
    }).url.port,
  ).toBe("4791");
});

test("refresh picks its scope from --workspace or --agent", () => {
  expect(parseCommand(["refresh"], {}).refresh).toEqual({
    scope: "all",
    force: false,
    wait: false,
  });
  const workspace = parseCommand(
    ["refresh", "--workspace", "storm:w1", "--force", "--wait"],
    {},
  );
  expect(workspace.refresh).toEqual({
    scope: "workspace",
    machine: "storm",
    workspace_id: "w1",
    force: true,
    wait: true,
  });
  // The workspace also filters what it prints.
  expect(workspace.query.toString()).toBe("workspace=storm%3Aw1");
  expect(
    parseCommand(["refresh", "--agent", "agent-1:w5G:p2"], {}).refresh,
  ).toEqual({
    scope: "agent",
    machine: "agent-1",
    agent_id: "w5G:p2",
    force: false,
    wait: false,
  });
});

test("bad arguments fail with exit code 2", () => {
  for (const [args, message] of [
    [[], 'unknown command "undefined"'],
    [["agent"], 'unknown command "agent"'],
    [["agents", "extra"], 'unexpected "extra"'],
    [["agents", "--colour", "red"], "Unknown option '--colour'"],
    [["agents", "--format", "html"], '--format must be md or json, not "html"'],
    [["agents", "--url", "ftp://x"], '--url needs an http URL, not "ftp://x"'],
    [["agents", "--wait"], "--agent, --force, and --wait belong to refresh"],
    [
      ["refresh", "--agent", "storm:w1:p1", "--workspace", "storm:w1"],
      "give --workspace or --agent, not both",
    ],
    [
      ["refresh", "--agent", "storm"],
      "--agent takes MACHINE:ID, such as storm:quiet-otter-k7m2x",
    ],
    [
      ["closed", "--show", "done"],
      "closed takes only --machine, --search, --format, and --url, not --show",
    ],
    [["closed", "--wait"], "closed takes only"],
    [["label"], "label takes add, remove, rename, or delete"],
    [["label", "add", "herdr"], "label add takes --agent or --workspace"],
    [
      [
        "label",
        "add",
        "--agent",
        "storm:w1:p1",
        "--workspace",
        "storm:w1",
        "x",
      ],
      "label add takes --agent or --workspace",
    ],
    [
      ["label", "remove", "--agent", "storm:w1:p1"],
      "label remove takes one or more label names",
    ],
    [
      ["label", "add", "--workspace", "storm", "herdr"],
      "--workspace takes MACHINE:ID, such as storm:w1",
    ],
    [["label", "rename", "herdr"], "label rename takes OLD and NEW"],
    [["label", "delete", "a", "b"], "label delete takes one NAME"],
    [
      ["label", "delete", "--agent", "storm:w1:p1", "herdr"],
      "label delete changes every agent and workspace",
    ],
    [
      ["label", "add", "--agent", "storm:w1:p1", "--format", "json", "herdr"],
      "label takes only --agent, --workspace, and --url, not --format",
    ],
    [
      ["watch", "storm:a", "--format", "json"],
      "watch takes only --url, not --format",
    ],
    [["watch"], "watch takes one or more agents"],
    [
      ["watch", "storm:a", "a"],
      'watch takes MACHINE:ID, such as storm:quiet-otter-k7m2x, not "a"',
    ],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
});

test("watch takes the agents' names", () => {
  const command = parseCommand(["watch", "storm:a", "agent-1:b"], {});
  expect([command.name, command.watch]).toEqual([
    "watch",
    ["storm:a", "agent-1:b"],
  ]);
});

test("branches takes one agent, and prints its family as a nested list", () => {
  const command = parseCommand(
    ["branches", "storm:root", "--format", "json"],
    {},
  );
  expect([command.name, command.query.get("agent"), command.format]).toEqual([
    "branches",
    "storm:root",
    "json",
  ]);
  expect(() => parseCommand(["branches"], {})).toThrow(
    "branches takes one agent",
  );
  expect(() => parseCommand(["branches", "root"], {})).toThrow(
    "branches takes one agent",
  );
  expect(() =>
    parseCommand(["branches", "storm:a", "--machine", "x"], {}),
  ).toThrow("branches takes only --format and --url, not --machine");

  const turn = (number: number, text: string) => ({
    number,
    prompt: { at: number * 10, n: 0, block: null },
    merge: null,
    time: null,
    text,
    replies: [],
    context: number === 1 ? 0.12 : null,
  });
  const family: FamilyJson = {
    machine: "storm",
    asked: "left",
    branches: [
      {
        id: "root",
        agent: {
          name: "root",
          harness: "claude",
          model: "opus",
          status: "done",
          address: "/agents/storm/root",
        },
        conversation: "root",
        parent: null,
        shared: 0,
        turns: [turn(1, "a"), turn(2, "b")],
        merges: [
          {
            entry: { at: 25, n: 0, block: null },
            time: null,
            after: 1,
            source: "left",
            sourceName: "left",
            way: "message",
            through: 2,
          },
        ],
      },
      {
        id: "root@20",
        agent: null,
        conversation: "root",
        parent: "root",
        shared: 1,
        turns: [turn(2, "x")],
        merges: [],
      },
      {
        id: "left",
        agent: {
          name: "left",
          harness: "codex",
          model: null,
          status: "closed",
          address: "/closed/storm/left",
        },
        conversation: "left",
        parent: "root",
        shared: 1,
        turns: [turn(2, "c")],
        merges: [],
      },
    ],
  };
  expect(branchesMarkdown(family, new URL("http://127.0.0.1:4781"))).toBe(
    [
      "Branches on storm:",
      "",
      "- **root** [claude, opus, done] http://127.0.0.1:4781/agents/storm/root",
      "  - 1. — a · 12%",
      "  - merged from left (message, through its turn 2)",
      "  - 2. — b",
      "  - **dropped by a rewind of root** after turn 1 of root",
      "    - 2. — x",
      "  - **left** (asked) [codex, closed] after turn 1 of root http://127.0.0.1:4781/closed/storm/left",
      "    - 2. — c",
    ].join("\n"),
  );
});

test("prices takes --fetch, and prints each model's price and where it is from", () => {
  expect(parseCommand(["prices"], {}).fetch).toBe(false);
  expect(parseCommand(["prices", "--fetch"], {}).fetch).toBe(true);
  expect(() => parseCommand(["prices", "--machine", "storm"], {})).toThrow(
    "prices takes only --fetch, --format, and --url, not --machine",
  );
  expect(() => parseCommand(["agents", "--fetch"], {})).toThrow(
    "--fetch belongs to prices",
  );
  const text = pricesMarkdown({
    source: "https://openrouter.ai/api/v1/models",
    fetchedAt: Date.UTC(2026, 10, 27, 12),
    listed: 476,
    models: [
      {
        model: "claude-opus-5-5",
        price: {
          input: 4,
          cacheRead: 0.2,
          cacheWrite: 5,
          output: 20,
          from: "anthropic/claude-opus-5.5",
        },
        counted: false,
      },
      { model: "xiaomi/mimo", price: null, counted: true },
      { model: "gpt-7", price: null, counted: false },
    ],
    unpriced: ["gpt-7"],
  });
  expect(text).toContain("The prices of the 3 models that the stats count");
  expect(text).toContain(
    "https://openrouter.ai/api/v1/models, 476 models, fetched ",
  );
  expect(text).toContain(
    "| `claude-opus-5-5` | 4 | 0.2 | 5 | 20 | anthropic/claude-opus-5.5 |",
  );
  expect(text).toContain(
    "| `xiaomi/mimo` | – | – | – | – | the harness's own cost |",
  );
  expect(text).toContain("| `gpt-7` | – | – | – | – | no price |");
  expect(
    pricesMarkdown({
      source: null,
      fetchedAt: null,
      listed: 0,
      models: [],
      unpriced: [],
    }),
  ).toContain("No price list fetched yet");
});

test("closed passes on the machine and the search", () => {
  const command = parseCommand(
    [
      "closed",
      "--machine",
      "agent-1",
      "--search",
      "review",
      "--format",
      "json",
    ],
    {},
  );
  expect([command.name, command.format, command.query.toString()]).toEqual([
    "closed",
    "json",
    "machine=agent-1&search=review",
  ]);
  expect(command.refresh).toBeUndefined();
});

test("label names its route and body, with the names in lowercase", () => {
  const label = (...args: string[]) =>
    parseCommand(["label", ...args], {}).label;
  expect(label("add", "--agent", "agent-1:w5G:p2", "Herdr", "urgent")).toEqual({
    path: "/api/agents/agent-1/w5G%3Ap2/labels",
    body: { add: ["herdr", "urgent"] },
  });
  expect(label("remove", "--workspace", "storm:w1", "herdr")).toEqual({
    path: "/api/workspaces/storm/w1/labels",
    body: { remove: ["herdr"] },
  });
  expect(label("rename", "Herdr", "tools")).toEqual({
    path: "/api/labels/rename",
    body: { from: "herdr", to: "tools" },
  });
  expect(label("delete", "herdr")).toEqual({
    path: "/api/labels/remove",
    body: { label: "herdr" },
  });
});

const agentJson = (patch: Partial<AgentJson>): AgentJson => ({
  id: "storm:w1:p1",
  machine: "storm",
  workspace: "storm:w1",
  workspaceLabel: "alpha",
  agentId: "w1:p1",
  name: null,
  agent: "claude",
  labels: [],
  aiLabels: [],
  status: "done",
  manualStatus: null,
  cleanup: null,
  state: "idle",
  question: null,
  queued: 0,
  seq: 0,
  background: [],
  context: null,
  tasks: null,
  unread: false,
  branch: null,
  session: null,
  cwd: null,
  work: "Ship the | parser",
  next: "Nothing.",
  links: [],
  files: [],
  lastActivity: "2026-11-02T11:00:00.000Z",
  stale: false,
  outdated: false,
  summarizedAt: null,
  progress: null,
  error: null,
  ...patch,
});

const counts = (
  patch: Partial<AgentsJson["counts"]>,
): AgentsJson["counts"] => ({
  blocked: 0,
  working: 0,
  needs_you: 0,
  in_progress: 0,
  done: 0,
  unsummarized: 0,
  silenced: 0,
  ...patch,
});

const VIEW: AgentsJson = {
  query: "show=open",
  filters: {
    statuses: [
      "blocked",
      "working",
      "needs_you",
      "in_progress",
      "unsummarized",
    ],
    machine: "all",
    workspace: "all",
    search: "",
    hideStale: false,
    unreadOnly: false,
    labels: [],
    sort: "date-desc",
    group: "workspace",
  },
  subAgentsHidden: true,
  autoSummaries: false,
  staleDays: 7,
  total: 3,
  shown: 2,
  counts: counts({ done: 1, working: 1, unsummarized: 1 }),
  machines: [
    {
      id: "local",
      label: "storm",
      status: "online",
      error: null,
      retryAt: null,
    },
    {
      id: "d8f90e",
      label: "tuxedo",
      status: "offline",
      error: "ssh: connect timed out",
      retryAt: null,
    },
  ],
  workspaces: [
    {
      id: "storm:w1",
      label: "alpha",
      labels: ["herdr"],
      line: "Alpha ships the parser.",
      lineAt: null,
      progress: null,
      error: null,
    },
  ],
  groups: [
    {
      key: "workspace local w1",
      label: "storm · alpha",
      counts: counts({ working: 1, unsummarized: 1 }),
      unread: 1,
      lastActivity: "2026-11-02T11:00:00.000Z",
      agents: [
        agentJson({
          status: "working",
          state: "working",
          cwd: "/home/sample/alpha",
          progress: "running",
          links: [{ label: "PR 12", url: "https://github.com/o/r/pull/12" }],
          files: ["/tmp/pr-12-comment.md"],
          outdated: true,
        }),
        agentJson({
          id: "storm:w1:p2",
          agentId: "w1:p2",
          agent: "codex",
          name: "reviewer",
          labels: ["herdr", "urgent"],
          status: "unsummarized",
          state: "done",
          unread: true,
          work: null,
          next: null,
          lastActivity: "2026-10-20T12:00:00.000Z",
          stale: true,
          error: "codex failed",
        }),
      ],
    },
  ],
};

test("Markdown shows the machines, then a table per group like the page", () => {
  const text = markdown(
    VIEW,
    new URL("http://127.0.0.1:4780"),
    Date.parse("2026-11-02T12:00:00.000Z"),
  );
  // Times show in the local time zone.
  const at = (iso: string) =>
    new Date(iso).toLocaleString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  expect(text).toBe(
    [
      "All My Agents: 2 of 3 shown. Page: http://127.0.0.1:4780/?show=open",
      "tuxedo is unreachable: ssh: connect timed out.",
      "Sub-agents are hidden.",
      "",
      "## storm · alpha #herdr (1 working, 1 not summarized, 1 unread; last activity 1 h ago)",
      "",
      "Alpha ships the parser.",
      "",
      "| Status | Workspace · folder | Agent | What it works on | Last activity | State and next step |",
      "|---|---|---|---|---|---|",
      `| Working, refreshing | alpha · \`/home/sample/alpha\` | \`storm:w1:p1\` | Ship the \\| parser | ${at("2026-11-02T11:00:00.000Z")} (1 h ago) | Nothing. [PR 12](https://github.com/o/r/pull/12) \`/tmp/pr-12-comment.md\` (outdated) |`,
      `| Not summarized (unread) | alpha | \`storm:w1:p2\` (codex, reviewer) #herdr #urgent | — | ${at("2026-10-20T12:00:00.000Z")} (13 d ago, stale) | not summarized Refresh failed: codex failed |`,
    ].join("\n"),
  );
  expect(
    markdown({ ...VIEW, groups: [], machines: [] }, new URL("http://h:1"), 0),
  ).toBe(
    "All My Agents: 2 of 3 shown. Page: http://h:1/?show=open\nSub-agents are hidden.\n\nNo agents match these filters.",
  );
  const byHand = agentJson({
    status: "done",
    manualStatus: "done",
    state: "working",
  });
  expect(
    markdown(
      {
        ...VIEW,
        groups: [
          {
            key: "k",
            label: null,
            counts: counts({ done: 1 }),
            unread: 0,
            lastActivity: null,
            agents: [byHand],
          },
        ],
      },
      new URL("http://h:1"),
      0,
    ),
  ).toContain("| Done (working), set by hand |");

  const option = (label: string) => ({ label, description: "", preview: "" });
  const question = (text: string, labels: string[]) => ({
    id: text,
    header: "",
    question: text,
    options: labels.map(option),
    multiSelect: false,
    other: true,
  });
  const asking = agentJson({
    status: "blocked",
    state: "blocked",
    next: "Waits for the auth choice.",
    question: {
      agent: "claude",
      callId: "toolu_1",
      tool: "AskUserQuestion",
      questions: [
        question("Which auth method?", ["JWT tokens", "Session cookies"]),
        question("Anything else?", []),
      ],
    },
  });
  expect(
    markdown(
      {
        ...VIEW,
        groups: [
          {
            key: "k",
            label: null,
            counts: counts({ blocked: 1 }),
            unread: 0,
            lastActivity: null,
            agents: [asking],
          },
        ],
      },
      new URL("http://h:1"),
      0,
    ),
  ).toContain(
    "| Asks: Which auth method? (JWT tokens / Session cookies) Anything else? Waits for the auth choice. |",
  );
});

// ---------------------------------------------------------------------------
// The executable against a fake dashboard

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

let stopFake = () => {};
afterEach(() => stopFake());

/** A fake dashboard. `answer` returns each response by path. */
function fakeDashboard(answer: (path: string) => Response) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(req.headers),
        body: req.method === "POST" ? await req.json() : undefined,
      });
      return answer(url.pathname);
    },
  });
  stopFake = () => server.stop(true);
  return { seen, url: `http://127.0.0.1:${server.port}` };
}

async function run(
  args: string[],
  url: string,
  env: Record<string, string> = {},
) {
  const proc = Bun.spawn(["bun", MAIN, ...args], {
    env: { ...process.env, AMA_URL: url, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("agents prints the view as JSON or Markdown", async () => {
  const fake = fakeDashboard(() => Response.json(VIEW));
  const json = await run(
    ["agents", "--show", "open", "--format", "json"],
    fake.url,
  );
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toEqual(VIEW);
  expect(fake.seen[0]?.path).toBe("/api/agents?show=open");
  const md = await run(["agents"], fake.url);
  expect(md.stdout).toStartWith(
    `All My Agents: 2 of 3 shown. Page: ${fake.url}/?show=open`,
  );
}, 15_000);

test("refresh --wait sends the server's required Origin and JSON, and prints the view", async () => {
  const fake = fakeDashboard(() =>
    Response.json({ queued: 1, done: true, view: VIEW }),
  );
  const result = await run(
    [
      "refresh",
      "--agent",
      "storm:w1:p1",
      "--force",
      "--wait",
      "--show",
      "open",
    ],
    fake.url,
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("## storm · alpha");
  const [request] = fake.seen;
  expect(request?.method).toBe("POST");
  expect(request?.path).toBe("/api/refresh?show=open");
  expect(request?.headers.origin).toBe(fake.url);
  expect(request?.headers["content-type"]).toBe("application/json");
  expect(request?.body).toEqual({
    scope: "agent",
    machine: "storm",
    agent_id: "w1:p1",
    force: true,
    wait: true,
  });
}, 15_000);

test("refresh without --wait starts the refresh, then prints the view", async () => {
  const fake = fakeDashboard((path) =>
    path === "/api/refresh"
      ? Response.json({ queued: 4 }, { status: 202 })
      : Response.json(VIEW),
  );
  const result = await run(["refresh", "--format", "json"], fake.url);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("Queued 4 agents for a summary.\n");
  expect(fake.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
    "POST /api/refresh",
    "GET /api/agents",
  ]);
}, 15_000);

test("a wait that ran out prints the view so far and exits with 3", async () => {
  const fake = fakeDashboard(() =>
    Response.json({ queued: 1, done: false, view: VIEW }, { status: 202 }),
  );
  const result = await run(["refresh", "--wait"], fake.url);
  expect(result.code).toBe(3);
  expect(result.stdout).toContain("## storm · alpha");
  expect(result.stderr).toContain("The refresh still runs");
}, 15_000);

test("the server's errors and silence give clear messages and exit codes", async () => {
  const bad = fakeDashboard(() =>
    Response.json({ error: 'sort must be one of …, not "x"' }, { status: 400 }),
  );
  const badSort = await run(["agents", "--sort", "x"], bad.url);
  expect([badSort.code, badSort.stderr]).toEqual([
    2,
    'sort must be one of …, not "x"\nRun ama --help for the usage.\n',
  ]);
  stopFake();

  const old = fakeDashboard(() => new Response("Not found", { status: 404 }));
  const oldServer = await run(["agents"], old.url);
  expect([oldServer.code, oldServer.stderr]).toEqual([
    1,
    `The dashboard at ${old.url} has no /api/agents. It may run an older version.\n`,
  ]);
  stopFake();

  // The port is free again, so nothing answers.
  const down = await run(["agents"], old.url);
  expect(down.code).toBe(1);
  expect(down.stderr).toStartWith(
    `The dashboard at ${old.url} does not answer:`,
  );
  expect(down.stderr).toMatch(
    /systemctl --user start all-my-agents|launchctl kickstart gui\/\d+\/org.nix-community.home.all-my-agents/,
  );
}, 20_000);

// ---------------------------------------------------------------------------
// closed

const closedJson = (patch: Partial<ClosedAgentJson>): ClosedAgentJson => ({
  id: "c1",
  agentId: "porter-k7m2x",
  closedAt: new Date(2026, 10, 2, 9, 5).toISOString(),
  reason: "closed on request",
  log: null,
  machine: "storm",
  workspaceId: "w1",
  workspaceLabel: "alpha",
  agent: "claude",
  name: null,
  cwd: "/tmp",
  labels: [],
  pins: [],
  session: { agent: "claude", kind: "id", value: "s1" },
  work: null,
  status: null,
  manualStatus: null,
  next: null,
  links: [],
  files: [],
  summarizedAt: null,
  outdated: false,
  lastActivity: null,
  model: null,
  context: null,
  resume: "cd '/tmp' && claude --resume 's1'",
  resumable: true,
  conversation: "/closed/c1",
  transcriptDeleted: false,
  cutOff: null,
  ...patch,
});

const CLOSED: ClosedAgentsJson = {
  machines: ["storm", "agent-1"],
  entries: [
    closedJson({}),
    closedJson({
      id: "c2",
      reason: "closed in Herdr",
      closedAt: new Date(2026, 9, 30, 18, 0).toISOString(),
      machine: "agent-1",
      workspaceLabel: null,
      name: "porter",
      labels: ["herdr", "urgent"],
      work: "Port the | page",
      status: "needs_you",
      next: "Merge it.",
      links: [{ label: "PR 7", url: "https://github.com/o/r/pull/7" }],
      files: ["/home/sample/notes.org"],
      outdated: true,
      resume: null,
      conversation: null,
      transcriptDeleted: true,
    }),
  ],
  before: "1_c2",
};

test("closed Markdown shows a table per day", () => {
  const page = new URL("http://127.0.0.1:4780/closed?machine=storm");
  expect(
    closedMarkdown(CLOSED, page, new Date(2026, 10, 2, 12).getTime()),
  ).toBe(
    [
      "Recently closed agents: the newest 2 that match. Page: http://127.0.0.1:4780/closed?machine=storm",
      "The page loads older ones.",
      "",
      "## Today",
      "",
      "| Closed | Where | Agent | What it worked on | State and next step | Resume |",
      "|---|---|---|---|---|---|",
      "| 09:05, closed on request | storm · alpha | claude | — | not summarized | `cd '/tmp' && claude --resume 's1'` |",
      "",
      "## Fri 30 Oct",
      "",
      "| Closed | Where | Agent | What it worked on | State and next step | Resume |",
      "|---|---|---|---|---|---|",
      "| 18:00, closed in Herdr | agent-1 | claude, porter #herdr #urgent | Port the \\| page | Needs you: Merge it. [PR 7](https://github.com/o/r/pull/7) `/home/sample/notes.org` (outdated) | transcript deleted |",
    ].join("\n"),
  );
  // A status set by hand shows in place of the summary's, also without one.
  const handSet = closedMarkdown(
    {
      ...CLOSED,
      entries: [
        closedJson({ status: "done", manualStatus: "done", next: "Merge it." }),
        closedJson({ status: "in_progress", manualStatus: "in_progress" }),
      ],
    },
    page,
    new Date(2026, 10, 2, 12).getTime(),
  );
  expect(handSet).toContain("| Done, set by hand: Merge it. |");
  expect(handSet).toContain("| In progress, set by hand |");
  expect(
    closedMarkdown({ ...CLOSED, entries: [], before: null }, page, 0),
  ).toBe(
    "Recently closed agents: the newest 0 that match. Page: http://127.0.0.1:4780/closed?machine=storm\n\nNo closed agents match.",
  );
});

test("closed prints the newest closed agents as JSON or Markdown", async () => {
  const fake = fakeDashboard(() => Response.json(CLOSED));
  const json = await run(
    ["closed", "--machine", "storm", "--search", "fix it", "--format", "json"],
    fake.url,
  );
  expect([json.code, json.stderr]).toEqual([0, ""]);
  expect(JSON.parse(json.stdout)).toEqual(CLOSED);
  expect(fake.seen[0]?.path).toBe("/api/closed?machine=storm&search=fix+it");
  const md = await run(["closed"], fake.url);
  expect(md.code).toBe(0);
  expect(md.stdout).toStartWith(
    `Recently closed agents: the newest 2 that match. Page: ${fake.url}/closed\n`,
  );
  expect(fake.seen[1]?.path).toBe("/api/closed");
  stopFake();

  const bad = fakeDashboard(() =>
    Response.json({ error: 'no machine "tuxedo"' }, { status: 400 }),
  );
  const badMachine = await run(["closed", "--machine", "tuxedo"], bad.url);
  expect([badMachine.code, badMachine.stderr]).toEqual([
    2,
    'no machine "tuxedo"\nRun ama --help for the usage.\n',
  ]);
}, 15_000);

// ---------------------------------------------------------------------------
// label

test("label posts the change and prints what the server answers", async () => {
  const fake = fakeDashboard((path) =>
    path === "/api/labels/rename"
      ? Response.json({ changed: 3 })
      : Response.json({ labels: ["herdr", "urgent"] }),
  );
  const add = await run(
    ["label", "add", "--agent", "storm:w1:p1", "Urgent"],
    fake.url,
  );
  expect([add.code, add.stdout, add.stderr]).toEqual([
    0,
    "Labels now stored: herdr, urgent\n",
    "",
  ]);
  const [request] = fake.seen;
  expect([request?.method, request?.path, request?.body]).toEqual([
    "POST",
    "/api/agents/storm/w1%3Ap1/labels",
    { add: ["urgent"] },
  ]);
  expect(request?.headers.origin).toBe(fake.url);
  expect(request?.headers["content-type"]).toBe("application/json");

  const rename = await run(["label", "rename", "herdr", "tools"], fake.url);
  expect([rename.code, rename.stdout]).toEqual([
    0,
    "Changed the label in 3 places.\n",
  ]);
  expect(fake.seen[1]?.body).toEqual({ from: "herdr", to: "tools" });
  stopFake();

  // The server checks the names.
  const bad = fakeDashboard(() =>
    Response.json({ error: "a label holds …" }, { status: 400 }),
  );
  const badName = await run(
    ["label", "add", "--workspace", "storm:w1", "a b"],
    bad.url,
  );
  expect([badName.code, badName.stderr]).toEqual([
    2,
    "a label holds …\nRun ama --help for the usage.\n",
  ]);
}, 15_000);

/**
 * Runs `ama` with the args and folders of its own, without an agent's
 * variables, until it exits or `ms` passed, and keeps it running then.
 */
async function startAma(args: string[], dir: string, ms: number) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("AMA_")),
  );
  const proc = Bun.spawn(["bun", MAIN, ...args], {
    env: {
      ...env,
      HOME: dir,
      AMA_STATE_DIR: join(dir, "state"),
      AMA_RUNTIME_DIR: join(dir, "run"),
      // As the service runs it: in development, Bun refused a taken port
      // also before reusePort: false.
      NODE_ENV: "production",
    },
    stdout: "pipe",
    stderr: "pipe",
    // In a process group of its own, which the check ends with the commands
    // that a server started: they outlive a server that fails at its start,
    // and Bun writes its cache into HOME as they end.
    detached: true,
  });
  const code = await Promise.race([
    proc.exited,
    Bun.sleep(ms).then(() => null),
  ]);
  return {
    proc,
    code,
    stderr: code === null ? "" : await new Response(proc.stderr).text(),
  };
}

test("a bare ama starts no server, and a second server fails on a taken port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-serve-"));
  /** Every ama that the check starts, which it ends, also when it fails. */
  const started: Bun.Subprocess[] = [];
  const ama = async (args: string[], ms: number) => {
    const run = await startAma(args, dir, ms);
    started.push(run.proc);
    return run;
  };
  try {
    // A command that lost its words, as one that SSH joined for a shell.
    const bare = await ama([], 10_000);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("give a command, such as ama serve");

    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    });
    const port = String(probe.port);
    probe.stop(true);
    const flags = [
      "--port",
      port,
      "--session",
      `ama-test-${process.pid}-serve`,
      "--config",
      join(dir, "none.yaml"),
    ];
    await ama(["serve", ...flags], 1_500);
    await waitForServer(port);
    // Without reusePort: false, Bun let the second one share the port.
    const second = await ama(
      ["serve", ...flags, "--state-dir", join(dir, "second")],
      10_000,
    );
    expect(second.code).not.toBeNull();
    expect(second.code).not.toBe(0);
    expect(second.stderr).toContain(`Is port ${port} in use?`);
    // The first one still has it.
    const state = await fetch(`http://127.0.0.1:${port}/api/state`);
    expect(state.status).toBe(200);
  } finally {
    for (const proc of started) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // The group ended.
      }
      await proc.exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

async function waitForServer(port: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/api/state`).catch(
      () => null,
    );
    if (res?.ok) return;
    await Bun.sleep(100);
  }
  throw new Error(`no server on ${port}`);
}

// ---------------------------------------------------------------------------
// search

test("search passes its flags on as the query of GET /api/search", () => {
  const query = (args: string[], env: Record<string, string> = {}) =>
    parseCommand(["search", ...args], env).query.toString();
  expect(query(["fix the deploy"])).toBe("q=fix+the+deploy");
  expect(
    query([
      "deploy.*prod",
      "--regex",
      "-w",
      "-S",
      "--machine",
      "storm",
      "--state",
      "outside",
      "--harness",
      "codex",
      "--limit",
      "5",
    ]),
  ).toBe(
    "q=deploy.*prod&regex=1&word=1&case=smart&machine=storm&state=outside&harness=codex&limit=5",
  );
  expect(query(["x", "-i"])).toBe("q=x&case=ignore");
  expect(query(["x", "--case-sensitive", "-F"])).toBe("q=x&case=sensitive");
  expect(query(["x", "--ignore-case", "--word", "--fixed-strings"])).toBe(
    "q=x&word=1&case=ignore",
  );
  // An agent leaves itself out, unless --include-self.
  expect(query(["x"], { AMA_AGENT: "quiet-otter-k7m2x" })).toBe(
    "q=x&exclude_agent=quiet-otter-k7m2x",
  );
  expect(
    query(["x", "--include-self"], { AMA_AGENT: "quiet-otter-k7m2x" }),
  ).toBe("q=x");
  const command = parseCommand(
    ["search", "x", "--format", "json", "--url", "http://127.0.0.1:4791"],
    {},
  );
  expect([command.name, command.format, command.url.port]).toEqual([
    "search",
    "json",
    "4791",
  ]);
});

test("search refuses flags that contradict each other", () => {
  for (const [args, message] of [
    [["search"], "search takes one QUERY"],
    [["search", "a", "b"], "search takes one QUERY"],
    [["search", "x", "-i", "-s"], "give one of -i, -s, and -S, not several"],
    [["search", "x", "-S", "--ignore-case"], "give one of -i, -s, and -S"],
    [["search", "x", "--regex", "-F"], "give --regex or -F, not both"],
    [["search", "x", "--show", "all"], "Unknown option '--show'"],
    [["search", "x", "--format", "html"], "--format must be md or json"],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
  // search's short flags stay its own.
  expect(() => parseCommand(["agents", "-s"], {})).toThrow("Unknown option");
});

const BLOCK = "81234.0.mif3k2l9";
const NOW = Date.parse("2026-12-03T12:00:00Z");

function result(patch: Partial<SearchResultJson>): SearchResultJson {
  return {
    key: "local:ama:open-1",
    machine: "storm",
    target: "local",
    state: "open",
    status: "working",
    agentId: "open-1",
    parentId: null,
    name: "deploy fixer",
    harness: "claude",
    model: null,
    workspace: "alpha",
    labels: ["ama", "urgent"],
    aiLabels: ["urgent"],
    cwd: "/home/sample/projects/demo",
    configDir: null,
    work: "Fixes the deploy.",
    switched: null,
    closedAt: null,
    modifiedAt: "2026-12-03T11:55:00Z",
    address: "/agents/storm/open-1",
    amaLink: "ama:storm:open-1",
    resumeCommand: null,
    matches: 3,
    snippets: [
      {
        kind: "prompt",
        time: "2026-12-03T11:41:00Z",
        block: BLOCK,
        address: `/agents/storm/open-1#block=${BLOCK}`,
        amaLink: `ama:storm:open-1#${BLOCK}`,
        text: "please fix\nthe deploy",
      },
      {
        kind: "tool",
        tool: "Bash",
        time: null,
        block: null,
        address: "/agents/storm/open-1",
        amaLink: "ama:storm:open-1",
        text: "just deploy",
      },
    ],
    ...patch,
  };
}

const SEARCH: SearchAnswerJson = {
  query: {
    q: "deploy",
    regex: false,
    word: false,
    case: "ignore",
    machine: "all",
    state: "all",
    harness: "all",
    limit: 40,
  },
  machines: [
    {
      id: "local",
      label: "storm",
      status: "ok",
      count: 3,
      unchecked: 2,
      partial: true,
    },
    {
      id: "agent-1",
      label: "agent-1",
      status: "offline",
      count: 0,
      unchecked: 0,
      partial: false,
      error: "ssh: no route",
    },
    {
      id: "tuxedo",
      label: "tuxedo",
      status: "timeout",
      count: 0,
      unchecked: 0,
      partial: false,
    },
    {
      id: "airy",
      label: "airy",
      status: "error",
      count: 0,
      unchecked: 0,
      partial: false,
      error: "machine runs an older ama without session search",
    },
  ],
  results: [
    result({}),
    result({
      key: "local:ama:gone-1",
      state: "closed",
      status: undefined,
      agentId: "gone-1",
      name: "old [work]",
      work: null,
      closedAt: "2026-12-01T12:00:00Z",
      modifiedAt: "2026-12-01T12:00:00Z",
      address: "/closed/storm/gone-1",
      amaLink: "ama:storm:gone-1",
      labels: ["old"],
      resumeCommand: "cd '/home/sample/old' && claude --resume 'c-2'",
      matches: 1,
      matchesMore: true,
      snippets: [],
    }),
    result({
      key: "local:outside:019b",
      state: "outside",
      status: undefined,
      agentId: null,
      name: "Fix CI",
      harness: "codex",
      workspace: null,
      labels: [],
      configDir: "~/.codex-private",
      work: null,
      modifiedAt: "2026-11-30T12:00:00Z",
      address: null,
      amaLink: null,
      resumeCommand:
        "cd '/home/sample/x' && CODEX_HOME='/home/sample/.codex-private' codex resume '019b'",
      matches: 5,
      snippets: [
        {
          kind: "reply",
          time: null,
          block: "9.0.abc",
          address: null,
          amaLink: null,
          text: "deployed",
          stint: "claude",
        },
      ],
    }),
  ],
};

test("search Markdown shows the machines, then each session with its links, labels, resume command, and matches", () => {
  expect(searchMarkdown(SEARCH, NOW)).toBe(
    [
      'Session search: "deploy" — 9+ matches in 3 sessions',
      "Machines: storm 3 sessions, partial, 2 files unchecked; agent-1 offline (ssh: no route); tuxedo timed out; airy failed: machine runs an older ama without session search",
      "",
      `- **[deploy fixer](ama:storm:open-1#${BLOCK})** #ama #urgent (open, working · claude · storm · ~/projects/demo · 5 min ago · 3 matches)`,
      "  Fixes the deploy.",
      `  - prompt (${when(Date.parse("2026-12-03T11:41:00Z"))}): please fix the deploy [jump](ama:storm:open-1#${BLOCK})`,
      "  - tool Bash: just deploy",
      "  - … 1 more match",
      "- **[old \\[work\\]](ama:storm:gone-1)** #old (closed · claude · storm · ~/projects/demo · 2 d ago · 1+ matches)",
      "  Resume on storm: `cd '/home/sample/old' && claude --resume 'c-2'`",
      "  - … 1+ more matches",
      "- **Fix CI** (outside · codex · storm · ~/projects/demo · 3 d ago · 5 matches)",
      "  Resume on storm: `cd '/home/sample/x' && CODEX_HOME='/home/sample/.codex-private' codex resume '019b'`",
      "  - reply in the claude stint: deployed",
      "  - … 4 more matches",
    ].join("\n"),
  );
  expect(searchMarkdown({ ...SEARCH, results: [] }, NOW)).toEndWith(
    "\n\nNo sessions match.",
  );
});

test("search Markdown shows five matches of a session, keeps its prompts and replies, and counts the others", () => {
  const snippet = (
    kind: SearchSnippetJson["kind"],
    text: string,
    block: string | null = null,
  ): SearchSnippetJson => ({
    kind,
    time: null,
    block,
    address: null,
    amaLink: block && `ama:storm:open-1#${block}`,
    text,
  });
  const many = result({
    labels: [],
    work: null,
    matches: 9,
    matchesMore: true,
    // Newest first: tool runs bury the reply and the prompt.
    snippets: [
      snippet("tool", "run 1", "1.0.a"),
      snippet("tool", "run 2"),
      snippet("tool", "run 3"),
      snippet("thinking", "think 4"),
      snippet("tool", "run 5"),
      snippet("reply", "reply 6"),
      snippet("tool", "run 7"),
      snippet("prompt", "prompt 8", "8.0.b"),
    ],
  });
  expect(
    searchMarkdown({ ...SEARCH, results: [many] }, NOW)
      .split("\n")
      .slice(3),
  ).toEqual([
    "- **[deploy fixer](ama:storm:open-1#1.0.a)** (open, working · claude · storm · ~/projects/demo · 5 min ago · 9+ matches)",
    "  - tool: run 1 [jump](ama:storm:open-1#1.0.a)",
    "  - tool: run 2",
    "  - tool: run 3",
    "  - reply: reply 6",
    "  - prompt: prompt 8 [jump](ama:storm:open-1#8.0.b)",
    "  - … 4+ more matches",
  ]);
});

test("a resume command's code span holds its backticks", () => {
  expect(codeSpan("codex resume '019b'")).toBe("`codex resume '019b'`");
  expect(codeSpan("cd '/a`b' && x")).toBe("``cd '/a`b' && x``");
  expect(codeSpan("cd '/a``b' && x")).toBe("```cd '/a``b' && x```");
  expect(codeSpan("`x` y")).toBe("`` `x` y ``");
});

test("search asks the dashboard and prints its answer as JSON or Markdown", async () => {
  const fake = fakeDashboard(() => Response.json(SEARCH));
  const json = await run(
    ["search", "fix it", "-w", "--format", "json"],
    fake.url,
    { AMA_AGENT: "me-1" },
  );
  expect([json.code, json.stderr]).toEqual([0, ""]);
  expect(JSON.parse(json.stdout)).toEqual(SEARCH);
  expect(fake.seen[0]?.path).toBe(
    "/api/search?q=fix+it&word=1&exclude_agent=me-1",
  );
  const md = await run(["search", "deploy"], fake.url, { AMA_AGENT: "" });
  expect(md.code).toBe(0);
  expect(md.stdout).toStartWith('Session search: "deploy" — 9+ matches');
  expect(fake.seen[1]?.path).toBe("/api/search?q=deploy");
}, 15_000);

// ---------------------------------------------------------------------------
// ama notes

test("notes parses each command, and refuses bad arguments with exit code 2", () => {
  const notes = (args: string[], env: Record<string, string> = {}) =>
    parseCommand(["notes", ...args], env).notes;
  const list = notes(["list", "--here", "--label", "A,!b", "--state", "all"], {
    AMA_AGENT: "fox-k7m2x",
  });
  expect(list?.action === "list" && list.query.toString()).toBe(
    "agent=fox-k7m2x&label=a%2C%21b&state=all",
  );
  expect(
    notes(
      [
        "add",
        "--title",
        "T",
        "--section",
        "Ideas",
        "--label",
        "x",
        "--source",
        "ama:a",
        "--here",
      ],
      { AMA_AGENT: "fox-k7m2x" },
    ),
  ).toEqual({
    action: "add",
    title: "T",
    section: "Ideas",
    body: undefined,
    labels: ["x"],
    sources: ["ama:a", "ama:fox-k7m2x"],
  });
  // A list item is text, not a flag.
  expect(notes(["add", "--body", "- [ ] x", "--title", "-t-"])).toMatchObject({
    body: { text: "- [ ] x" },
    title: "-t-",
  });
  expect(notes(["append", "n1", "--file", "-"])).toEqual({
    action: "append",
    id: "n1",
    text: { file: "-" },
    sources: [],
  });
  expect(notes(["label", "n1", "remove", "Old"])).toEqual({
    action: "label",
    ids: ["n1"],
    change: { action: "labels", remove: ["old"] },
  });
  expect(notes(["reopen", "n1", "n2"])).toEqual({
    action: "reopen",
    ids: ["n1", "n2"],
    change: { action: "done", done: false },
  });
  // Without a command, notes lists.
  expect(notes(["--state", "done"])).toMatchObject({ action: "list" });
  for (const [args, message] of [
    [
      ["notes", "rename"],
      'notes takes list, show, add, append, edit, label, done, reopen, delete, not "rename"',
    ],
    [["notes", "list", "--title", "x"], "notes list takes no --title"],
    [["notes", "list", "--here"], "--here needs $AMA_AGENT"],
    [["notes", "list", "--agent", "a:b", "--here"], "give --agent or --here"],
    [["notes", "show"], "notes show takes one ID"],
    [
      ["notes", "add", "--body", "x", "--body-file", "f"],
      "give --body or --body-file",
    ],
    [["notes", "append", "n1"], "notes append takes --text or --file"],
    [
      ["notes", "edit", "n1"],
      "notes edit takes --title, --body, or --body-file",
    ],
    [
      ["notes", "label", "n1", "rename", "a"],
      "notes label takes ID, add or remove",
    ],
    [["notes", "done"], "notes done takes an ID"],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
});

test("notes Markdown lists the notes, and shows one with its sources", () => {
  const note: Note = {
    id: "relay-plan-k7m2x",
    body: "# Relay plan\n\nText\n",
    labels: ["relay"],
    done: true,
    section: null,
    created: "2026-12-03T10:00:00.000Z",
    updated: "2026-12-03T10:00:00.000Z",
    sources: [
      {
        link: "ama:storm:fox-k7m2x#1.0.abc",
        agent: "fox",
        workspace: "alpha",
        what: "reply at 10:00",
      },
    ],
    rev: "r",
  };
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  expect(notesMarkdown([note], ["bad.md: no YAML"], now)).toBe(
    [
      "1 note.",
      "",
      "- `relay-plan-k7m2x` Relay plan #relay (done) · changed 2 h ago · from fox",
      "",
      "Problems of the notes' folder:",
      "- bad.md: no YAML",
    ].join("\n"),
  );
  expect(notesMarkdown([], [], now)).toBe("No notes.");
  expect(notesMarkdown([{ ...note, section: "Ideas" }], [], now)).toContain(
    "changed 2 h ago · in Ideas · from fox",
  );
  expect(noteMarkdown({ ...note, section: "Ideas" })).toStartWith(
    "Note `relay-plan-k7m2x` #relay · done · section Ideas · changed",
  );
  expect(noteMarkdown(note)).toBe(
    [
      `Note \`relay-plan-k7m2x\` #relay · done · changed ${when(Date.parse(note.updated))}`,
      "Link: [Relay plan](ama:note:relay-plan-k7m2x)",
      "Sources:",
      "- [fox, reply at 10:00](ama:storm:fox-k7m2x#1.0.abc)",
      "",
      "# Relay plan",
      "",
      "Text",
    ].join("\n"),
  );
});

test("notes add, edit, and finish notes through the dashboard", async () => {
  const note = {
    id: "n1",
    body: "# Old\n\nText\n",
    labels: [],
    done: false,
    created: "2026-12-03T10:00:00.000Z",
    updated: "2026-12-03T10:00:00.000Z",
    sources: [],
    rev: "r1",
  };
  let conflict = false;
  const fake = fakeDashboard((path) =>
    path === "/api/notes/n1" && conflict
      ? Response.json(
          { error: "the note changed since you read it", note },
          { status: 409 },
        )
      : Response.json({ note }),
  );
  const dir = await mkdtemp(join(tmpdir(), "ama-notes-cli-"));
  const file = join(dir, "body.md");
  await Bun.write(file, "From a file\n");
  try {
    const add = await run(
      [
        "notes",
        "add",
        "--title",
        "Plan",
        "--body-file",
        file,
        "--here",
        "--label",
        "x",
      ],
      fake.url,
      { AMA_AGENT: "fox-k7m2x" },
    );
    expect([add.code, add.stdout]).toEqual([0, "Made note n1: Old\n"]);
    expect(fake.seen[0]?.body).toEqual({
      body: "# Plan\n\nFrom a file\n",
      labels: ["x"],
      section: null,
      sources: [{ link: "ama:fox-k7m2x" }],
    });

    const edit = await run(["notes", "edit", "n1", "--title", "New"], fake.url);
    expect([edit.code, edit.stdout]).toEqual([0, "Edited note n1.\n"]);
    expect(fake.seen.slice(1).map((s) => [s.method, s.path, s.body])).toEqual([
      ["GET", "/api/notes/n1", undefined],
      [
        "POST",
        "/api/notes/n1",
        { action: "edit", rev: "r1", body: "# New\n\nText\n" },
      ],
    ]);

    // A note link names its note as its ID does.
    const done = await run(
      ["notes", "done", "ama:note:n1", "--format", "json"],
      fake.url,
    );
    expect([done.code, JSON.parse(done.stdout)]).toEqual([0, { note }]);
    expect(fake.seen.at(-1)?.body).toEqual({ action: "done", done: true });
    expect(fake.seen.at(-1)?.path).toBe("/api/notes/n1");

    conflict = true;
    const stale = await run(["notes", "edit", "n1", "--body", "x"], fake.url);
    expect([stale.code, stale.stderr]).toEqual([
      1,
      `The dashboard at ${fake.url} answered 409: the note changed since you read it\n`,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
