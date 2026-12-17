import { expect, test } from "bun:test";
import type { AgentSummary } from "../ai/summary.ts";
import type { TaskStatus } from "../conversation/tasks.ts";
import { record } from "../server/fixtures/record.ts";
import { agentOf, type RecordView } from "../server/records.ts";
import type { AgentView, State, TargetView } from "../server/state.ts";
import {
  ALL_STATUSES,
  agentAge,
  buildView,
  cacheClock,
  cacheLeftText,
  cacheState,
  contextLabel,
  contextTitle,
  countLabels,
  countUnread,
  DEFAULT_FILTERS,
  type Filters,
  filtersQuery,
  findMachine,
  formatStaleAge,
  formatStaleInput,
  labelError,
  PRESETS,
  parseFilters,
  parseStaleAge,
  readSort,
  shortFolder,
  shortModel,
  shortSession,
  stateLabel,
  statusOf,
  tasksLine,
  unknownNames,
  viewJson,
  WAITING_RUNS,
  workspaceFilterStands,
} from "./view.ts";

const NOW = Date.parse("2026-11-02T12:00:00Z");
const HOUR = 3_600_000;

function agent(
  pane: string,
  patch: Partial<RecordView> = {},
  extra: Partial<AgentView> = {},
): AgentView {
  return {
    record: {
      id: pane,
      workspaceId: pane.split(":")[0] ?? "w1",
      harness: "claude",
      status: "idle",
      seq: 1,
      unread: false,
      runner: agentOf(record({})).runner,
      ...patch,
    },
    order: 0,
    lastActivity: NOW - HOUR,
    summary: null,
    manualStatus: null,
    silenced: false,
    labels: [],
    ruleLabels: [],
    aiLabels: [],
    pins: [],
    question: null,
    context: null,
    model: null,
    tasks: null,
    cleanup: null,
    harnessSwitch: null,
    restart: null,
    outdated: false,
    progress: null,
    error: null,
    ...extra,
  };
}

const summary = (
  status: AgentSummary["status"],
  work = "Some work",
): AgentView["summary"] => ({
  summary: { work, status, next: "Next step.", links: [] },
  ranAt: NOW - 2 * HOUR,
  lastActivity: NOW - 2 * HOUR,
  stateChangeSeq: 1,
  effort: "low",
  runMs: 1000,
});

function target(
  id: string,
  label: string,
  agents: AgentView[],
  patch: Partial<TargetView> = {},
): TargetView {
  return {
    id,
    label,
    status: "online",
    error: null,
    retryAt: null,
    workspaces: [ws("w1", "alpha"), ws("w2", "beta")],
    agents,
    ...patch,
  };
}

const ws = (id: string, label: string, labels: string[] = []) => ({
  id,
  label,
  number: Number(id.slice(1)),
  folder: "/work",
  labels,
  line: null,
  progress: null,
  error: null,
});

/**
 * storm: w1:p1 working, w1:p2 done (10 days idle, named "release notes"), w2:p1
 * needs you and unread. Herdr lists w2:p1 first. agent-1: w1:p1 not
 * summarized.
 */
function state(): State {
  return {
    staleDays: 7,
    showSubAgents: false,
    autoSummaries: false,
    staleDaysOverride: null,
    targets: [
      target("local", "storm", [
        agent("w1:p1", { status: "working" }, { order: 1 }),
        agent(
          "w1:p2",
          { name: "release notes" },
          {
            order: 2,
            summary: summary("done"),
            lastActivity: NOW - 240 * HOUR,
          },
        ),
        agent(
          "w2:p1",
          { name: "reviewer", unread: true },
          {
            order: 0,
            summary: summary("needs_you", "Review the PR"),
            lastActivity: NOW - 3 * HOUR,
          },
        ),
      ]),
      target("d8f90e", "agent-1", [
        agent("w1:p1", {}, { lastActivity: NOW - 2 * HOUR }),
      ]),
    ],
    clippy: null,
  };
}

const ids = (filters: Partial<Filters>) =>
  buildView(state(), { ...DEFAULT_FILTERS, ...filters }, NOW).shown.map(
    (r) => `${r.target.label}:${r.agent.record.id}`,
  );

test("the view leaves Clippy out: no row, no count, and no group of its own", () => {
  const all = { ...DEFAULT_FILTERS, statuses: ALL_STATUSES };
  const clippy = { target: "local", agent: "w2:p1" };
  const view = buildView({ ...state(), clippy }, all, NOW);
  const names = view.rows.map((r) => `${r.target.label}:${r.agent.record.id}`);
  expect(names).not.toContain("storm:w2:p1");
  // An agent of the same ID on another machine is not Clippy.
  expect(names).toContain("agent-1:w1:p1");
  expect(view.groups.map((g) => g.key)).not.toContain("workspace local w2");
  expect(buildView(state(), all, NOW).rows.length).toBe(view.rows.length + 1);
});

test("a routine's run that waits heads the overview, and another run does not show (D39)", () => {
  const all = { ...DEFAULT_FILTERS, statuses: ALL_STATUSES };
  const runOf = (t: { label: string }, a: AgentView) =>
    t.label !== "storm"
      ? null
      : a.record.id === "w1:p1"
        ? "waits"
        : a.record.id === "w1:p2"
          ? "hides"
          : null;
  for (const group of ["workspace", "none"] as const) {
    const view = buildView(state(), { ...all, group }, NOW, undefined, runOf);
    const [first] = view.groups;
    expect(first?.label).toBe(WAITING_RUNS);
    expect(first?.rows.map((r) => r.agent.record.id)).toEqual(["w1:p1"]);
    expect(view.rows.map((r) => r.agent.record.id)).not.toContain("w1:p2");
  }
});

test("attention and work overlap without duplicating an agent or exposing silenced rows", () => {
  const working = agentOf(record({ activity: "working" }));
  const pending = agent("w1:p1", working, {
    summary: summary("needs_you"),
    outdated: true,
  });
  const s = state();
  s.targets = [target("local", "storm", [pending])];
  const shown = (statuses: Filters["statuses"]) =>
    viewJson(s, { ...DEFAULT_FILTERS, statuses }, NOW);
  expect(shown(["working"]).shown).toBe(1);
  expect(shown(["needs_you"]).groups[0]?.agents[0]?.attention).toBe("inferred");
  expect(shown(["working", "needs_you"]).shown).toBe(1);
  expect(shown(["working"]).counts).toMatchObject({ working: 1, needs_you: 1 });
  pending.manualStatus = "done";
  expect(shown(["needs_you"]).shown).toBe(0);
  pending.record.status = "blocked";
  expect(shown(["blocked"]).groups[0]?.agents[0]).toMatchObject({
    working: true,
    attention: "request",
  });
  pending.silenced = true;
  expect(shown(["working", "blocked", "needs_you"]).shown).toBe(0);
});

test("Herdr's blocked and working win over the AI status", () => {
  expect(statusOf(agent("w1:p1", { status: "blocked" }))).toBe("blocked");
  expect(
    statusOf(
      agent("w1:p1", { status: "working" }, { summary: summary("done") }),
    ),
  ).toBe("working");
  expect(statusOf(agent("w1:p1", {}, { summary: summary("done") }))).toBe(
    "done",
  );
  expect(statusOf(agent("w1:p1"))).toBe("unsummarized");
});

test("a status set by hand wins over Herdr and the AI", () => {
  expect(
    statusOf(
      agent(
        "w1:p1",
        { status: "blocked" },
        { summary: summary("needs_you"), manualStatus: "done" },
      ),
    ),
  ).toBe("done");
  expect(statusOf(agent("w1:p1", {}, { manualStatus: "in_progress" }))).toBe(
    "in_progress",
  );
});

test("a silence wins over every status, and only status=silenced shows the agent", () => {
  expect(
    statusOf(
      agent(
        "w1:p1",
        { status: "blocked" },
        { manualStatus: "done", silenced: true },
      ),
    ),
  ).toBe("silenced");
  const s: State = {
    staleDays: 7,
    showSubAgents: false,
    autoSummaries: false,
    staleDaysOverride: null,
    clippy: null,
    targets: [
      target("local", "storm", [
        agent("w1:p1", {}, { silenced: true }),
        agent("w1:p2"),
      ]),
    ],
  };
  const panes = (query: string) =>
    buildView(
      s,
      parseFilters(new URLSearchParams(query)).filters,
      NOW,
    ).shown.map((r) => r.agent.record.id);
  expect(panes("")).toEqual(["w1:p2"]);
  expect(panes("show=all")).toEqual(["w1:p2"]);
  expect(panes("status=silenced")).toEqual(["w1:p1"]);
  expect(filtersQuery(DEFAULT_FILTERS)).toBe("show=all");
});

test("the default view shows every agent, newest first", () => {
  expect(ids({})).toEqual([
    "storm:w1:p1",
    "agent-1:w1:p1",
    "storm:w2:p1",
    "storm:w1:p2",
  ]);
});

test("filters by status, machine, workspace, search, and staleness", () => {
  expect(ids({ statuses: ["needs_you", "done"] })).toEqual([
    "storm:w2:p1",
    "storm:w1:p2",
  ]);
  // A machine by label or ID.
  expect(ids({ machine: "agent-1" })).toEqual(["agent-1:w1:p1"]);
  expect(ids({ machine: "d8f90e" })).toEqual(["agent-1:w1:p1"]);
  expect(ids({ workspace: "storm:w2" })).toEqual(["storm:w2:p1"]);
  expect(ids({ workspace: "local:w1" })).toEqual([
    "storm:w1:p1",
    "storm:w1:p2",
  ]);
  expect(ids({ search: "REVIEW" })).toEqual(["storm:w2:p1"]);
  expect(ids({ search: "release" })).toEqual(["storm:w1:p2"]);
  expect(ids({ hideStale: true })).not.toContain("storm:w1:p2");
  // A name that matches nothing shows nothing.
  expect(ids({ machine: "tuxedo" })).toEqual([]);
});

test("sorts by oldest activity, status, workspace, and Herdr's order", () => {
  expect(ids({ sort: "date-asc" })).toEqual([
    "storm:w1:p2",
    "storm:w2:p1",
    "agent-1:w1:p1",
    "storm:w1:p1",
  ]);
  expect(ids({ sort: "status" })).toEqual([
    "storm:w1:p1",
    "storm:w2:p1",
    "storm:w1:p2",
    "agent-1:w1:p1",
  ]);
  expect(ids({ sort: "workspace" })).toEqual([
    "agent-1:w1:p1",
    "storm:w1:p1",
    "storm:w1:p2",
    "storm:w2:p1",
  ]);
  expect(ids({ sort: "workspace-order" })).toEqual([
    "agent-1:w1:p1",
    "storm:w2:p1",
    "storm:w1:p1",
    "storm:w1:p2",
  ]);
});

test("the sort by workspace activity keeps Herdr's order in a workspace", () => {
  // Only shown agents count: with storm's working w1:p1 hidden, its alpha
  // workspace has only w1:p2, idle for 10 days, so it comes last.
  expect(
    ids({
      sort: "workspace-activity",
      statuses: ["needs_you", "done", "unsummarized"],
    }),
  ).toEqual(["agent-1:w1:p1", "storm:w2:p1", "storm:w1:p2"]);
  const s = state();
  // storm's w1:p2 is now its workspace's newest agent, but Herdr lists it after w1:p1.
  const p2 = s.targets[0]?.agents.find((a) => a.record.id === "w1:p2");
  if (p2) p2.lastActivity = NOW - HOUR / 2;
  const sorted = (filters: Partial<Filters>) =>
    buildView(s, { ...DEFAULT_FILTERS, ...filters }, NOW).shown.map(
      (r) => `${r.target.label}:${r.agent.record.id}`,
    );
  expect(sorted({ sort: "workspace-activity" })).toEqual([
    "storm:w1:p1",
    "storm:w1:p2",
    "agent-1:w1:p1",
    "storm:w2:p1",
  ]);
  // Workspaces without a known last activity come last, in workspace order.
  for (const t of s.targets) for (const a of t.agents) a.lastActivity = null;
  expect(sorted({ sort: "workspace-activity" })).toEqual(
    sorted({ sort: "workspace-order" }),
  );
});

test("groups follow the order of their first row", () => {
  const groups = (group: Filters["group"]) =>
    buildView(state(), { ...DEFAULT_FILTERS, group }, NOW).groups.map(
      (g) => `${g.key} = ${g.label} (${g.rows.length})`,
    );
  expect(groups("workspace")).toEqual([
    "workspace local w1 = storm · alpha (2)",
    "workspace d8f90e w1 = agent-1 · alpha (1)",
    "workspace local w2 = storm · beta (1)",
  ]);
  expect(groups("status")).toEqual([
    "status working = Working (1)",
    "status unsummarized = Not summarized (1)",
    "status needs_you = Needs you (1)",
    "status done = Done (1)",
  ]);
  expect(groups("machine")).toEqual([
    "machine local = storm (3)",
    "machine d8f90e = agent-1 (1)",
  ]);
  expect(groups("none")).toEqual(["none = null (4)"]);
});

test("a group's last activity is the newest of its shown agents", () => {
  const dates = (filters: Partial<Filters>) =>
    buildView(state(), { ...DEFAULT_FILTERS, ...filters }, NOW).groups.map(
      (g) => [g.label, g.date === null ? null : (NOW - g.date) / HOUR],
    );
  expect(dates({})).toEqual([
    ["storm · alpha", 1],
    ["agent-1 · alpha", 2],
    ["storm · beta", 3],
  ]);
  // With w1:p1 hidden, alpha's newest shown agent is w1:p2.
  expect(dates({ statuses: ["done"] })).toEqual([["storm · alpha", 240]]);
  const unknown = state();
  for (const t of unknown.targets)
    for (const a of t.agents) a.lastActivity = null;
  expect(
    buildView(
      unknown,
      { ...DEFAULT_FILTERS, group: "machine" },
      NOW,
    ).groups.map((g) => g.date),
  ).toEqual([null, null]);
});

test("query parameters round-trip, and only the statuses always show", () => {
  // A link to "/" would show the browser's saved filters instead.
  expect(filtersQuery(DEFAULT_FILTERS)).toBe("show=all");
  const filters: Filters = {
    statuses: ["needs_you", "blocked"],
    machine: "storm",
    workspace: "storm:w1",
    swarm: "all",
    search: "pr 12",
    hideStale: true,
    unreadOnly: true,
    cacheOnly: true,
    waitsOnly: true,
    checkOnly: true,
    labels: ["!urgent", "herdr"],
    sort: "status",
    group: "none",
  };
  const query = filtersQuery(filters);
  expect(query).toBe(
    "show=you&machine=storm&workspace=storm%3Aw1&search=pr+12&stale=hide&unread=only&cache=warm&waits=only&check=only&label=%21urgent%2Cherdr&sort=status&group=none",
  );
  expect(parseFilters(new URLSearchParams(query))).toEqual({
    filters: { ...filters, statuses: ["blocked", "needs_you"] },
    errors: [],
  });
  // A list that is no preset stays a list; an empty list shows nothing.
  expect(
    filtersQuery({ ...DEFAULT_FILTERS, statuses: ["done", "working"] }),
  ).toBe("status=working%2Cdone");
  expect(filtersQuery({ ...DEFAULT_FILTERS, statuses: [] })).toBe("status=");
  expect(parseFilters(new URLSearchParams("status=")).filters.statuses).toEqual(
    [],
  );
});

test("the sort herdr of an old link or saved view reads as workspace-order", () => {
  expect(parseFilters(new URLSearchParams("sort=herdr"))).toEqual({
    filters: { ...DEFAULT_FILTERS, sort: "workspace-order" },
    errors: [],
  });
  expect(readSort("herdr")).toBe("workspace-order");
  expect(readSort("status")).toBe("status");
  expect(readSort("sideways")).toBeUndefined();
});

test("bad parameters give one error each and keep their defaults", () => {
  const { filters, errors } = parseFilters(
    new URLSearchParams(
      "show=mine&status=done&sort=new&group=x&stale=yes&unread=yes&color=red&machine=a&machine=b",
    ),
  );
  expect(errors).toEqual([
    'unknown parameter "color"; use show, status, machine, workspace, swarm, search, stale, unread, cache, waits, check, label, sort, group',
    'give "machine" only once',
    'show must be one of all, open, done, you, turn, not "mine"',
    'stale must be one of show, hide, not "yes"',
    'unread must be one of all, only, not "yes"',
    'sort must be one of date-desc, date-asc, age-desc, age-asc, status, workspace, workspace-order, workspace-activity, cache, not "new"',
    'group must be one of workspace, swarm, status, machine, none, not "x"',
  ]);
  // "status" still applies, since "show" was invalid.
  expect(filters.statuses).toEqual(["done"]);
  expect(filters.sort).toBe("date-desc");
  expect(
    parseFilters(new URLSearchParams("show=open&status=done")).errors,
  ).toEqual(["give show or status, not both"]);
  expect(parseFilters(new URLSearchParams("status=done,later")).errors).toEqual(
    [
      'unknown status "later"; use blocked, working, needs_you, in_progress, done, unsummarized, silenced',
    ],
  );
});

test("a kept agent shows though the filters hide it, by its machine's ID or label", () => {
  const unread = { ...DEFAULT_FILTERS, unreadOnly: true };
  const shown = (kept: { machine: string; id: string }) =>
    buildView(state(), unread, NOW, kept).shown.map(
      (r) => `${r.target.label}:${r.agent.record.id}`,
    );
  expect(shown({ machine: "storm", id: "w1:p1" })).toEqual([
    "storm:w1:p1",
    "storm:w2:p1",
  ]);
  expect(shown({ machine: "d8f90e", id: "w1:p1" })).toEqual([
    "agent-1:w1:p1",
    "storm:w2:p1",
  ]);
});

test("Herdr's done is unread, and Unread only shows just those agents", () => {
  expect(ids({ unreadOnly: true })).toEqual(["storm:w2:p1"]);
  const json = viewJson(state(), { ...DEFAULT_FILTERS, group: "machine" }, NOW);
  expect(json.groups.map((g) => [g.label, g.unread])).toEqual([
    ["storm", 1],
    ["agent-1", 0],
  ]);
  const reviewer = json.groups[0]?.agents.find((a) => a.id === "storm:w2:p1");
  expect([reviewer?.status, reviewer?.state, reviewer?.unread]).toEqual([
    "needs_you",
    "idle",
    true,
  ]);
  expect(stateLabel("idle", true)).toBe("unread");
  expect(stateLabel("idle", false)).toBe("idle");
});

test("countUnread excludes silenced agents unless includeSilenced is true", () => {
  const s: State = {
    staleDays: 7,
    showSubAgents: false,
    autoSummaries: false,
    staleDaysOverride: null,
    clippy: null,
    targets: [
      target("local", "storm", [
        agent("w1:p1", { unread: true }),
        agent("w1:p2", { unread: true }, { silenced: true }),
        agent("w1:p3", { unread: false }, { silenced: true }),
      ]),
    ],
  };
  const { rows } = buildView(s, DEFAULT_FILTERS, NOW);
  expect(countUnread(rows)).toBe(2);
  expect(countUnread(rows, { includeSilenced: true })).toBe(2);
  expect(countUnread(rows, { includeSilenced: false })).toBe(1);
});

test("names of machines and workspaces must exist", () => {
  const { targets } = state();
  expect(findMachine(targets, "storm")?.id).toBe("local");
  expect(findMachine(targets, "local")?.id).toBe("local");
  expect(
    unknownNames(
      { ...DEFAULT_FILTERS, machine: "tuxedo", workspace: "storm:w9" },
      targets,
    ),
  ).toEqual([
    'no machine "tuxedo"; the machines are storm, agent-1',
    'no workspace "storm:w9"; name one as <machine>:<workspace ID>, such as storm:w1',
  ]);
  expect(
    unknownNames({ ...DEFAULT_FILTERS, workspace: "w1" }, targets),
  ).toHaveLength(1);
  expect(
    unknownNames(
      { ...DEFAULT_FILTERS, machine: "agent-1", workspace: "agent-1:w2" },
      targets,
    ),
  ).toEqual([]);
});

test("the JSON names agents and workspaces by machine label", () => {
  const s = state();
  s.targets[0]?.workspaces.splice(0, 1, {
    ...ws("w1", "alpha"),
    line: { line: "Alpha ships.", ranAt: NOW - HOUR, effort: "low", runMs: 1 },
  });
  s.targets[1] = {
    ...(s.targets[1] as TargetView),
    status: "offline",
    error: "ssh failed",
    retryAt: NOW + HOUR,
  };
  const json = viewJson(
    s,
    { ...DEFAULT_FILTERS, statuses: ["working", "done", "unsummarized"] },
    NOW,
  );
  expect(json.query).toBe("status=working%2Cdone%2Cunsummarized");
  expect(json.subAgentsHidden).toBe(true);
  expect(json.autoSummaries).toBe(false);
  expect([json.total, json.shown]).toEqual([4, 3]);
  expect(json.counts).toEqual({
    blocked: 0,
    working: 1,
    needs_you: 1,
    in_progress: 0,
    done: 1,
    unsummarized: 1,
    silenced: 0,
  });
  expect(json.machines[1]).toEqual({
    id: "d8f90e",
    label: "agent-1",
    status: "offline",
    error: "ssh failed",
    retryAt: "2026-11-02T13:00:00.000Z",
  });
  expect(json.workspaces.map((w) => [w.id, w.line])).toEqual([
    ["storm:w1", "Alpha ships."],
    ["agent-1:w1", null],
  ]);
  expect(
    json.groups.map((g) => [
      g.label,
      g.lastActivity,
      g.agents.map((a) => a.id),
    ]),
  ).toEqual([
    [
      "storm · alpha",
      "2026-11-02T11:00:00.000Z",
      ["storm:w1:p1", "storm:w1:p2"],
    ],
    ["agent-1 · alpha", "2026-11-02T10:00:00.000Z", ["agent-1:w1:p1"]],
  ]);
  expect(json.groups[0]?.agents[1]).toEqual({
    id: "storm:w1:p2",
    machine: "storm",
    workspace: "storm:w1",
    workspaceLabel: "alpha",
    agentId: "w1:p2",
    name: "release notes",
    agent: "claude",
    labels: [],
    aiLabels: [],
    status: "done",
    manualStatus: null,
    cleanup: null,
    state: "idle",
    question: null,
    queued: 0,
    seq: 1,
    background: [],
    context: null,
    tasks: null,
    unread: false,
    branch: null,
    session: null,
    cwd: null,
    work: "Some work",
    next: "Next step.",
    links: [],
    files: [],
    lastActivity: "2026-10-23T12:00:00.000Z",
    stale: true,
    outdated: false,
    summarizedAt: "2026-11-02T10:00:00.000Z",
    progress: null,
    error: null,
    waits: [],
  });
});

test("the JSON names an agent's MCP issues only when it has some", () => {
  const issues = [
    { name: "docs", status: "needs-auth" as const },
    { name: "db", status: "failed" as const, error: "refused" },
  ];
  const s = state();
  const storm = s.targets[0];
  if (!storm?.agents[0]) throw new Error("no agent");
  const working = agent("w1:p1", { status: "working" });
  working.record.runner.mcpIssues = issues;
  storm.agents[0] = working;
  const all = { ...DEFAULT_FILTERS, statuses: ALL_STATUSES };
  const agents = viewJson(s, all, NOW).groups.flatMap((g) => g.agents);
  const byId = (id: string) => agents.find((a) => a.id === id);
  expect(byId("storm:w1:p1")?.mcpIssues).toEqual(issues);
  expect(byId("storm:w1:p2")).not.toHaveProperty("mcpIssues");
});

test("the context shows as a percentage of its window, else as tokens", () => {
  const context = { tokens: 420_512, window: 1_000_000 };
  expect(contextLabel(context)).toBe("context 42%");
  expect(contextTitle(context)).toBe(
    "420,512 of 1,000,000 tokens in the model's context window, after its newest call",
  );
  expect(contextLabel({ tokens: 196_833, window: null })).toBe(
    "context 197k tokens",
  );
});

test("a cache's expiry names the clock alone, also past midnight", () => {
  const night = new Date();
  night.setHours(23, 50, 0, 0);
  expect(cacheClock(night.getTime() + 40 * 60_000)).toBe("00:30");
});

test("cache countdowns keep 60m and show hours above it", () => {
  const min = 60_000;
  expect(cacheLeftText(1)).toBe("1m");
  expect(cacheLeftText(60 * min)).toBe("60m");
  expect(cacheLeftText(60 * min + 1)).toBe("1h 1m");
  expect(cacheLeftText(118 * min)).toBe("1h 58m");
  expect(cacheLeftText(120 * min)).toBe("2h");
});

test("the cache's state: the share while working or without a life, else warm or cold", () => {
  const at = 1_795_000_000_000;
  const cache = { at, prompt: 243_000, read: 240_570, life: 3600 };
  const min = 60_000;
  expect(cacheState(cache, true, at + 90 * min)).toEqual({
    kind: "share",
    share: 0.99,
  });
  expect(cacheState({ ...cache, life: null }, false, at + 90 * min)).toEqual({
    kind: "share",
    share: 0.99,
  });
  expect(cacheState(cache, false, at + 19 * min)).toEqual({
    kind: "warm",
    until: at + 60 * min,
    soon: false,
  });
  expect(cacheState(cache, false, at + 51 * min)).toMatchObject({
    soon: true,
  });
  expect(cacheState(cache, false, at + 60 * min)).toEqual({
    kind: "cold",
    tokens: 243_000,
  });
  expect(
    cacheState({ ...cache, estimated: true }, false, at + 19 * min),
  ).toEqual({
    kind: "warm",
    until: at + 60 * min,
    soon: false,
    estimated: true,
  });
  expect(
    cacheState({ ...cache, estimated: true }, false, at + 60 * min),
  ).toEqual({
    kind: "cold",
    tokens: 243_000,
    estimated: true,
  });
});

test("the cache filter keeps idle agents with a warm cache, and the cache sort puts the soonest expiry first", () => {
  const min = 60_000;
  const runner = agent("x").record.runner;
  const cached = (status: "idle" | "working", ago: number) => ({
    status,
    runner: {
      ...runner,
      cache: { at: NOW - ago, prompt: 100_000, read: 99_000, life: 3600 },
    },
  });
  const s: State = {
    ...state(),
    targets: [
      target("local", "storm", [
        agent("w1:late", cached("idle", 10 * min), {
          lastActivity: NOW - 10 * min,
        }),
        agent("w1:soon", cached("idle", 50 * min), {
          lastActivity: NOW - 50 * min,
        }),
        agent("w1:working", cached("working", 55 * min), { lastActivity: NOW }),
        agent("w2:cold", cached("idle", 70 * min), {
          lastActivity: NOW - 70 * min,
        }),
        agent("w2:none", {}, { lastActivity: NOW - 5 * min }),
      ]),
    ],
  };
  const shown = (filters: Partial<Filters>) =>
    buildView(
      s,
      { ...DEFAULT_FILTERS, group: "none", ...filters },
      NOW,
    ).shown.map((r) => r.agent.record.id);
  expect(shown({ cacheOnly: true })).toEqual(["w1:late", "w1:soon"]);
  expect(shown({ sort: "cache" })).toEqual([
    "w1:soon",
    "w1:late",
    "w1:working",
    "w2:none",
    "w2:cold",
  ]);
});

test("Check on shows quiet turns and unfinished idle work only with current evidence", () => {
  const working = { status: "working" } as const;
  const unfinished = { summary: summary("in_progress") };
  const since = NOW - 15 * 60_000;
  const runner = agent("x").record.runner;
  const s: State = {
    ...state(),
    targets: [
      target("local", "storm", [
        agent("w1:quiet", working, { lastActivity: since }),
        agent("w1:new", working, { phaseSince: since + 1 }),
        agent("w1:tool", working, { lastActivity: since + 1 }),
        agent("w1:pending", working, { summary: summary("needs_you") }),
        agent("w1:idle", {}, unfinished),
        agent("w1:stale", {}, { ...unfinished, outdated: true }),
        agent("w1:done", {}, { ...unfinished, manualStatus: "done" }),
        agent("w1:workers", {}, { ...unfinished, workers: 1 }),
        agent(
          "w1:background",
          { runner: { ...runner, background: ["build"] } },
          unfinished,
        ),
      ]),
      target("remote", "other", [agent("w1:remote", working)], {
        status: "offline",
      }),
    ],
  };
  const rows = buildView(s, { ...DEFAULT_FILTERS, checkOnly: true }, NOW).shown;
  expect(rows.map((r) => r.agent.record.id)).toEqual(["w1:quiet", "w1:idle"]);
  expect(rows[0]?.advisory).toContain("no activity observed");
  expect(rows[1]?.advisory).toContain("unfinished work");
  const remote = viewJson(s, DEFAULT_FILTERS, NOW)
    .groups.flatMap((g) => g.agents)
    .find((a) => a.machine === "other");
  expect(remote?.stateUnknown).toBe(true);
  expect(remote?.advisory).toBeUndefined();
});

test("an explicit dependency returns to Check on after 24 hours without new evidence", () => {
  const stored = summary("in_progress");
  if (!stored) throw new Error("no summary");
  const waitingOn = {
    text: "CI for PR 42",
    at: NOW - 24 * HOUR,
    block: "12.0.a",
  };
  stored.summary.waitingOn = { ...waitingOn, text: "Waiting on CI for PR 42" };
  const idle = agent("w1:handoff", {}, { summary: stored });
  const s = { ...state(), targets: [target("local", "storm", [idle])] };
  const check = (now: number) =>
    buildView(s, { ...DEFAULT_FILTERS, checkOnly: true }, now).shown;
  expect(check(NOW - 1)).toHaveLength(0);
  stored.ranAt = NOW;
  expect(check(NOW)[0]?.advisory).toContain("No update on this wait");
  expect(
    viewJson(s, DEFAULT_FILTERS, NOW).groups[0]?.agents[0]?.waitingOn,
  ).toEqual({ ...waitingOn, at: new Date(waitingOn.at).toISOString() });
  stored.summary.waitingOn = { ...waitingOn, at: NOW - HOUR, block: "24.0.b" };
  expect(check(NOW)).toHaveLength(0);
  idle.record.status = "working";
  expect(check(NOW)[0]?.advisory).toContain("no activity observed");
  expect(check(NOW)[0]?.waitingOn).toBeUndefined();
  idle.record.status = "idle";
  idle.outdated = true;
  expect(
    buildView(s, DEFAULT_FILTERS, NOW).shown[0]?.waitingOn,
  ).toBeUndefined();
});

test("the waits filter keeps the agents with a wait", () => {
  const runner = agent("x").record.runner;
  const wait = {
    id: "ci12ab",
    agent: "w1:waits",
    setAt: NOW,
    by: NOW + 3_600_000,
    check: null,
    every: 120_000,
    prompt: "Look again.",
    fired: null,
    error: null,
  };
  const s: State = {
    ...state(),
    targets: [
      target("local", "storm", [
        agent(
          "w1:waits",
          { runner: { ...runner, waits: [wait] } },
          { summary: summary("in_progress") },
        ),
        agent("w1:none"),
      ]),
    ],
  };
  const shown = buildView(
    s,
    { ...DEFAULT_FILTERS, group: "none", waitsOnly: true },
    NOW,
  ).shown.map((r) => r.agent.record.id);
  expect(shown).toEqual(["w1:waits"]);
  expect(
    buildView(s, { ...DEFAULT_FILTERS, checkOnly: true }, NOW).shown,
  ).toHaveLength(0);
});

test("the JSON carries the session reference without its source", () => {
  const session = {
    source: "herdr:claude",
    agent: "claude",
    kind: "id" as const,
    value: "0fb2158a-c705-4a0c-847a-16a289c3f979",
  };
  const s = state();
  s.targets[0]?.agents.splice(0, 1, agent("w1:p1", { conversation: session }));
  const json = viewJson(s, DEFAULT_FILTERS, NOW);
  const agents = json.groups.flatMap((g) => g.agents);
  expect(agents.find((a) => a.id === "storm:w1:p1")?.session).toEqual({
    agent: "claude",
    kind: "id",
    value: "0fb2158a-c705-4a0c-847a-16a289c3f979",
  });
});

test("a session's short form is its ID's first 8 characters", () => {
  const ref = (kind: "id" | "path", value: string) => ({
    source: "test",
    agent: "test",
    kind,
    value,
  });
  expect(shortSession(ref("id", "0fb2158a-c705-4a0c-847a-16a289c3f979"))).toBe(
    "0fb2158a",
  );
  expect(
    shortSession(
      ref(
        "path",
        "/home/sample/.pi/agent/sessions/--etc-nixos--/2026-09-03T08-06-08-442Z_01a0664d-c73a-7e1d-98f1-5638da65c612.jsonl",
      ),
    ),
  ).toBe("01a0664d");
  expect(shortSession(ref("path", "/tmp/session.jsonl"))).toBe("session");
});

test("a working directory shows its home folder as ~", () => {
  expect(shortFolder("/home/sample/projects/hyper")).toBe("~/projects/hyper");
  expect(shortFolder("/home/sample")).toBe("~");
  expect(shortFolder("/Users/sample/x")).toBe("~/x");
  expect(shortFolder("/root/x")).toBe("~/x");
  expect(shortFolder("/rooted/x")).toBe("/rooted/x");
  expect(shortFolder("/tmp/home/sample")).toBe("/tmp/home/sample");
});

test("rows with equal keys come out in the same order from any input order", () => {
  const same = { lastActivity: null };
  const agents = ["w2:p1", "w1:p2", "w1:p1"].map((p) => agent(p, {}, same));
  const order = (list: AgentView[], sort: Filters["sort"]) => {
    const s = state();
    s.targets = [target("local", "storm", list)];
    return buildView(s, { ...DEFAULT_FILTERS, sort }, NOW).shown.map(
      (r) => r.agent.record.id,
    );
  };
  for (const sort of [
    "date-desc",
    "date-asc",
    "age-desc",
    "age-asc",
    "status",
    "workspace",
  ] as const) {
    expect(order(agents, sort)).toEqual(order([...agents].reverse(), sort));
  }
  expect(order(agents, "date-desc")).toEqual(["w1:p1", "w1:p2", "w2:p1"]);
});

test("a workspace filter stands while its machine has listed no workspaces", () => {
  const { targets } = state();
  const connecting = { ...(targets[1] as TargetView), workspaces: [] };
  const all = [targets[0] as TargetView, connecting];
  expect(workspaceFilterStands(all, "agent-1:w3")).toBe(true);
  expect(workspaceFilterStands(all, "storm:w3")).toBe(false);
  expect(workspaceFilterStands(all, "tuxedo:w1")).toBe(false);
  expect(workspaceFilterStands(all, "all")).toBe(true);
  expect(
    unknownNames({ ...DEFAULT_FILTERS, workspace: "agent-1:w3" }, all),
  ).toEqual([]);
});

test("the tasks line counts the done tasks and names the current one", () => {
  const task = (
    id: string,
    status: TaskStatus,
    active: string | null = null,
  ) => ({
    id,
    subject: `Task ${id}`,
    active,
    status,
  });
  const shell = (status: string) => ({
    id: "b1",
    kind: "shell" as const,
    title: "Build",
    status,
    started: null,
    outcome: null,
    output: null,
  });
  expect(tasksLine(null)).toBeNull();
  expect(
    tasksLine({
      list: [
        task("1", "completed"),
        task("2", "in_progress", "Doing 2"),
        task("3", "pending"),
      ],
      background: [shell("running"), shell("completed")],
    }),
  ).toBe("tasks 1/3: Doing 2 · 1 in background");
  // Without a running task, the next one.
  expect(
    tasksLine({
      list: [task("1", "completed"), task("2", "pending")],
      background: [],
    }),
  ).toBe("tasks 1/2: Task 2");
  // A finished list and finished background tasks leave nothing open.
  expect(
    tasksLine({
      list: [task("1", "completed")],
      background: [shell("failed")],
    }),
  ).toBeNull();
});

/** storm's w1 carries "herdr"; w1:p1 has "urgent" too, and w2:p1 "urgent" alone. agent-1's agent has none. */
function labeled(): State {
  const s = state();
  const storm = s.targets[0] as TargetView;
  storm.workspaces = [ws("w1", "alpha", ["herdr"]), ws("w2", "beta")];
  for (const a of storm.agents) {
    // A rule's label counts like the agent's own.
    if (a.record.id === "w1:p1") a.ruleLabels = ["urgent"];
    if (a.record.id === "w2:p1") a.labels = ["urgent"];
  }
  return s;
}

const panes = (s: State, query: string) =>
  buildView(s, parseFilters(new URLSearchParams(query)).filters, NOW)
    .shown.map((row) => `${row.target.label}:${row.agent.record.id}`)
    .sort();

test("an agent has its own labels and its workspace's, and the filter wants all of its labels", () => {
  const s = labeled();
  const view = buildView(s, DEFAULT_FILTERS, NOW);
  expect(view.rows.map((row) => [row.agent.record.id, row.labels])).toEqual([
    ["w1:p1", ["herdr", "urgent"]],
    ["w1:p2", ["herdr"]],
    ["w2:p1", ["urgent"]],
    ["w1:p1", []],
  ]);
  expect(panes(s, "label=herdr")).toEqual(["storm:w1:p1", "storm:w1:p2"]);
  expect(panes(s, "label=urgent,herdr")).toEqual(["storm:w1:p1"]);
  expect(panes(s, "label=none")).toEqual(["agent-1:w1:p1"]);
  // A label that no agent carries shows nothing, and is no error.
  expect(parseFilters(new URLSearchParams("label=gone"))).toEqual({
    filters: { ...DEFAULT_FILTERS, labels: ["gone"] },
    errors: [],
  });
  expect(panes(s, "label=gone")).toEqual([]);
  // "!" before a label shows the agents without it, and "!none" those with a label.
  expect(panes(s, "label=!urgent")).toEqual(["agent-1:w1:p1", "storm:w1:p2"]);
  expect(panes(s, "label=herdr,!urgent")).toEqual(["storm:w1:p2"]);
  expect(panes(s, "label=!herdr,!none")).toEqual(["storm:w2:p1"]);
  expect(panes(s, "label=none,!urgent")).toEqual(["agent-1:w1:p1"]);
  expect(panes(s, "label=!gone")).toHaveLength(4);
  // The search finds labels.
  expect(panes(s, "search=URGENT")).toEqual(["storm:w1:p1", "storm:w2:p1"]);
  expect(countLabels(view.rows, ["!gone", "none"])).toEqual({
    labels: [
      ["gone", 0],
      ["herdr", 2],
      ["urgent", 2],
    ],
    none: 1,
  });
});

test("a workspace shows the labels that all its listed agents have", () => {
  const s = labeled();
  const shows = (state: State) =>
    Object.fromEntries(
      viewJson(state, DEFAULT_FILTERS, NOW).workspaces.map((w) => [
        w.id,
        w.labels,
      ]),
    );
  expect(shows(s)).toEqual({
    "storm:w1": ["herdr"],
    "storm:w2": ["urgent"],
    "agent-1:w1": [],
  });
  // Every agent of w1 has "urgent" now, so the workspace shows it too.
  const second = s.targets[0]?.agents.find((a) => a.record.id === "w1:p2");
  if (second) second.labels = ["urgent"];
  expect(shows(s)["storm:w1"]).toEqual(["herdr", "urgent"]);
  // The filters do not change it: only one of w1's agents shows here.
  const working = viewJson(
    labeled(),
    { ...DEFAULT_FILTERS, statuses: ["working"] },
    NOW,
  );
  expect(working.workspaces.map((w) => [w.id, w.labels])).toEqual([
    ["storm:w1", ["herdr"]],
  ]);
  expect(working.groups[0]?.agents[0]?.labels).toEqual(["herdr", "urgent"]);
});

test('a label name is lowercase, short, and not the filter\'s "none"', () => {
  for (const name of ["herdr", "in-review", "p_1", "a".repeat(30)]) {
    expect([name, labelError(name)]).toEqual([name, null]);
  }
  for (const name of [
    "",
    "Urgent",
    "two words",
    "a,b",
    "a".repeat(31),
    "none",
    7,
    null,
  ]) {
    expect([name, typeof labelError(name)]).toEqual([name, "string"]);
  }
  for (const query of [
    "label=Urgent",
    "label=!Urgent",
    "label=none,herdr",
    "label=urgent,!urgent",
    "label=none,!none",
  ]) {
    const { filters, errors } = parseFilters(new URLSearchParams(query));
    expect([query, errors.length, filters.labels]).toEqual([query, 1, []]);
  }
});

test("shortModel drops a model's provider, its date, and the word of its vendor", () => {
  expect(shortModel("claude-opus-5-5")).toBe("opus-5-5");
  expect(shortModel("claude-opus-4-5-20251101")).toBe("opus-4-5");
  expect(shortModel("anthropic/claude-sonnet-4-5")).toBe("sonnet-4-5");
  expect(shortModel("gpt-5.1-codex-max")).toBe("5.1-codex-max");
  expect(shortModel("gpt-5")).toBe("gpt-5");
  expect(shortModel("o3")).toBe("o3");
});

test("agentAge formats elapsed time since creation", () => {
  expect(agentAge(NOW - 10_000, NOW)).toBe("<1 min");
  expect(agentAge(NOW + 5_000, NOW)).toBe("<1 min");
  expect(agentAge(NOW - 5 * 60_000, NOW)).toBe("5 min");
  expect(agentAge(NOW - 3 * HOUR, NOW)).toBe("3 h");
  expect(agentAge(NOW - 48 * HOUR, NOW)).toBe("2 d");
});

test("age-desc and age-asc sort by creation time, with unknown createdAt last", () => {
  const s = state();
  const list = [
    agent("w1:mid", { createdAt: NOW - 5 * HOUR }),
    agent("w1:old", { createdAt: NOW - 24 * HOUR }),
    agent("w1:new", { createdAt: NOW - HOUR }),
    agent("w1:none", { createdAt: undefined }),
  ];
  s.targets = [target("local", "storm", list)];
  const ids = (sort: Filters["sort"]) =>
    buildView(s, { ...DEFAULT_FILTERS, sort }, NOW).shown.map(
      (r) => r.agent.record.id,
    );
  expect(ids("age-desc")).toEqual(["w1:old", "w1:mid", "w1:new", "w1:none"]);
  expect(ids("age-asc")).toEqual(["w1:new", "w1:mid", "w1:old", "w1:none"]);
});

test("parseStaleAge parses bare days, unit durations, and rejects invalid inputs", () => {
  expect(parseStaleAge("7")).toEqual({ days: 7 });
  expect(parseStaleAge("0.5")).toEqual({ days: 0.5 });
  expect(parseStaleAge("3d")).toEqual({ days: 3 });
  expect(parseStaleAge("1.5 days")).toEqual({ days: 1.5 });
  expect(parseStaleAge("12h")).toEqual({ days: 0.5 });
  expect(parseStaleAge("24 hours")).toEqual({ days: 1 });
  expect(parseStaleAge("30m")).toEqual({ days: 30 / 1440 });
  expect(parseStaleAge("2w")).toEqual({ days: 14 });
  expect(parseStaleAge("1d 12h")).toEqual({ days: 1.5 });
  expect(parseStaleAge("1d12h")).toEqual({ days: 1.5 });
  for (const bad of ["", "   ", "0", "-3", "0h", "abc", "5x", "1d -2h"]) {
    expect("error" in parseStaleAge(bad)).toBe(true);
  }
});

test("formatStaleAge and formatStaleInput format days, hours, minutes, and round-trip", () => {
  expect(formatStaleAge(7)).toBe("7 days");
  expect(formatStaleAge(1)).toBe("1 day");
  expect(formatStaleAge(1.5)).toBe("1.5 days");
  expect(formatStaleAge(0.5)).toBe("12 hours");
  expect(formatStaleAge(1 / 24)).toBe("1 hour");
  expect(formatStaleAge(30 / 1440)).toBe("30 minutes");
  expect(formatStaleAge(1 / 1440)).toBe("1 minute");
  expect(formatStaleAge(26 / 24)).toBe("1d 2h");

  for (const days of [7, 1, 1.5, 0.5, 1 / 24, 30 / 1440, 26 / 24, 0.1]) {
    const parsed = parseStaleAge(formatStaleInput(days));
    expect("days" in parsed && Math.abs(parsed.days - days) < 1e-6).toBe(true);
  }
});

test("group: swarm pulls cross-machine hidden workers under their lead, orders by activity, and isolates workspace grouping", () => {
  const baseRunner = agentOf(record({})).runner;
  const lead = agent(
    "lead-1",
    { name: "Lead" },
    {
      lastActivity: NOW - 60_000,
      swarm: {
        active: 1,
        blocked: 1,
        idle: 1,
        closed: 1,
        blockedWorker: {
          id: "agent-6:w-blocked",
          target: "m2",
          machine: "agent-6",
          agentId: "w-blocked",
          name: "Blocked worker",
        },
      },
    },
  );
  const solo = agent(
    "solo-1",
    { name: "Solo" },
    { lastActivity: NOW - 10_000 },
  );
  const wIdle = agent(
    "w-idle",
    { name: "Idle worker", runner: { ...baseRunner, parent: "lead-1" } },
    { lastActivity: NOW - 30_000 },
  );
  const wActive = agent(
    "w-active",
    {
      name: "Active worker",
      status: "working",
      runner: { ...baseRunner, parent: "lead-1", activity: "working" },
    },
    { lastActivity: NOW - 20_000 },
  );
  const wBlocked = agent(
    "w-blocked",
    {
      name: "Blocked worker",
      status: "blocked",
      runner: { ...baseRunner, parent: "lead-1" },
    },
    { lastActivity: NOW - 50_000 },
  );

  const s = state();
  s.targets = [
    {
      ...target("m1", "agent-3", [lead, solo]),
      workers: [wIdle],
    },
    {
      ...target("m2", "agent-6", []),
      workers: [wActive, wBlocked],
      closedWorkers: [
        {
          id: "w-closed",
          name: "Old worker",
          parent: "lead-1",
          closedAt: NOW - 3_600_000,
          target: "m2",
          machine: "agent-6",
          work: "Ran check",
        },
      ],
    },
  ];

  // Default workspace grouping hides sub-agents, but flags the lead for its blocked worker.
  const wsView = buildView(s, DEFAULT_FILTERS, NOW);
  expect(wsView.rows.map((r) => r.agent.record.id)).toEqual([
    "lead-1",
    "solo-1",
  ]);
  const youView = buildView(
    s,
    { ...DEFAULT_FILTERS, statuses: PRESETS.you },
    NOW,
  );
  expect(youView.shown.map((r) => r.agent.record.id)).toEqual(["lead-1"]);

  // Swarm grouping pulls hidden cross-machine workers under the lead, ordered Lead -> Blocked -> Active -> Idle, with Standalone last.
  const swarmView = buildView(s, { ...DEFAULT_FILTERS, group: "swarm" }, NOW);
  expect(swarmView.groups.map((g) => g.key)).toEqual([
    "swarm agent-3:lead-1",
    "swarm standalone",
  ]);
  const swarmGroup = swarmView.groups[0];
  expect(swarmGroup?.rows.map((r) => r.agent.record.id)).toEqual([
    "lead-1",
    "w-blocked",
    "w-active",
    "w-idle",
  ]);
  expect(swarmGroup?.swarm?.machines).toEqual(["agent-3", "agent-6"]);
  expect(swarmGroup?.swarm?.closedWorkers.map((c) => c.id)).toEqual([
    "w-closed",
  ]);
  expect(swarmGroup?.rows[1]?.hiddenWorker).toBe(true);

  // Focusing on one swarm hides standalone agents and other swarms.
  const focused = buildView(
    s,
    { ...DEFAULT_FILTERS, group: "swarm", swarm: "agent-3:lead-1" },
    NOW,
  );
  expect(focused.groups.map((g) => g.key)).toEqual(["swarm agent-3:lead-1"]);
  expect(focused.shown.length).toBe(4);
});
