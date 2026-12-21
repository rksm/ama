// The CLI: its arguments, its Markdown, and the real executable against a
// fake dashboard that records the requests. The smoke test runs the CLI
// against the real server.

import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchesMarkdown,
  closedMarkdown,
  codeSpan,
  commandHelp,
  filterStatusByMachine,
  formatLogEntry,
  markdown,
  parseCommand,
  parseLogTarget,
  pricesMarkdown,
  searchMarkdown,
  statusMarkdown,
  stripAnsi,
} from "./cli.ts";
import type {
  LogChunk,
  StatusRunnerInfo,
  StatusSnapshot,
} from "./shared/status.ts";
import type { FamilyJson } from "./view/branches.ts";
import type { ClosedAgentJson, ClosedAgentsJson } from "./view/closed.ts";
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
      "closed takes only --machine, --search, --runs, --format, and --url, not --show",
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

test("open takes one ama link, and only --url", () => {
  const command = parseCommand(
    [
      "open",
      "ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9",
      "--url",
      "http://h:1",
    ],
    {},
  );
  expect([command.name, command.open, command.url.href]).toEqual([
    "open",
    "ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9",
    "http://h:1/",
  ]);
  for (const [args, message] of [
    [["open"], "open takes one ama link"],
    [["open", "ama:a", "ama:b"], "open takes one ama link"],
    [["open", "ama:a", "--format", "json"], "open takes only --url"],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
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
          // A source that Robert forgot since: the family holds no line of it.
          {
            entry: { at: 30, n: 0, block: null },
            time: null,
            after: 1,
            source: null,
            sourceName: "gone",
            way: "turns",
            through: 0,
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
      "  - merged from gone, which is no branch of this family (turns)",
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
  waits: [],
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
    swarm: "all",
    search: "",
    hideStale: false,
    unreadOnly: false,
    cacheOnly: false,
    waitsOnly: false,
    checkOnly: false,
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

/** A fake dashboard. `answer` returns each response by path and full URL. */
function fakeDashboard(answer: (path: string, url: URL) => Response) {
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
      return answer(url.pathname, url);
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
  waits: [],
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

// ---------------------------------------------------------------------------
// open

test("open hands the page of an agent, a note, or a log to the desktop app, and says when no machine has the agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-open-"));
  try {
    // A stand-in for Ama, which records what it got. Each run sets AMA_APP:
    // the variable of the shell that runs the tests must never start the
    // real app.
    const app = join(dir, "app");
    const got = join(dir, "got");
    await Bun.write(app, `#!/bin/sh\nprintf '%s\\n' "$@" > "${got}"\n`);
    await chmod(app, 0o755);
    const fake = fakeDashboard((path) =>
      path.includes("/gone-k7m2x/")
        ? Response.json(
            { error: "no agent gone-k7m2x on any machine" },
            { status: 404 },
          )
        : Response.json({ address: "/closed/agent-1/quiet-otter-k7m2x" }),
    );
    /** Runs `ama open LINK`, and reads what the app got, which starts after the command ended. */
    const open = async (link: string) => {
      await rm(got, { force: true });
      const result = await run(["open", link], fake.url, { AMA_APP: app });
      for (let i = 0; i < 50 && !(await Bun.file(got).exists()); i++)
        await Bun.sleep(100);
      const page = (await Bun.file(got).exists())
        ? (await Bun.file(got).text()).trim()
        : null;
      return { ...result, page };
    };

    // An agent's link asks the server where the agent is now, on the
    // dashboard's own machine when it names none, and keeps its block.
    const agent = await open("ama:quiet-otter-k7m2x#81234.0.mif3k2l9");
    expect([agent.code, agent.stdout, agent.stderr]).toEqual([0, "", ""]);
    // The mark asks the app for the active window of its selected tab.
    expect(agent.page).toBe(
      `${fake.url}/closed/agent-1/quiet-otter-k7m2x?ama-visit=1#block=81234.0.mif3k2l9`,
    );
    expect(fake.seen.map((request) => request.path)).toEqual([
      "/api/agents/local/quiet-otter-k7m2x/address",
    ]);
    await open("ama:storm:quiet-otter-k7m2x");
    expect(fake.seen[1]?.path).toBe(
      "/api/agents/storm/quiet-otter-k7m2x/address",
    );

    // A note and a log name their page themselves.
    expect((await open("ama:note:relay-plan-wen8j")).page).toBe(
      `${fake.url}/notes?ama-visit=1#heading=id:relay-plan-wen8j`,
    );
    expect(
      (await open("ama:log:runner:storm:quiet-otter-k7m2x?source=unit")).page,
    ).toBe(
      `${fake.url}/status/log/runner/storm/quiet-otter-k7m2x?source=unit&ama-visit=1`,
    );
    expect(fake.seen).toHaveLength(2);

    // Nothing opens for an agent that no machine has, for another text, and
    // without the app.
    await rm(got, { force: true });
    const gone = await run(["open", "ama:storm:gone-k7m2x"], fake.url, {
      AMA_APP: app,
    });
    expect([gone.code, gone.stderr]).toEqual([
      1,
      "No machine has an agent gone-k7m2x.\n",
    ]);
    const other = await run(["open", "https://example.com"], fake.url, {
      AMA_APP: app,
    });
    expect([other.code, other.stderr]).toEqual([
      2,
      '"https://example.com" is no ama link, such as ama:storm:quiet-otter-k7m2x\nRun ama --help for the usage.\n',
    ]);
    const without = await run(["open", "ama:note:relay-plan-wen8j"], fake.url, {
      AMA_APP: "",
    });
    expect([without.code, without.stderr]).toEqual([
      1,
      `Ama, the desktop app, is not installed (AMA_APP is not set). The page is ${fake.url}/notes#heading=id:relay-plan-wen8j\n`,
    ]);
    await Bun.sleep(300);
    expect(await Bun.file(got).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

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
// ama status and ama logs

const STATUS_NOW = Date.parse("2026-12-05T15:00:00.000Z");

const runnerInfo = (
  patch: Partial<StatusRunnerInfo> = {},
): StatusRunnerInfo => ({
  id: "quiet-otter-k7m2x",
  machine: "storm",
  machineLabel: "storm",
  name: "status worker",
  workspace: "ama",
  harness: "claude",
  open: true,
  status: "working",
  holderPid: 4201,
  logicPid: 4202,
  holderCommit: "8c6a84c",
  logicCommit: "8c6a84c",
  needsRestart: null,
  closeReason: null,
  closedAt: null,
  createdAt: STATUS_NOW - 30 * 60_000,
  unitErrors: 0,
  metrics: { cpuPct: 1.5, rssBytes: 128 * 1024 * 1024 },
  logLink: "ama:log:runner:storm:quiet-otter-k7m2x",
  agentLink: "ama:storm:quiet-otter-k7m2x",
  ...patch,
});

const STATUS_SNAPSHOT: StatusSnapshot = {
  generatedAt: STATUS_NOW,
  liveCurrent: "bb252b8",
  liveLastGood: "8c6a84c",
  canUndo: true,
  ackedAt: 0,
  issues: [
    {
      id: "issue-1",
      kind: "runner-crashed",
      severity: "error",
      persistent: true,
      machine: "agent-1",
      title: "Runner crashed",
      detail: "exit status 1",
      at: STATUS_NOW - 5 * 60_000,
      logLink: "ama:log:runner:agent-1:crashed-1?source=unit",
    },
    {
      id: "issue-2",
      kind: "page-error",
      severity: "warn",
      persistent: false,
      machine: null,
      title: "Unhandled rejection",
      detail: "Failed to fetch",
      at: STATUS_NOW - 60_000,
      logLink: "ama:log:page:page-1a2b",
      count: 3,
    },
  ],
  servers: [
    {
      id: "local",
      machine: "storm",
      local: true,
      running: true,
      unit: "all-my-agents.service",
      pid: 1001,
      startedAt: STATUS_NOW - 2 * 3600_000,
      commit: "bb252b8",
      metrics: { cpuPct: 0.8, rssBytes: 96 * 1024 * 1024 },
      errorCount: 1,
      logLink: "ama:log:server:storm",
    },
    {
      id: "agent-1",
      machine: "agent-1",
      local: false,
      running: false,
      unit: "all-my-agents.service",
      pid: null,
      startedAt: null,
      commit: "8c6a84c",
      metrics: null,
      errorCount: 0,
      logLink: "ama:log:server:agent-1",
      note: "no dashboard service",
    },
  ],
  routines: [
    {
      machine: "storm",
      local: true,
      unit: "ama-routine-tick.service",
      active: true,
      lastAt: STATUS_NOW - 3 * 60_000,
      lastResult: "ok",
      errorCount: 2,
      logLink: "ama:log:routines:storm",
    },
    {
      machine: "agent-1",
      local: false,
      unit: null,
      active: false,
      lastAt: null,
      lastResult: null,
      errorCount: 0,
      logLink: "ama:log:routines:agent-1",
    },
  ],
  machines: [
    {
      id: "local",
      label: "storm",
      local: true,
      online: true,
      reason: null,
      retryAt: null,
      problem: null,
      ssh: null,
      session: "storm",
      platform: "linux",
      load: [0.42, 0.38, 0.31],
      diskFreeBytes: 42 * 1024 ** 3,
      diskTotalBytes: 256 * 1024 ** 3,
      liveEnabled: true,
      liveCurrent: "bb252b8",
      liveLastGood: "8c6a84c",
      liveSyncError: null,
      liveDiverged: false,
      probeNote: null,
      watchLogLink: "ama:log:watch:storm",
      liveLogLink: "ama:log:live:storm",
    },
    {
      id: "agent-1",
      label: "agent-1",
      local: false,
      online: true,
      reason: null,
      retryAt: null,
      problem: null,
      ssh: "agent-1",
      session: "agent-1",
      platform: "linux",
      load: [1.1, 0.9, 0.7],
      diskFreeBytes: 18 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      liveEnabled: true,
      liveCurrent: "8c6a84c",
      liveLastGood: "8c6a84c",
      liveSyncError: "ssh timeout",
      liveDiverged: true,
      probeNote: null,
      watchLogLink: "ama:log:watch:agent-1",
      liveLogLink: "ama:log:live:agent-1",
    },
  ],
  clients: [
    {
      id: "a1b2c3d4",
      kind: "app",
      connected: true,
      path: null,
      code: "live",
      commit: "bb252b8",
      bootstrap: 2,
      needsBootstrap: 3,
      outdatedBootstrap: true,
      since: STATUS_NOW - 10 * 60_000,
      disconnectedAt: null,
      errorCount: 1,
      warnCount: 2,
      lastErrorAt: STATUS_NOW - 2 * 60_000,
      logLink: "ama:log:app:a1b2c3d4",
    },
    {
      id: "page-1a2b",
      kind: "page",
      connected: false,
      path: "/agents/storm/quiet-otter-k7m2x",
      code: "live",
      commit: "bb252b8",
      bootstrap: null,
      needsBootstrap: null,
      outdatedBootstrap: false,
      since: STATUS_NOW - 20 * 60_000,
      disconnectedAt: STATUS_NOW - 60_000,
      errorCount: 3,
      warnCount: 0,
      lastErrorAt: STATUS_NOW - 60_000,
      logLink: "ama:log:page:page-1a2b",
    },
  ],
  subsystems: [
    {
      name: "copilot",
      label: "Copilot",
      state: "running",
      detail: "github LSP ready",
      pid: 2020,
      metrics: { cpuPct: 0.2, rssBytes: 64 * 1024 * 1024 },
      errorCount: 0,
      lastError: null,
      lastActivityAt: STATUS_NOW - 30_000,
      actions: ["restart"],
      logLink: "ama:log:subsystem:copilot",
    },
    {
      name: "quota",
      label: "Quota",
      state: "error",
      detail: "proxy unreachable",
      pid: null,
      metrics: null,
      errorCount: 2,
      lastError: "ECONNREFUSED",
      lastActivityAt: STATUS_NOW - 60_000,
      actions: ["refresh"],
      logLink: "ama:log:subsystem:quota",
    },
  ],
  runners: [
    runnerInfo({
      holderCommit: "8c6a84c",
      logicCommit: "bb252b8",
      needsRestart: "holder outdated",
    }),
    runnerInfo({
      id: "crashed-1",
      machine: "agent-1",
      machineLabel: "agent-1",
      name: null,
      workspace: null,
      harness: "codex",
      open: false,
      status: "closed",
      holderPid: null,
      logicPid: null,
      holderCommit: "8c6a84c",
      logicCommit: "8c6a84c",
      closeReason: "exited with code 1",
      closedAt: STATUS_NOW - 5 * 60_000,
      unitErrors: 4,
      metrics: null,
      logLink: "ama:log:runner:agent-1:crashed-1",
      agentLink: "ama:agent-1:crashed-1",
    }),
  ],
  totalClosedRunners: 12,
  traffic: [
    {
      machine: "agent-1",
      operation: "reading the tasks",
      calls: 42,
      sent: 18_400,
      received: 12_300_000,
      ms: 4_200,
    },
    {
      machine: "local",
      operation: "ama agent call",
      calls: 15,
      sent: 750,
      received: 4_500,
      ms: 210,
    },
  ],
};

test("status parses its flags and rejects bad arguments", () => {
  expect(parseCommand(["status"], {})).toMatchObject({
    name: "status",
    format: "md",
    status: { machine: undefined, links: false, allClosed: false },
  });
  expect(
    parseCommand(
      [
        "status",
        "--machine",
        "storm",
        "--json",
        "--links",
        "--all-closed",
        "--url",
        "http://127.0.0.1:4791",
      ],
      {},
    ),
  ).toMatchObject({
    name: "status",
    format: "json",
    status: { machine: "storm", links: true, allClosed: true },
  });
  for (const [args, message] of [
    [["status", "extra"], 'unexpected "extra"'],
    [["status", "--json", "--format", "md"], "give --json or --format"],
    [["status", "--machine", "  "], "--machine needs a machine label or ID"],
    [["status", "--unknown"], "Unknown option '--unknown'"],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
});

test("logs parses ama:log: links and shorthand targets, and rejects invalid arguments", () => {
  expect(
    parseLogTarget("ama:log:runner:storm:quiet-otter-k7m2x?source=unit"),
  ).toEqual({
    kind: "runner",
    machine: "storm",
    id: "quiet-otter-k7m2x",
    source: "unit",
  });
  expect(
    parseLogTarget(
      "ama:log:runner:storm:quiet-otter-k7m2x?source=unit",
      undefined,
      "merged",
    ),
  ).toEqual({
    kind: "runner",
    machine: "storm",
    id: "quiet-otter-k7m2x",
    source: "merged",
  });
  expect(parseLogTarget("ama:log:server:storm?source=journal")).toEqual({
    kind: "server",
    machine: "storm",
    source: "journal",
  });
  expect(parseLogTarget("ama:log:app:a1b2c3d4")).toEqual({
    kind: "app",
    id: "a1b2c3d4",
  });
  expect(parseLogTarget("ama:log:page:page-1a2b")).toEqual({
    kind: "page",
    id: "page-1a2b",
  });
  expect(parseLogTarget("ama:log:subsystem:copilot")).toEqual({
    kind: "subsystem",
    name: "copilot",
  });

  // Shorthand targets
  expect(parseLogTarget("server")).toEqual({
    kind: "server",
    machine: "local",
  });
  expect(parseLogTarget("server", "airy", "journal")).toEqual({
    kind: "server",
    machine: "airy",
    source: "journal",
  });
  expect(parseLogTarget("server/airy", undefined, "ring")).toEqual({
    kind: "server",
    machine: "airy",
    source: "ring",
  });
  expect(parseLogTarget("runner/foo-1")).toEqual({
    kind: "runner",
    machine: "local",
    id: "foo-1",
  });
  expect(parseLogTarget("runner/foo-1", "storm", "unit")).toEqual({
    kind: "runner",
    machine: "storm",
    id: "foo-1",
    source: "unit",
  });
  expect(parseLogTarget("runner/agent-1/foo-1", "agent-1", "merged")).toEqual({
    kind: "runner",
    machine: "agent-1",
    id: "foo-1",
    source: "merged",
  });
  expect(parseLogTarget("watch/agent-1")).toEqual({
    kind: "watch",
    machine: "agent-1",
  });
  expect(parseLogTarget("watch", "agent-1")).toEqual({
    kind: "watch",
    machine: "agent-1",
  });
  expect(parseLogTarget("live")).toEqual({ kind: "live", machine: "local" });
  expect(parseLogTarget("routines")).toEqual({
    kind: "routines",
    machine: "local",
  });
  expect(parseLogTarget("routines/agent-1")).toEqual({
    kind: "routines",
    machine: "agent-1",
  });
  expect(parseLogTarget("ama:log:routines:storm")).toEqual({
    kind: "routines",
    machine: "storm",
  });
  expect(parseLogTarget("live", "storm")).toEqual({
    kind: "live",
    machine: "storm",
  });
  expect(parseLogTarget("app/a1b2c3d4")).toEqual({
    kind: "app",
    id: "a1b2c3d4",
  });
  expect(parseLogTarget("page/page-1a2b")).toEqual({
    kind: "page",
    id: "page-1a2b",
  });
  expect(parseLogTarget("copilot")).toEqual({
    kind: "subsystem",
    name: "copilot",
  });
  expect(parseLogTarget("subsystem/quota")).toEqual({
    kind: "subsystem",
    name: "quota",
  });

  const parsed = parseCommand(
    [
      "logs",
      "runner/foo-1",
      "--machine",
      "storm",
      "--source",
      "unit",
      "--lines",
      "50",
      "-f",
      "--json",
      "--raw",
    ],
    {},
  );
  expect(parsed.name).toBe("logs");
  expect(parsed.logs).toEqual({
    spec: { kind: "runner", machine: "storm", id: "foo-1", source: "unit" },
    lines: 50,
    follow: true,
    json: true,
    raw: true,
  });

  for (const [args, message] of [
    [["logs"], "logs takes a TARGET or ama:log:... link"],
    [["logs", "server", "extra"], 'unexpected "extra"'],
    [["logs", "ama:log:bad"], 'invalid log link "ama:log:bad"'],
    [
      ["logs", "ama:log:server:storm", "--machine", "storm"],
      "--machine cannot be used with an ama:log: link",
    ],
    [
      ["logs", "runner/foo-1", "--source", "journal"],
      '--source for a runner must be runner, unit, or merged, not "journal"',
    ],
    [
      ["logs", "server", "--source", "unit"],
      '--source for a server must be ring or journal, not "unit"',
    ],
    [
      ["logs", "copilot", "--source", "ring"],
      "--source is not supported for subsystem logs",
    ],
    [["logs", "watch"], "watch needs a machine"],
    [
      ["logs", "runner/storm/foo-1", "--machine", "airy"],
      'conflicting with --machine "airy"',
    ],
    [["logs", "copilot", "--machine", "storm"], "--machine is not used"],
    [["logs", "app/a1", "--machine", "storm"], "--machine is not used"],
    [["logs", "subsystem/nope"], 'unknown subsystem "nope"'],
    [["logs", "mystery"], 'unknown log target "mystery"'],
    [["logs", "runner/.."], 'invalid log target "runner/.."'],
    [["logs", "server", "--machine", ".."], 'invalid log target "server"'],
    [["logs", "app/UPPER"], 'invalid log target "app/UPPER"'],
    [
      ["logs", "server", "--lines", "0"],
      "--lines needs a positive whole number",
    ],
    [
      ["logs", "server", "--lines", "abc"],
      "--lines needs a positive whole number",
    ],
  ] as [string[], string][]) {
    expect(() => parseCommand(args, {})).toThrow(message);
  }
});

test("statusMarkdown and filterStatusByMachine render components, issues, and ama:log: links", () => {
  const md = statusMarkdown(
    STATUS_SNAPSHOT,
    new URL("http://127.0.0.1:4781"),
    STATUS_NOW,
    { links: true },
  );
  expect(md).toContain(
    "All My Agents status. Page: http://127.0.0.1:4781/status",
  );
  expect(md).toContain(
    "Live: `bb252b8` · last-good `8c6a84c` · undo available | Health: 2 issues (1 persistent, 1 transient)",
  );
  expect(md).toContain(
    "- **[error, persistent]** `agent-1` Runner crashed: exit status 1 — `ama:log:runner:agent-1:crashed-1?source=unit` · 5 min ago",
  );
  expect(md).toContain(
    "- **[warn, transient]** Unhandled rejection (3x): Failed to fetch — `ama:log:page:page-1a2b` · 1 min ago",
  );
  expect(md).toContain("`ama:log:server:storm`");
  expect(md).toContain(
    "| storm (local) | active | 3 min ago · ok | 2 | `ama:log:routines:storm` |",
  );
  expect(md).toContain("| agent-1 | not set up | — | — | — |");
  expect(md).toContain("[routines' timer storm](ama:log:routines:storm)");
  expect(md).toContain("`ama:log:watch:agent-1` `ama:log:live:agent-1`");
  expect(md).toContain("diverged");
  expect(md).toContain("outdated bootstrap (needs 3)");
  expect(md).toContain("`ama:log:subsystem:copilot`");
  expect(md).toContain("holder `8c6a84c` / logic `bb252b8`");
  expect(md).toContain("restart: holder outdated");
  expect(md).toContain("4 unit err");
  expect(md).toContain("reason: exited with code 1");
  expect(md).toContain(
    "1 recent closed of 12 total (use --all-closed for all)",
  );
  expect(md).toContain("## Traffic");
  expect(md).toContain(
    "| agent-1 | reading the tasks | 42 | 18.4 kB | 12.3 MB | 4.2 s |",
  );
  expect(md).toContain(
    "| local | ama agent call | 15 | 750 B | 4.5 kB | 210 ms |",
  );
  expect(md).toContain("## Log links");
  expect(md).toContain(
    "[server storm · journal](ama:log:server:storm?source=journal)",
  );
  expect(md).toContain(
    "[runner crashed-1 · unit](ama:log:runner:agent-1:crashed-1?source=unit)",
  );
  // Local runners (machine: "local", machineLabel: "storm") use machineLabel in unit log links.
  const localUnitErrSnap = {
    ...STATUS_SNAPSHOT,
    runners: STATUS_SNAPSHOT.runners.map((r) =>
      r.id === "quiet-otter-k7m2x"
        ? { ...r, machine: "local", machineLabel: "storm", unitErrors: 2 }
        : r,
    ),
  };
  const localUnitErrMd = statusMarkdown(
    localUnitErrSnap,
    new URL("http://127.0.0.1:4781"),
    STATUS_NOW,
    { links: true },
  );
  expect(localUnitErrMd).toContain(
    "`ama:log:runner:storm:quiet-otter-k7m2x` `ama:log:runner:storm:quiet-otter-k7m2x?source=unit`",
  );
  expect(localUnitErrMd).toContain(
    "[runner quiet-otter-k7m2x (status worker) · unit](ama:log:runner:storm:quiet-otter-k7m2x?source=unit)",
  );
  expect(localUnitErrMd).not.toContain("ama:log:runner:local:");

  // Oversized multi-line needsRestart reasons stay concise in the Markdown table.
  const longRestartSnap = {
    ...STATUS_SNAPSHOT,
    runners: STATUS_SNAPSHOT.runners.map((r) =>
      r.id === "quiet-otter-k7m2x"
        ? { ...r, needsRestart: `line1\n${"x".repeat(300)}` }
        : r,
    ),
  };
  const longRestartMd = statusMarkdown(
    longRestartSnap,
    new URL("http://127.0.0.1:4781"),
    STATUS_NOW,
  );
  expect(longRestartMd).toContain(`restart: line1 ${"x".repeat(113)}…`);
  expect(longRestartMd).not.toContain("x".repeat(200));

  // Filtering by remote machine drops local clients, subsystems, and null-machine issues.
  const remoteOnly = filterStatusByMachine(STATUS_SNAPSHOT, "agent-1");
  expect(remoteOnly.machines.map((m) => m.label)).toEqual(["agent-1"]);
  expect(remoteOnly.servers.map((s) => s.machine)).toEqual(["agent-1"]);
  expect(remoteOnly.runners.map((r) => r.id)).toEqual(["crashed-1"]);
  expect(remoteOnly.issues.map((i) => i.id)).toEqual(["issue-1"]);
  expect(remoteOnly.clients).toEqual([]);
  expect(remoteOnly.subsystems).toEqual([]);
  expect(remoteOnly.traffic.map((t) => t.machine)).toEqual(["agent-1"]);

  // Filtering by local machine label keeps local clients, subsystems, and null-machine issues.
  const localOnly = filterStatusByMachine(STATUS_SNAPSHOT, "storm");
  expect(localOnly.machines.map((m) => m.label)).toEqual(["storm"]);
  expect(localOnly.clients.length).toBe(2);
  expect(localOnly.subsystems.length).toBe(2);
  expect(localOnly.issues.map((i) => i.id)).toEqual(["issue-2"]);
  expect(localOnly.traffic.map((t) => t.machine)).toEqual(["local"]);

  // Traffic section caps at the 15 largest entries by received bytes.
  const manyTraffic = Array.from({ length: 18 }, (_, i) => ({
    machine: "agent-1",
    operation: `op-${i + 1}`,
    calls: 1,
    sent: 100,
    received: (18 - i) * 10_000,
    ms: 50,
  }));
  const cappedMd = statusMarkdown(
    { ...STATUS_SNAPSHOT, traffic: manyTraffic },
    new URL("http://127.0.0.1:4781"),
    STATUS_NOW,
  );
  expect(cappedMd).toContain("## Traffic (top 15 of 18)");
  expect(cappedMd).toContain("| agent-1 | op-15 |");
  expect(cappedMd).not.toContain("| agent-1 | op-16 |");

  // Machine-filtered Markdown omits the global totalClosedRunners count.
  const remoteMd = statusMarkdown(
    remoteOnly,
    new URL("http://127.0.0.1:4781"),
    STATUS_NOW,
    { machine: "agent-1" },
  );
  expect(remoteMd).toContain(
    "0 open, 1 recent closed (use --all-closed for all)",
  );
  expect(remoteMd).not.toContain("of 12 total");

  // Unknown machine fails with exit 2 and lists known machines.
  expect(() => filterStatusByMachine(STATUS_SNAPSHOT, "stom")).toThrow(
    'no machine "stom": give one of storm, agent-1',
  );
});

test("stripAnsi and formatLogEntry handle plain, SGR-only, and raw modes", () => {
  const colored = "\x1b]0;pwned\x07\x1b[2J\x1b[31mFAIL\x1b[0m \x07boom\r\n";
  expect(stripAnsi(colored)).toBe("FAIL boom\n");
  expect(stripAnsi(colored, { keepSgr: true })).toBe(
    "\x1b[31mFAIL\x1b[0m boom\n",
  );
  const ts = new Date(2026, 11, 5, 16, 4, 9).getTime();
  expect(
    formatLogEntry(
      { ts, level: "error", source: "unit", text: colored },
      "plain",
    ),
  ).toBe("2026-12-05 16:04:09 [unit] ERROR FAIL boom");
  expect(
    formatLogEntry(
      { ts, level: "error", source: "unit", text: colored },
      "sgr",
    ),
  ).toBe("2026-12-05 16:04:09 [unit] ERROR \x1b[31mFAIL\x1b[0m boom");
  expect(
    formatLogEntry(
      { ts, level: "warn", source: "runner", text: colored },
      "raw",
    ),
  ).toBe(
    "2026-12-05 16:04:09 [runner] WARN \x1b]0;pwned\x07\x1b[2J\x1b[31mFAIL\x1b[0m \x07boom",
  );
  expect(
    formatLogEntry(
      { ts: null, level: "info", source: "srv\x1b[2J", text: "ok" },
      "plain",
    ),
  ).toBe("[srv] ok");
  expect(
    formatLogEntry(
      {
        ts: null,
        level: "info",
        source: "srv\x1b[2J",
        text: "\x1b[32mok\x1b[0m",
      },
      "sgr",
    ),
  ).toBe("[srv] \x1b[32mok\x1b[0m");
});

test("ama status fetches /api/status, supports --json, --machine, and --all-closed pagination", async () => {
  const extraClosed1 = runnerInfo({
    id: "old-1",
    open: false,
    status: "closed",
    closeReason: "done",
    closedAt: STATUS_NOW - 86_400_000,
    logLink: "ama:log:runner:storm:old-1",
    agentLink: "ama:storm:old-1",
  });
  const extraClosed2 = runnerInfo({
    id: "old-2",
    open: false,
    status: "closed",
    closeReason: "done",
    closedAt: STATUS_NOW - 2 * 86_400_000,
    logLink: "ama:log:runner:storm:old-2",
    agentLink: "ama:storm:old-2",
  });
  const fake = fakeDashboard((path, url) => {
    if (path === "/api/status") return Response.json(STATUS_SNAPSHOT);
    if (path === "/api/status/runners") {
      const offset = Number(url.searchParams.get("offset") ?? "0");
      if (offset === 0) {
        return Response.json({
          runners: [STATUS_SNAPSHOT.runners[1], extraClosed1],
          total: 3,
          offset: 0,
          limit: 50,
          hasMore: true,
        });
      }
      return Response.json({
        runners: [extraClosed2],
        total: 3,
        offset: 2,
        limit: 50,
        hasMore: false,
      });
    }
    return new Response("Not found", { status: 404 });
  });

  const md = await run(["status"], fake.url);
  expect([md.code, md.stderr]).toEqual([0, ""]);
  expect(md.stdout).toContain("All My Agents status.");
  expect(md.stdout).toContain("ama:log:runner:agent-1:crashed-1?source=unit");
  expect(md.stdout).toContain("ama:log:server:storm");
  expect(md.stdout).toContain("ama:log:subsystem:copilot");

  const json = await run(
    ["status", "--machine", "agent-1", "--json"],
    fake.url,
  );
  expect([json.code, json.stderr]).toEqual([0, ""]);
  const parsed = JSON.parse(json.stdout) as StatusSnapshot;
  expect(parsed.machines.map((m) => m.label)).toEqual(["agent-1"]);
  expect(parsed.runners.map((r) => r.id)).toEqual(["crashed-1"]);
  expect(parsed.issues.map((i) => i.id)).toEqual(["issue-1"]);

  const allClosed = await run(["status", "--all-closed", "--json"], fake.url);
  expect([allClosed.code, allClosed.stderr]).toEqual([0, ""]);
  const merged = JSON.parse(allClosed.stdout) as StatusSnapshot;
  expect(merged.runners.map((r) => r.id)).toEqual([
    "quiet-otter-k7m2x",
    "crashed-1",
    "old-1",
    "old-2",
  ]);
  expect(merged.totalClosedRunners).toBe(3);

  // --machine + --all-closed forwards machine query param to /api/status/runners.
  const byMachineAll = await run(
    ["status", "--machine", "agent-1", "--all-closed", "--json"],
    fake.url,
  );
  expect([byMachineAll.code, byMachineAll.stderr]).toEqual([0, ""]);

  // Unknown --machine exits with 2 and skips /api/status/runners even with --all-closed.
  const typo = await run(
    ["status", "--machine", "stom", "--all-closed"],
    fake.url,
  );
  expect(typo.code).toBe(2);
  expect(typo.stderr).toContain(
    'no machine "stom": give one of storm, agent-1',
  );

  expect(fake.seen.map((s) => s.path)).toEqual([
    "/api/status",
    "/api/status",
    "/api/status",
    "/api/status/runners?closed=all&limit=50&offset=0",
    "/api/status/runners?closed=all&limit=50&offset=2",
    "/api/status",
    "/api/status/runners?closed=all&limit=50&offset=0&machine=agent-1",
    "/api/status/runners?closed=all&limit=50&offset=2&machine=agent-1",
    "/api/status",
  ]);
  stopFake();

  // A stalled offset stops promptly and reports distinct closed runners shown.
  const stalled = fakeDashboard((path) => {
    if (path === "/api/status") {
      return Response.json({
        ...STATUS_SNAPSHOT,
        runners: [STATUS_SNAPSHOT.runners[0]],
      });
    }
    if (path === "/api/status/runners") {
      return Response.json({
        runners: [extraClosed1],
        total: 500,
        offset: 0,
        limit: 50,
        hasMore: true,
      });
    }
    return new Response("Not found", { status: 404 });
  });
  const capped = await run(["status", "--all-closed"], stalled.url);
  expect(capped.code).toBe(0);
  // Server returned extraClosed1 twice across two pages; distinct closed count is 1.
  expect(capped.stderr).toBe(
    "Showing 1 of 500 closed runners; the list stops here.\n",
  );
  expect(stalled.seen.map((s) => s.path)).toEqual([
    "/api/status",
    "/api/status/runners?closed=all&limit=50&offset=0",
    "/api/status/runners?closed=all&limit=50&offset=1",
  ]);
  stopFake();

  // An empty page that still says hasMore: true stops and warns on stderr.
  const emptyMore = fakeDashboard((path) => {
    if (path === "/api/status") return Response.json(STATUS_SNAPSHOT);
    if (path === "/api/status/runners") {
      return Response.json({
        runners: [],
        total: 12,
        offset: 0,
        limit: 50,
        hasMore: true,
      });
    }
    return new Response("Not found", { status: 404 });
  });
  const emptyCapped = await run(["status", "--all-closed"], emptyMore.url);
  expect(emptyCapped.code).toBe(0);
  expect(emptyCapped.stderr).toBe(
    "Showing 1 of 12 closed runners; the list stops here.\n",
  );
}, 15_000);

test("ama logs fetches ama:log: links and shorthands, handles --raw, --json, and errors", async () => {
  const ts = Date.UTC(2026, 11, 5, 12, 30, 0);
  const chunk: LogChunk = {
    entries: [
      { ts, level: "info", source: "unit", text: "\x1b[32mstarted\x1b[0m" },
      { ts, level: "error", source: "unit", text: "boom" },
    ],
    hasMore: false,
    nextBefore: null,
    tailCursor: "2",
    note: "truncated to 25 lines",
  };
  const fake = fakeDashboard((path) => {
    if (path.startsWith("/api/status/logs/")) return Response.json(chunk);
    return new Response("Not found", { status: 404 });
  });

  const byLink = await run(
    [
      "logs",
      "ama:log:runner:storm:quiet-otter-k7m2x?source=unit",
      "--lines",
      "25",
    ],
    fake.url,
    { TZ: "UTC" },
  );
  expect(byLink.code).toBe(0);
  expect(byLink.stdout).toBe(
    [
      "2026-12-05 12:30:00 [unit] started",
      "2026-12-05 12:30:00 [unit] ERROR boom",
      "",
    ].join("\n"),
  );
  expect(byLink.stderr).toBe("truncated to 25 lines\n");
  expect(fake.seen[0]?.path).toBe(
    "/api/status/logs/runner/storm/quiet-otter-k7m2x?source=unit&lines=25",
  );

  // --raw preserves ANSI even when piped.
  const raw = await run(["logs", "copilot", "--raw"], fake.url);
  expect(raw.code).toBe(0);
  expect(raw.stdout).toContain("\x1b[32mstarted\x1b[0m");
  expect(fake.seen[1]?.path).toBe("/api/status/logs/subsystem/copilot");

  // --json outputs the raw LogChunk JSON.
  const json = await run(
    ["logs", "server", "--source", "journal", "--json"],
    fake.url,
  );
  expect([json.code, json.stderr]).toEqual([0, ""]);
  expect(JSON.parse(json.stdout)).toEqual(chunk);
  expect(fake.seen[2]?.path).toBe(
    "/api/status/logs/server/local?source=journal",
  );

  // Default runner source omits ?source=runner (matching logApiPath).
  const runnerDefault = await run(
    ["logs", "runner/foo-1", "--source", "runner"],
    fake.url,
  );
  expect(runnerDefault.code).toBe(0);
  expect(fake.seen[3]?.path).toBe("/api/status/logs/runner/local/foo-1");

  // app and page links route cleanly.
  expect((await run(["logs", "ama:log:app:a1b2c3d4"], fake.url)).code).toBe(0);
  expect(fake.seen[4]?.path).toBe("/api/status/logs/app/a1b2c3d4");
  expect((await run(["logs", "ama:log:page:page-1a2b"], fake.url)).code).toBe(
    0,
  );
  expect(fake.seen[5]?.path).toBe("/api/status/logs/page/page-1a2b");
  stopFake();

  // HTTP error handling: 400 or 404 with JSON error -> exit 2; 404 without JSON -> exit 1.
  const bad400 = fakeDashboard(() =>
    Response.json({ error: "invalid lines parameter" }, { status: 400 }),
  );
  const badReq = await run(["logs", "runner/nope"], bad400.url);
  expect([badReq.code, badReq.stderr]).toEqual([
    2,
    "invalid lines parameter\nRun ama --help for the usage.\n",
  ]);
  stopFake();

  const bad404 = fakeDashboard(() =>
    Response.json({ error: 'unknown runner "nope"' }, { status: 404 }),
  );
  const notFound = await run(["logs", "runner/nope"], bad404.url);
  expect([notFound.code, notFound.stderr]).toEqual([
    2,
    'unknown runner "nope"\nRun ama --help for the usage.\n',
  ]);
  stopFake();

  const old = fakeDashboard(() => new Response("Not found", { status: 404 }));
  const oldServer = await run(["logs", "server"], old.url);
  expect(oldServer.code).toBe(1);
  expect(oldServer.stderr).toContain("It may run an older version.");
}, 15_000);

test("ama logs --follow streams SSE entries (including CRLF), drops unfinished EOF events, reports stream end and HTTP errors, and exits 0 on SIGINT", async () => {
  const ts1 = Date.UTC(2026, 11, 5, 14, 0, 0);
  const ts2 = Date.UTC(2026, 11, 5, 14, 0, 1);
  const ts3 = Date.UTC(2026, 11, 5, 14, 0, 2);
  const initial: LogChunk = {
    entries: [{ ts: ts1, level: "info", source: "runner", text: "booted" }],
    hasMore: false,
    nextBefore: null,
    tailCursor: "cur-1",
  };
  const fake = fakeDashboard((path) => {
    if (path === "/api/status/logs/runner/storm/foo-1") {
      return Response.json(initial);
    }
    if (path === "/api/status/logs/runner/storm/foo-1/stream") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Heartbeat comment + split event across two chunks + CRLF lines + note + second entry + unfinished trailing event.
          const e2 = JSON.stringify({
            ts: ts2,
            level: "warn",
            source: "runner",
            text: "\x1b[33mslow\x1b[0m",
          });
          const e3 = JSON.stringify({
            ts: ts3,
            level: "error",
            source: "unit",
            text: "stopped",
          });
          const unfinished = JSON.stringify({
            ts: ts3,
            level: "info",
            source: "unit",
            text: "partial-should-not-print",
          });
          controller.enqueue(
            encoder.encode(`: keepalive\r\n\r\nevent: entry\r\nda`),
          );
          await Bun.sleep(10);
          controller.enqueue(
            encoder.encode(
              `ta: ${e2}\r\n\r\nevent: note\r\ndata: ${JSON.stringify({ note: "stream rotated" })}\r\n\r\nevent: entry\r\ndata: ${e3}\r\n\r\nevent: entry\r\ndata: ${unfinished}`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("Not found", { status: 404 });
  });

  // When the server ends the stream, complete entries print, unfinished EOF event is dropped, and exit code is 1.
  const textRes = await run(
    ["logs", "ama:log:runner:storm:foo-1?source=merged", "--follow"],
    fake.url,
    { TZ: "UTC" },
  );
  expect(textRes.code).toBe(1);
  expect(textRes.stdout).toBe(
    [
      "2026-12-05 14:00:00 [runner] booted",
      "2026-12-05 14:00:01 [runner] WARN slow",
      "2026-12-05 14:00:02 [unit] ERROR stopped",
      "",
    ].join("\n"),
  );
  expect(textRes.stderr).toBe("stream rotated\nThe log stream ended.\n");
  expect(fake.seen.map((s) => s.path)).toEqual([
    "/api/status/logs/runner/storm/foo-1?source=merged",
    "/api/status/logs/runner/storm/foo-1/stream?source=merged&after=cur-1",
  ]);

  // --follow --json outputs NDJSON LogEntry lines and notes/end on stderr.
  const ndjsonRes = await run(
    ["logs", "runner/storm/foo-1", "-f", "--json"],
    fake.url,
  );
  expect(ndjsonRes.code).toBe(1);
  expect(ndjsonRes.stderr).toBe("stream rotated\nThe log stream ended.\n");
  const lines = ndjsonRes.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines).toEqual([
    { ts: ts1, level: "info", source: "runner", text: "booted" },
    { ts: ts2, level: "warn", source: "runner", text: "\x1b[33mslow\x1b[0m" },
    { ts: ts3, level: "error", source: "unit", text: "stopped" },
  ]);
  stopFake();

  // Stream HTTP errors: 404 with JSON error -> exit 2; 500 -> exit 1.
  let streamStatus = 404;
  const badStream = fakeDashboard((path) => {
    if (path === "/api/status/logs/runner/storm/foo-1") {
      return Response.json(initial);
    }
    if (streamStatus === 404) {
      return Response.json({ error: "runner gone" }, { status: 404 });
    }
    return Response.json({ error: "stream failed" }, { status: 500 });
  });
  const s404 = await run(
    ["logs", "runner/storm/foo-1", "--follow"],
    badStream.url,
  );
  expect(s404.code).toBe(2);
  expect(s404.stderr).toContain("runner gone");

  streamStatus = 500;
  const s500 = await run(
    ["logs", "runner/storm/foo-1", "--follow"],
    badStream.url,
  );
  expect(s500.code).toBe(1);
  expect(s500.stderr).toContain("500: stream failed");
  stopFake();

  // SIGINT during an active --follow exits cleanly with code 0 and empty stderr.
  const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const liveStream = fakeDashboard((path) => {
    if (path === "/api/status/logs/runner/storm/foo-1") {
      return Response.json(initial);
    }
    if (path === "/api/status/logs/runner/storm/foo-1/stream") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller);
          controller.enqueue(
            encoder.encode(
              `event: entry\ndata: ${JSON.stringify({ ts: ts2, level: "info", source: "runner", text: "live-tick" })}\n\n`,
            ),
          );
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("Not found", { status: 404 });
  });

  const proc = Bun.spawn(
    ["bun", MAIN, "logs", "runner/storm/foo-1", "--follow"],
    {
      env: { ...process.env, AMA_URL: liveStream.url, TZ: "UTC" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes("live-tick")) {
      const { value, done } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
    }
    proc.kill("SIGINT");
    const [rest, stderr, code] = await Promise.all([
      (async () => {
        let tail = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          tail += decoder.decode(value, { stream: true });
        }
        return tail;
      })(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(output + rest).toContain("2026-12-05 14:00:01 [runner] live-tick");
  } finally {
    reader.releaseLock();
    for (const c of streamControllers) {
      try {
        c.close();
      } catch {
        // Stream already cancelled on disconnect.
      }
    }
  }
}, 15_000);

test("a command's --help prints its entries of its usage text, and the notes after them", () => {
  const usage = `Usage:
  ama agents [FILTERS]
      Prints the agents.
  ama label add|remove NAME
      Adds or removes a label.

Filters: --show and --label.`;
  const group = `Usage:
  ama agent read ID
      Prints replies.
  ama agent get ID
      Prints the record.

Exit codes: 0 done.`;
  const help = (...args: string[]) =>
    commandHelp(args, { agent: group }, usage);
  expect(help("agents", "--help")).toBe(
    "Usage:\n  ama agents [FILTERS]\n      Prints the agents.\n\nFilters: --show and --label.",
  );
  // A word of "add|remove", and an ID that no head names.
  expect(help("label", "remove", "-h")).toStartWith(
    "Usage:\n  ama label add|remove NAME",
  );
  expect(help("agent", "read", "abc123", "--turns", "2", "--help")).toBe(
    "Usage:\n  ama agent read ID\n      Prints replies.\n\nExit codes: 0 done.",
  );
  // The group's word alone: its whole usage.
  expect(help("agent", "--help")).toBe(group);
  // No help flag, one after --, a word that names nothing, no command.
  expect(help("agents")).toBeNull();
  expect(help("agent", "prompt", "abc", "--", "--help")).toBeNull();
  expect(help("bogus", "--help")).toBeNull();
  expect(help("--help")).toBeNull();
});
