import { expect, test } from "bun:test";
import { record } from "../server/fixtures/record.ts";
import { agentOf } from "../server/records.ts";
import type { AgentView, State } from "../server/state.ts";
import {
  ancestors,
  descendants,
  type OutlineNode,
  outline,
  parents,
  turnOwner,
} from "./outline.ts";
import { buildView, DEFAULT_FILTERS, type Filters } from "./view.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");

interface Made {
  /** The agent that it was forked from, and the turn that it left at. */
  branch?: [parent: string, turns: number];
  /** The agent that started it. */
  worker?: string;
  workspace?: string;
  status?: "idle" | "working";
  /** Minutes since its last activity. */
  idle?: number;
}

/** A state of one machine with these agents, each created a minute after the one before. */
function stateOf(agents: Record<string, Made>): State {
  const views = Object.entries(agents).map(([id, made], order): AgentView => {
    const base = agentOf(record({}));
    return {
      record: {
        ...base,
        id,
        name: id,
        workspaceId: made.workspace ?? "w1",
        status: made.status ?? "idle",
        createdAt: NOW - 3_600_000 + order * 60_000,
        runner: {
          ...base.runner,
          parent: made.worker ?? null,
          branch: made.branch
            ? { parent: made.branch[0], turns: made.branch[1] }
            : undefined,
        },
      },
      order,
      lastActivity: NOW - (made.idle ?? order) * 60_000,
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
    };
  });
  return {
    staleDays: 7,
    showSubAgents: true,
    autoSummaries: false,
    staleDaysOverride: null,
    clippy: null,
    targets: [
      {
        id: "local",
        label: "storm",
        status: "online",
        error: null,
        retryAt: null,
        workspaces: ["w1", "w2"].map((id, i) => ({
          id,
          label: id,
          number: i + 1,
          folder: "/work",
          labels: [],
          line: null,
          progress: null,
          error: null,
        })),
        agents: views,
      },
    ],
  } as State;
}

/** The outline of each group, as indented lines: "name", "  ⑂ branch", "  ↳ worker", and "(name)" for an unlisted row. */
function drawn(state: State, filters: Partial<Filters> = {}): string[] {
  const all = { ...DEFAULT_FILTERS, ...filters };
  const view = buildView(state, all, NOW);
  const line = (node: OutlineNode, depth: number): string[] => {
    const mark = { branch: "⑂ ", worker: "↳ ", none: "" }[node.kind ?? "none"];
    const name = node.row.agent.record.id;
    return [
      `${"  ".repeat(depth)}${mark}${node.listed ? name : `(${name})`}`,
      ...node.children.flatMap((child) => line(child, depth + 1)),
    ];
  };
  return view.groups.flatMap((group) =>
    outline(group.rows, [...view.rows, ...view.kin], all.group).flatMap(
      (root) => line(root, 0),
    ),
  );
}

const FAMILY: Record<string, Made> = {
  relay: {},
  docs: {},
  "reconnect-b": { branch: ["relay", 2] },
  backoff: { branch: ["relay", 3] },
  "token-header": { branch: ["reconnect-b", 2] },
  stateless: { branch: ["reconnect-b", 4] },
  review: { worker: "reconnect-b" },
};

test("a branch nests under the agent of its record, a worker under its starter, workers first and branches by their turn", () => {
  expect(drawn(stateOf(FAMILY), { sort: "age-desc" })).toEqual([
    "relay",
    "  ⑂ reconnect-b",
    "    ↳ review",
    "    ⑂ token-header",
    "    ⑂ stateless",
    "  ⑂ backoff",
    "docs",
  ]);
});

test("a tree takes the place of its first listed row in the view's order", () => {
  // The newest first: relay is older than docs, but its branch stateless is the newest.
  const agents = {
    ...FAMILY,
    relay: { idle: 9 },
    docs: { idle: 5 },
    stateless: { branch: ["reconnect-b", 4], idle: 1 },
  } satisfies Record<string, Made>;
  expect(drawn(stateOf(agents))[0]).toBe("relay");
  expect(drawn(stateOf({ ...agents, docs: { idle: 0 } }))[0]).toBe("docs");
});

test("an ancestor that the filters hide stays as an unlisted node, and other hidden rows leave", () => {
  const state = stateOf({
    ...FAMILY,
    stateless: { branch: ["reconnect-b", 4], status: "working" },
  });
  expect(drawn(state, { statuses: ["working"] })).toEqual([
    "(relay)",
    "  ⑂ (reconnect-b)",
    "    ⑂ stateless",
  ]);
});

test("a closed parent of an open agent stays as an unlisted node, and a closed branch has none", () => {
  const state = stateOf({
    relay: {},
    b: { branch: ["relay", 2] },
    header: { branch: ["b", 2] },
    old: { branch: ["relay", 1] },
  });
  // b and old closed: the machine names them as its closed kin.
  const [target] = state.targets;
  if (!target) throw new Error("no target");
  const closed = (a: AgentView) => ["b", "old"].includes(a.record.id);
  target.closedKin = target.agents.filter(closed);
  target.agents = target.agents.filter((a) => !closed(a));
  expect(drawn(state)).toEqual(["relay", "  ⑂ (b)", "    ⑂ header"]);
  // The filters and the counts take only the open agents.
  const view = buildView(state, DEFAULT_FILTERS, NOW);
  expect(view.rows.map((row) => row.agent.record.id)).toEqual([
    "relay",
    "header",
  ]);
  expect(view.kin.map((row) => row.agent.record.id)).toEqual(["b", "old"]);
});

test("a row whose parent is unknown or of another group is a root", () => {
  const state = stateOf({
    relay: {},
    orphan: { branch: ["forgotten", 3] },
    elsewhere: { branch: ["relay", 1], workspace: "w2" },
  });
  expect(drawn(state, { sort: "age-desc" })).toEqual([
    "relay",
    "orphan",
    "elsewhere",
  ]);
  // Without groups, the other workspace's branch nests again.
  expect(drawn(state, { sort: "age-desc", group: "none" })).toEqual([
    "relay",
    "  ⑂ elsewhere",
    "orphan",
  ]);
});

test("records that name each other give roots, not a loop", () => {
  const state = stateOf({
    a: { branch: ["b", 1] },
    b: { branch: ["a", 1] },
    c: { branch: ["a", 2] },
  });
  expect(drawn(state, { sort: "age-desc" })).toEqual(["a", "  ⑂ c", "b"]);
});

test("the log's line of a branch: a fork at a turn that its parent shares leaves the parent's parent", () => {
  const view = buildView(stateOf(FAMILY), DEFAULT_FILTERS, NOW);
  const parentOf = parents(view.rows);
  const row = (id: string) => {
    const found = view.rows.find((r) => r.agent.record.id === id);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  };
  const owner = (id: string) => turnOwner(row(id), parentOf)?.agent.record.id;
  // reconnect-b left relay after turn 2, so its first two turns are relay's.
  expect(owner("token-header")).toBe("relay");
  expect(owner("stateless")).toBe("reconnect-b");
  expect(owner("backoff")).toBe("relay");
  expect(owner("review")).toBeUndefined();
  expect(
    ancestors(row("stateless"), parentOf).map((r) => r.agent.record.id),
  ).toEqual(["reconnect-b", "relay"]);
});

test("descendants lists the nodes below a node in the outline's order", () => {
  const view = buildView(
    stateOf(FAMILY),
    { ...DEFAULT_FILTERS, sort: "age-desc" },
    NOW,
  );
  const [relay] = outline(view.groups[0]?.rows ?? [], view.rows, "workspace");
  expect(relay && descendants(relay).map((n) => n.row.agent.record.id)).toEqual(
    ["reconnect-b", "review", "token-header", "stateless", "backoff"],
  );
});
