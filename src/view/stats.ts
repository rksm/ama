// What the stats page and the server share (BRIEF.org, "Stats"): the JSON of
// GET /api/stats, the filter and its query parameters, the measures, the
// dimensions, the buckets of time, and the numbers' formats. The page does
// all the counting, so a filter never asks the server. The page imports this
// file, so it uses no Bun or DOM APIs.

import { type Cause, lostCost } from "../conversation/cache.ts";
import { programOf } from "../conversation/commands.ts";
import type { Turn } from "../conversation/stats.ts";
import type { PricedSummary } from "./stats-summaries.ts";

/** An agent whose turns or lifespan the stats count: an open one, or one of the closed list. */
export interface StatsAgentJson {
  /** `<machine>:<agent ID>`, as the view names an agent. */
  id: string;
  machine: string;
  name: string;
  /** Its folder's name, without a worktree's suffix (projectOf). */
  project: string;
  /**
   * "worker" is a sub-agent: an agent that another agent started. "routine"
   * is a routine's run, and "keeper" another agent of the routines'
   * workspace: a routine's keeper, or a correction's new agent.
   */
  kind: "agent" | "meta" | "scratch" | "worker" | "routine" | "keeper";
  /** For a worker, its parent's ID (`<machine>:<agent ID>`), or null. */
  parent: string | null;
  /** The path of its page: the conversation of an open agent, or the closed agent's. Empty for a sub-agent that closed, which has none. */
  page: string;
  /** The agent's current or final harness. */
  harness: string;
  /** The agent's current or final model, or "unknown". */
  model: string;
  /** The agent's current or final effort, or "default". */
  effort: string;
  /** When the agent started, in ms since the epoch, or null when unknown. */
  createdAt: number | null;
  /** When the agent closed, in ms since the epoch, or null while open. */
  closedAt: number | null;
  /** Live status while open, or null when closed. */
  status: "working" | "blocked" | "idle" | null;
}

/**
 * One turn, as a row: a year of turns stays small that way. The columns are
 * the agent's index, the indexes of its harness, model, and effort in the
 * lists of StatsJson, the fields of Turn in the order of `toRow`, whose
 * turn it is (StatTurn.sub), and its cache misses (StatTurn.misses).
 */
export type TurnRow = [
  agent: number,
  harness: number,
  model: number,
  effort: number,
  at: number,
  took: number,
  first: number | null,
  chars: number,
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  cost: number | null,
  tools: Record<string, number>,
  failed: number,
  errors: number[],
  interrupted: 0 | 1,
  sub: 0 | 1 | 2,
  misses: [cause: Cause, lost: number, cost: number | null][],
  commands?: Record<string, number>,
];

export interface StatsJson {
  /** This dashboard's own summary calls, separate from the agents' turns. */
  summaries: PricedSummary[];
  summaryError?: string;
  agents: StatsAgentJson[];
  harnesses: string[];
  /** A model that no transcript line names is "unknown". */
  models: string[];
  /** A turn without an effort has "default". */
  efforts: string[];
  turns: TurnRow[];
  /** The models without a price, whose turns have no cost: config.yaml's stats.prices names none, and neither does the fetched list. */
  unpriced: string[];
  /**
   * The prices behind the cost: where the fetched list is from and when it
   * came, in ms, or null before the first fetch, each model's price in
   * dollars per million tokens, and the models whose turns bring the
   * harness's own cost, as Pi's do.
   */
  prices: {
    source: string | null;
    fetchedAt: number | null;
    of: Record<string, ModelPrice>;
    counted: string[];
  };
  /** The read of the transcripts: how many agents it has read, and whether it still runs. */
  scan: { done: number; total: number; running: boolean; errors: string[] };
}

/** A model's price in dollars per million tokens, and where it is from: "config.yaml", or the model's ID in the fetched list. */
export interface ModelPrice {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  from: string;
}

/** The JSON of /api/stats/prices: the fetched list's source, time, and size, and the price of each model that the stats count. */
export interface PricesJson {
  source: string | null;
  fetchedAt: number | null;
  listed: number;
  models: { model: string; price: ModelPrice | null; counted: boolean }[];
  unpriced: string[];
}

const usd = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Puts a turn into its row. `cost` is the turn's price, by the harness or by
 * the prices, and `priceOf` gives a model's price, which prices each cache
 * miss at its call's model, or else at the turn's.
 */
export function toRow(
  turn: Turn,
  cost: number | null,
  priceOf: (
    model: string,
  ) => { input: number; cacheRead: number; cacheWrite: number } | null,
  agent: number,
  harness: number,
  model: number,
  effort: number,
  sub: 0 | 1 | 2,
): TurnRow {
  return [
    agent,
    harness,
    model,
    effort,
    turn.at,
    Math.round(turn.took * 10) / 10,
    turn.first === null ? null : Math.round(turn.first * 10) / 10,
    turn.chars,
    turn.input,
    turn.cacheRead,
    turn.cacheWrite,
    turn.output,
    cost === null ? null : usd(cost),
    turn.tools,
    turn.failed,
    turn.errors,
    turn.interrupted ? 1 : 0,
    sub,
    turn.misses.map((m) => {
      const price = priceOf(m.model ?? turn.model ?? "unknown");
      return [
        m.cause,
        m.lost,
        price ? usd(lostCost(m.lost, m.wrote, price)) : null,
      ];
    }),
    turn.commands ?? {},
  ];
}

/** A turn as the page counts it. */
export interface StatTurn {
  agent: StatsAgentJson;
  harness: string;
  model: string;
  effort: string;
  at: number;
  took: number;
  first: number | null;
  chars: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number | null;
  tools: Record<string, number>;
  /** Shell commands called via bash/shell/run_command/etc., by command. */
  commands: Record<string, number>;
  /** All its tool calls. */
  calls: number;
  failed: number;
  errors: number[];
  interrupted: boolean;
  /**
   * Whose turn it is: 0 for a turn of an agent that Robert prompts, 1 for a
   * turn of a sub-agent, an agent that another agent started, and 2 for a
   * turn of a harness's own subagent, which counts to the agent that started
   * it. Another agent wrote the prompt of a turn of 1 or 2.
   */
  sub: 0 | 1 | 2;
  /** Its model calls that missed the prompt cache, and what each lost, in tokens and in dollars without a price null. */
  misses: { cause: Cause; lost: number; cost: number | null }[];
  /** How long the agent had been idle when the prompt came, in seconds. Null for an agent's first turn, and for a sub-agent's turn. */
  waited: number | null;
  /** The prompt's hour of the day and weekday, Monday first, in the reader's time zone. */
  hour: number;
  weekday: number;
}

/** The turns of the JSON, oldest first. */
export function readTurns(json: StatsJson): StatTurn[] {
  const end = new Map<StatsAgentJson, number>();
  const rows = [...json.turns].sort((a, b) => a[4] - b[4]);
  return rows.flatMap((row): StatTurn[] => {
    const [a, h, m, e, at, took, first, chars, input, cacheRead, cacheWrite] =
      row;
    const [, , , , , , , , , , , output, cost, tools, failed, errors, stopped] =
      row;
    const sub = row[17] ?? 0;
    const misses = (row[18] ?? []).map(([cause, lost, cost]) => ({
      cause,
      lost,
      cost,
    }));
    const commands = row[19] ?? {};
    const agent = json.agents[a];
    if (!agent) return [];
    const before = sub === 0 ? end.get(agent) : undefined;
    if (sub === 0) end.set(agent, at + took * 1000);
    const date = new Date(at);
    return [
      {
        agent,
        harness: json.harnesses[h] ?? "unknown",
        model: json.models[m] ?? "unknown",
        effort: json.efforts[e] ?? "default",
        at,
        took,
        first,
        chars,
        input,
        cacheRead,
        cacheWrite,
        output,
        cost,
        tools,
        commands,
        calls: Object.values(tools).reduce((sum, n) => sum + n, 0),
        failed,
        errors,
        interrupted: stopped === 1,
        sub,
        misses,
        waited: before === undefined ? null : Math.max(0, (at - before) / 1000),
        hour: date.getHours(),
        weekday: (date.getDay() + 6) % 7,
      },
    ];
  });
}

/**
 * A folder's project: its name, without the suffix of a worktree. A meta
 * agent's worktree is `<repo>.meta-<id>`, and a folder `<repo>.<suffix>`
 * counts as a worktree when `folders`, the agents' folders, hold `<repo>`
 * next to it.
 */
export function projectOf(
  folder: string,
  folders: ReadonlySet<string>,
): string {
  const path = folder.replace(/\/+$/, "").replace(/\.meta-[a-z0-9-]+$/, "");
  const name = path.lastIndexOf("/") + 1;
  for (let dot = path.indexOf(".", name); dot > 0; ) {
    if (folders.has(path.slice(0, dot))) return path.slice(name, dot);
    dot = path.indexOf(".", dot + 1);
  }
  return path.slice(name) || "/";
}

// ---- numbers ----

export const sum = <T>(xs: readonly T[], of: (x: T) => number): number =>
  xs.reduce((total, x) => total + of(x), 0);

/** The value below which the share `q` of the values lies, or null without values. */
export function quantile(xs: readonly number[], q: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? null
  );
}

const two = (n: number) => String(n).padStart(2, "0");

export const fmt = {
  /** 1,234, then 12.3k, 1.23M, and 1.23B. */
  num(n: number | null): string {
    if (n === null) return "–";
    const a = Math.abs(n);
    if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 1 : 2)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
    if (a >= 1e4) return `${(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
    return Math.round(n).toLocaleString("en-US");
  },
  /** A concurrent count, such as agents alive or working: 1 decimal below 10 unless whole. */
  avg(n: number | null): string {
    if (n === null) return "–";
    const a = Math.abs(n);
    if (a === 0) return "0";
    if (a < 0.05) return "<0.1";
    if (a < 10) {
      const rounded = Math.round(n * 10) / 10;
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    }
    return fmt.num(n);
  },
  /** A span of seconds: "45 s", "3 min 05 s", "2 h 10 min", "1.5 d". */
  span(seconds: number | null): string {
    if (seconds === null) return "–";
    const s = Math.round(seconds);
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.floor(s / 60)} min ${two(s % 60)} s`;
    if (s < 86400)
      return `${Math.floor(s / 3600)} h ${two(Math.floor((s % 3600) / 60))} min`;
    return `${(s / 86400).toFixed(1)} d`;
  },
  /** A span for a narrow place: "45s", "3m 05s", "2h 10m", "1.5d". */
  short(seconds: number | null): string {
    if (seconds === null) return "–";
    const s = Math.round(seconds);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
    if (s < 86400)
      return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
    return `${(s / 86400).toFixed(1)}d`;
  },
  usd(n: number | null): string {
    if (n === null) return "–";
    if (n >= 1e4) return `$${(n / 1e3).toFixed(1)}k`;
    if (n >= 100) return `$${Math.round(n).toLocaleString("en-US")}`;
    if (n > 0 && n < 0.0005) return "<$0.001";
    if (n > 0 && n < 0.1) return `$${n.toFixed(3)}`;
    return `$${n.toFixed(2)}`;
  },
  pct(n: number | null): string {
    return n === null ? "–" : `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
  },
  day(ms: number): string {
    return new Date(ms).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
    });
  },
  time(ms: number): string {
    return new Date(ms).toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  },
};

// ---- measures: what a number says about a set of turns ----

export interface Measure {
  label: string;
  of: (turns: readonly StatTurn[]) => number | null;
  format: (n: number | null) => string;
  /** Its values add up over buckets and groups, so it draws as stacked columns. The others draw as lines. */
  adds: boolean;
  /** Whether less is better, for the color of a change. Without it, a change has no color. */
  less?: boolean;
  /** Limits the turns that this measure groups and splits over (for example, Pi-only cost). */
  scope?: (t: StatTurn) => boolean;
}

const tokens = (t: StatTurn) => t.input + t.cacheRead + t.cacheWrite + t.output;
/**
 * The turns that Robert's prompts started. The stats about his prompts and
 * about the speed count only these: a sub-agent's turn has an agent's prompt,
 * and runs inside the turn of the agent that started it.
 */
export const own = (turns: readonly StatTurn[]) =>
  turns.filter((t) => t.sub === 0);
/** The median over the turns that Robert's prompts started. */
const median =
  (of: (t: StatTurn) => number | null) => (turns: readonly StatTurn[]) =>
    quantile(
      own(turns).flatMap((t) => of(t) ?? []),
      0.5,
    );
const share =
  (part: (t: StatTurn) => number, whole: (t: StatTurn) => number) =>
  (turns: readonly StatTurn[]) => {
    const all = sum(turns, whole);
    return all > 0 ? sum(turns, part) / all : null;
  };

/** What the turns' cache misses of `cause`, or of all causes, cost in dollars. A miss without a price adds none. */
export const lostOf = (turns: readonly StatTurn[], cause?: Cause) =>
  sum(turns, (t) =>
    sum(t.misses, (m) => (!cause || m.cause === cause ? (m.cost ?? 0) : 0)),
  );

/** How many cache misses the turns have, of `cause` or of all causes. */
export const missesOf = (turns: readonly StatTurn[], cause?: Cause) =>
  sum(turns, (t) => t.misses.filter((m) => !cause || m.cause === cause).length);

/** The causes of a cache miss, in the order of the stats page's chart. */
export const CAUSES: readonly Cause[] = ["pause", "branch", "unexplained"];

export const MEASURES = {
  prompts: {
    label: "Prompts",
    of: (turns) => own(turns).length,
    format: fmt.num,
    adds: true,
  },
  agents: {
    label: "Agents prompted",
    of: (turns) => new Set(own(turns).map((t) => t.agent)).size,
    format: fmt.num,
    adds: false,
  },
  chars: {
    label: "Prompt length, median",
    of: median((t) => t.chars),
    format: fmt.num,
    adds: false,
  },
  waited: {
    label: "Agent waited for you, median",
    of: median((t) => t.waited),
    format: fmt.span,
    adds: false,
    less: true,
  },
  interrupted: {
    label: "Turns you stopped",
    of: (turns) => own(turns).filter((t) => t.interrupted).length,
    format: fmt.num,
    adds: true,
  },
  took: {
    label: "Response time, median",
    of: median((t) => t.took),
    format: fmt.span,
    adds: false,
    less: true,
  },
  took90: {
    label: "Response time, 90th percentile",
    of: (turns) =>
      quantile(
        own(turns).map((t) => t.took),
        0.9,
      ),
    format: fmt.span,
    adds: false,
    less: true,
  },
  first: {
    label: "Time to the first reply text, median",
    of: median((t) => t.first),
    format: fmt.span,
    adds: false,
    less: true,
  },
  tokens: {
    label: "Tokens processed",
    of: (turns) => sum(turns, tokens),
    format: fmt.num,
    adds: true,
  },
  output: {
    label: "Output tokens",
    of: (turns) => sum(turns, (t) => t.output),
    format: fmt.num,
    adds: true,
  },
  subTokens: {
    label: "Tokens of sub-agents",
    of: (turns) =>
      sum(
        turns.filter((t) => t.sub !== 0),
        tokens,
      ),
    format: fmt.num,
    adds: true,
  },
  cache: {
    label: "Cache hit rate",
    of: share(
      (t) => t.cacheRead,
      (t) => t.input + t.cacheRead + t.cacheWrite,
    ),
    format: fmt.pct,
    adds: false,
  },
  possible: {
    label: "Cache hit rate possible",
    of: share(
      (t) => t.cacheRead + sum(t.misses, (m) => m.lost),
      (t) => t.input + t.cacheRead + t.cacheWrite,
    ),
    format: fmt.pct,
    adds: false,
  },
  lost: {
    label: "Lost to cache misses",
    of: (turns) => lostOf(turns),
    format: fmt.usd,
    adds: true,
    less: true,
  },
  cost: {
    label: "Estimated cost",
    of: (turns) => sum(turns, (t) => t.cost ?? 0),
    format: fmt.usd,
    adds: true,
    less: true,
  },
  piCost: {
    label: "Pi cost",
    scope: (t) => t.harness === "pi",
    of: (turns) =>
      sum(
        turns.filter((t) => t.harness === "pi"),
        (t) => t.cost ?? 0,
      ),
    format: fmt.usd,
    adds: true,
    less: true,
  },
  calls: {
    label: "Tool calls",
    of: (turns) => sum(turns, (t) => t.calls),
    format: fmt.num,
    adds: true,
  },
  failed: {
    label: "Failed tool calls",
    of: share(
      (t) => t.failed,
      (t) => t.calls,
    ),
    format: fmt.pct,
    adds: false,
    less: true,
  },
  errors: {
    label: "API errors",
    of: (turns) => sum(turns, (t) => t.errors.length),
    format: fmt.num,
    adds: true,
    less: true,
  },
} satisfies Record<string, Measure>;
export type MeasureId = keyof typeof MEASURES;

// ---- dimensions: what the turns split and filter by ----

export const DIMENSIONS = {
  harness: { label: "harness", of: (t: StatTurn) => t.harness },
  model: { label: "model", of: (t: StatTurn) => t.model },
  effort: { label: "effort", of: (t: StatTurn) => t.effort },
  project: { label: "project", of: (t: StatTurn) => t.agent.project },
  kind: { label: "kind", of: (t: StatTurn) => t.agent.kind },
  machine: { label: "machine", of: (t: StatTurn) => t.agent.machine },
};
export type Dimension = keyof typeof DIMENSIONS;
export const DIMENSION_IDS = Object.keys(DIMENSIONS) as Dimension[];

/** The turns by a key, the largest group first. */
export function groupBy<K>(
  turns: readonly StatTurn[],
  of: (t: StatTurn) => K,
): { key: K; turns: StatTurn[] }[] {
  const groups = new Map<K, StatTurn[]>();
  for (const t of turns) {
    const group = groups.get(of(t));
    if (group) group.push(t);
    else groups.set(of(t), [t]);
  }
  return [...groups]
    .map(([key, turns]) => ({ key, turns }))
    .sort((a, b) => b.turns.length - a.turns.length);
}

// ---- the filter ----

/** The days of each range that the page offers. 0 is all time. */
export const RANGES = [1, 7, 30, 90, 0] as const;

/**
 * What the page counts: the turns of the last `days` days, or of all time
 * with 0, or of the span from `from` to `to` in ms, which wins, and of each
 * dimension only the values that its list names. `subs` says whether the
 * turns of sub-agents count too (StatTurn.sub).
 */
export interface StatsFilter {
  days: number;
  span: [from: number, to: number] | null;
  only: Partial<Record<Dimension, string[]>>;
  subs: boolean;
}

export const DEFAULT_FILTER: StatsFilter = {
  days: 30,
  span: null,
  only: {},
  subs: true,
};

/** The filter that the page's query names. A value that does not parse keeps its default. */
export function parseStatsQuery(params: URLSearchParams): StatsFilter {
  const days = Number(params.get("days") ?? DEFAULT_FILTER.days);
  const from = Number(params.get("from"));
  const to = Number(params.get("to"));
  const only: StatsFilter["only"] = {};
  for (const id of DIMENSION_IDS) {
    const values = params.get(id)?.split(",").filter(Boolean);
    if (values?.length) only[id] = values;
  }
  return {
    days: (RANGES as readonly number[]).includes(days)
      ? days
      : DEFAULT_FILTER.days,
    span: from > 0 && to > from ? [from, to] : null,
    only,
    subs: params.get("subs") !== "0",
  };
}

/** The filter as a query, without what the default says. */
export function statsQuery(filter: StatsFilter): string {
  const params = new URLSearchParams();
  if (filter.span) {
    params.set("from", String(filter.span[0]));
    params.set("to", String(filter.span[1]));
  } else if (filter.days !== DEFAULT_FILTER.days) {
    params.set("days", String(filter.days));
  }
  for (const id of DIMENSION_IDS) {
    const values = filter.only[id];
    if (values?.length) params.set(id, values.join(","));
  }
  if (!filter.subs) params.set("subs", "0");
  return params.toString();
}

export type Span = [from: number, to: number];

/** The span that the filter names, in ms. `first` is the oldest turn's time, for all time. */
export function spanOf(filter: StatsFilter, now: number, first: number): Span {
  if (filter.span) return filter.span;
  return [filter.days ? now - filter.days * 86_400_000 : first, now];
}

export function spanLabel(filter: StatsFilter): string {
  if (filter.span)
    return `${fmt.day(filter.span[0])} to ${fmt.day(filter.span[1] - 1)}`;
  if (filter.days === 0) return "all time";
  return filter.days === 1 ? "last 24 hours" : `last ${filter.days} days`;
}

/** The turns of the span that pass the filter, without the filter of the dimension `except`. */
export function select(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  except?: Dimension,
): StatTurn[] {
  const only = DIMENSION_IDS.flatMap((id) => {
    const values = id === except ? undefined : filter.only[id];
    return values?.length ? [{ of: DIMENSIONS[id].of, values }] : [];
  });
  return turns.filter(
    (t) =>
      t.at >= span[0] &&
      t.at < span[1] &&
      (filter.subs || t.sub === 0) &&
      only.every(({ of, values }) => values.includes(of(t))),
  );
}

/** The filter with the value of the dimension switched on or off. */
export function toggled(
  filter: StatsFilter,
  dimension: Dimension,
  value: string,
): StatsFilter {
  const had = filter.only[dimension] ?? [];
  const values = had.includes(value)
    ? had.filter((v) => v !== value)
    : [...had, value];
  return { ...filter, only: { ...filter.only, [dimension]: values } };
}

/**
 * The filter with only this value of the dimension, or with all its values
 * when the value was the only one already.
 */
export function solo(
  filter: StatsFilter,
  dimension: Dimension,
  value: string,
): StatsFilter {
  const had = filter.only[dimension] ?? [];
  const values = had.length === 1 && had[0] === value ? [] : [value];
  return { ...filter, only: { ...filter.only, [dimension]: values } };
}

// ---- buckets of time, in the reader's time zone ----

export type Unit = "hour" | "day" | "week" | "month";

/** The bucket size that fits the span: hours up to two days, days up to 100, then weeks. */
export const unitFor = ([from, to]: Span): Unit =>
  to - from <= 2 * 86_400_000
    ? "hour"
    : to - from <= 100 * 86_400_000
      ? "day"
      : "week";

function floor(ms: number, unit: Unit): Date {
  const d = new Date(ms);
  if (unit === "hour") d.setMinutes(0, 0, 0);
  else d.setHours(0, 0, 0, 0);
  if (unit === "week") d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (unit === "month") d.setDate(1);
  return d;
}

function next(ms: number, unit: Unit): number {
  const d = new Date(ms);
  if (unit === "hour") d.setHours(d.getHours() + 1);
  else if (unit === "day") d.setDate(d.getDate() + 1);
  else if (unit === "week") d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  return d.getTime();
}

export interface Bucket {
  from: number;
  to: number;
  /** Its full name, for a tooltip. */
  label: string;
  /** Its tick on the axis. */
  tick: string;
  /** The name of the day or month that it starts, for the tick that leads it. */
  lead: string | null;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const weekdayName = (weekday: number) => WEEKDAYS[weekday] ?? "";

/** The buckets that cover the span, oldest first. */
export function buckets(span: Span, unit: Unit): Bucket[] {
  const out: Bucket[] = [];
  const month = (d: Date) => d.toLocaleDateString("en-GB", { month: "short" });
  for (let at = floor(span[0], unit).getTime(); at < span[1]; ) {
    const d = new Date(at);
    const to = next(at, unit);
    const label =
      unit === "hour"
        ? `${fmt.day(at)}, ${two(d.getHours())}:00`
        : unit === "month"
          ? d.toLocaleDateString("en-GB", { month: "short", year: "numeric" })
          : unit === "week"
            ? `week of ${fmt.day(at)}`
            : `${weekdayName((d.getDay() + 6) % 7)} ${fmt.day(at)}`;
    const tick =
      unit === "hour"
        ? two(d.getHours())
        : unit === "month"
          ? month(d)
          : String(d.getDate());
    const lead =
      unit === "hour"
        ? d.getHours() === 0
          ? fmt.day(at)
          : null
        : unit !== "month" && d.getDate() <= (unit === "week" ? 7 : 1)
          ? month(d)
          : null;
    out.push({ from: at, to, label, tick, lead });
    at = to;
  }
  return out;
}

export interface Series {
  buckets: Bucket[];
  /** One group without a dimension, or else the `top` largest and "other". */
  groups: { key: string; values: (number | null)[] }[];
}

/** The key of the group that holds what the largest groups leave. */
export const OTHER = "other";

/** A measure over the span's buckets, split by a dimension or not. */
export function series(
  turns: readonly StatTurn[],
  span: Span,
  unit: Unit,
  measure: MeasureId,
  dimension?: Dimension,
  top = 5,
): Series {
  const all = buckets(span, unit);
  const { of, adds, scope } = MEASURES[measure] as Measure;
  const scoped = scope ? turns.filter(scope) : turns;
  const values = (rows: readonly StatTurn[]) =>
    perBucket(rows, all).map((x) => (x.length ? of(x) : adds ? 0 : null));
  if (!dimension) {
    return { buckets: all, groups: [{ key: measure, values: values(scoped) }] };
  }
  const groups = groupBy(scoped, DIMENSIONS[dimension].of);
  const rest = groups.slice(top).flatMap((g) => g.turns);
  rest.sort((a, b) => a.at - b.at);
  return {
    buckets: all,
    groups: [
      ...groups.slice(0, top),
      ...(rest.length ? [{ key: OTHER, turns: rest }] : []),
    ].map((g) => ({ key: g.key, values: values(g.turns) })),
  };
}

/** The turns, or other rows with a time, of each bucket. The rows come oldest first, and so do the buckets. */
export function perBucket<T extends { at: number }>(
  rows: readonly T[],
  all: readonly Bucket[],
) {
  const per: T[][] = all.map(() => []);
  let i = 0;
  for (const t of rows) {
    while (i < all.length - 1 && t.at >= (all[i]?.to ?? 0)) i++;
    if (t.at >= (all[i]?.from ?? 0)) per[i]?.push(t);
  }
  return per;
}

/** Robert's prompts of each hour of each weekday: 7 rows of 24, Monday first. */
export function week(turns: readonly StatTurn[]): number[][] {
  const cells = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const t of own(turns)) {
    const row = cells[t.weekday];
    if (row) row[t.hour] = (row[t.hour] ?? 0) + 1;
  }
  return cells;
}

/**
 * The agents of the turns with their turns, the one that worked the longest
 * first. A harness's own subagent has no row: its turns ran inside its
 * agent's.
 */
export function agentsOf(
  turns: readonly StatTurn[],
): { agent: StatsAgentJson; turns: StatTurn[]; worked: number }[] {
  return groupBy(
    turns.filter((t) => t.sub !== 2),
    (t) => t.agent,
  )
    .map((g) => ({
      agent: g.key,
      turns: g.turns,
      worked: sum(g.turns, (t) => t.took),
    }))
    .sort((a, b) => b.worked - a.worked);
}

// ---- alive and actively working agents over time ----

const AGENT_DIMENSION: Record<Dimension, (a: StatsAgentJson) => string> = {
  harness: (a) => a.harness,
  model: (a) => a.model,
  effort: (a) => a.effort,
  project: (a) => a.project,
  kind: (a) => a.kind,
  machine: (a) => a.machine,
};

/** The agents that pass the filter, without the filter of the dimension `except`. */
export function selectAgents(
  agents: readonly StatsAgentJson[],
  filter: StatsFilter,
  except?: Dimension,
): StatsAgentJson[] {
  const only = DIMENSION_IDS.flatMap((id) => {
    const values = id === except ? undefined : filter.only[id];
    return values?.length ? [{ of: AGENT_DIMENSION[id], values }] : [];
  });
  return agents.filter(
    (a) =>
      (filter.subs || a.kind !== "worker") &&
      only.every(({ of, values }) => values.includes(of(a))),
  );
}

export interface AliveNowCounts {
  alive: number;
  working: number;
  blocked: number;
  idle: number;
}

/** How many of the given agents are open right now, by live status. */
export function aliveNow(agents: readonly StatsAgentJson[]): AliveNowCounts {
  let alive = 0;
  let working = 0;
  let blocked = 0;
  let idle = 0;
  for (const a of agents) {
    if (a.closedAt !== null) continue;
    alive++;
    if (a.status === "working") working++;
    else if (a.status === "blocked") blocked++;
    else idle++;
  }
  return { alive, working, blocked, idle };
}

export type Interval = [from: number, to: number];

export interface ConcurrencyStats {
  /** Time-weighted average simultaneous count over the window, or null when empty. */
  avg: number | null;
  /** Maximum simultaneous count at any instant inside the window. */
  peak: number;
  /** How many intervals overlapped the window. */
  count: number;
}

/** Merges overlapping or touching intervals, oldest first. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Interval[] = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (!last || s > last[1]) out.push([s, e]);
    else if (e > last[1]) last[1] = e;
  }
  return out;
}

/** Time-weighted average, peak simultaneous count, and overlap count over `[from, to)`. */
export function intervalStats(
  intervals: readonly Interval[],
  from: number,
  to: number,
): ConcurrencyStats {
  const dt = to - from;
  if (!(dt > 0)) return { avg: null, peak: 0, count: 0 };
  let totalMs = 0;
  let initial = 0;
  let count = 0;
  const events: [at: number, delta: number][] = [];
  for (const [s, e] of intervals) {
    if (e <= from || s >= to) continue;
    count++;
    const cs = Math.max(s, from);
    const ce = Math.min(e, to);
    totalMs += ce - cs;
    if (cs === from) initial++;
    else events.push([cs, 1]);
    if (ce < to) events.push([ce, -1]);
  }
  // Ends (-1) sort before starts (+1) at the same timestamp for half-open intervals.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = initial;
  let peak = initial;
  for (const [, delta] of events) {
    cur += delta;
    if (cur > peak) peak = cur;
  }
  return { avg: totalMs / dt, peak, count };
}

/** Each agent's alive lifespan `[createdAt, closedAt ?? now]`. */
export function aliveIntervals(
  agents: readonly StatsAgentJson[],
  now: number,
): Interval[] {
  const out: Interval[] = [];
  for (const a of agents) {
    if (a.createdAt === null) continue;
    const end = a.closedAt ?? now;
    if (end > a.createdAt) out.push([a.createdAt, end]);
  }
  return out;
}

/**
 * Turns that represent an ama agent actively working during `span` and passing
 * the filter (without `except`). Excludes harness-internal subagents (`sub === 2`),
 * whose work runs inside their parent agent's turn.
 */
function selectWorkingTurns(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  now: number,
  except?: Dimension,
): StatTurn[] {
  const only = DIMENSION_IDS.flatMap((id) => {
    const values = id === except ? undefined : filter.only[id];
    return values?.length ? [{ of: DIMENSIONS[id].of, values }] : [];
  });
  return turns.filter((t) => {
    if (t.sub === 2) return false;
    if (!filter.subs && t.sub !== 0) return false;
    const end = Math.min(t.at + t.took * 1000, t.agent.closedAt ?? now, now);
    return (
      end > t.at &&
      t.at < span[1] &&
      end > span[0] &&
      only.every(({ of, values }) => values.includes(of(t)))
    );
  });
}

/** Merges turn intervals per agent so one agent never counts twice at any instant. */
function mergedTurnIntervals(
  turns: readonly StatTurn[],
  now: number,
): Interval[] {
  const byAgent = new Map<StatsAgentJson, Interval[]>();
  for (const t of turns) {
    const end = Math.min(t.at + t.took * 1000, t.agent.closedAt ?? now, now);
    if (end <= t.at) continue;
    const list = byAgent.get(t.agent);
    if (list) list.push([t.at, end]);
    else byAgent.set(t.agent, [[t.at, end]]);
  }
  const out: Interval[] = [];
  for (const list of byAgent.values()) out.push(...mergeIntervals(list));
  return out;
}

/** Merged per-agent actively working intervals overlapping `span` that pass the filter. */
export function workingIntervals(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  now: number,
  except?: Dimension,
): Interval[] {
  return mergedTurnIntervals(
    selectWorkingTurns(turns, filter, span, now, except),
    now,
  );
}

/** Average and peak concurrency in each bucket, clamped to `[span[0], min(span[1], now)]`. */
export function concurrencyOver(
  intervals: readonly Interval[],
  span: Span,
  unit: Unit,
  now: number,
): { buckets: Bucket[]; avg: (number | null)[]; peak: number[] } {
  const all = buckets(span, unit);
  const end = Math.min(span[1], now);
  const avg: (number | null)[] = [];
  const peak: number[] = [];
  for (const b of all) {
    const stats = intervalStats(
      intervals,
      Math.max(b.from, span[0]),
      Math.min(b.to, end),
    );
    avg.push(stats.avg);
    peak.push(stats.peak);
  }
  return { buckets: all, avg, peak };
}

/** Average concurrent alive agents per value of `dimension`, largest first. */
export function aliveByDimension(
  agents: readonly StatsAgentJson[],
  filter: StatsFilter,
  span: Span,
  now: number,
  dimension: Dimension,
): { key: string; value: number }[] {
  const end = Math.min(span[1], now);
  const groups = new Map<string, StatsAgentJson[]>();
  for (const a of selectAgents(agents, filter, dimension)) {
    const key = AGENT_DIMENSION[dimension](a);
    const list = groups.get(key);
    if (list) list.push(a);
    else groups.set(key, [a]);
  }
  const picked = new Set(filter.only[dimension] ?? []);
  return [...groups]
    .map(([key, list]) => ({
      key,
      value: intervalStats(aliveIntervals(list, now), span[0], end).avg ?? 0,
    }))
    .filter((g) => g.value > 0 || picked.has(g.key))
    .sort((a, b) => b.value - a.value);
}

/** Average concurrent actively working agents per value of `dimension`, largest first. */
export function workingByDimension(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  now: number,
  dimension: Dimension,
): { key: string; value: number }[] {
  const end = Math.min(span[1], now);
  const groups = groupBy(
    selectWorkingTurns(turns, filter, span, now, dimension),
    DIMENSIONS[dimension].of,
  );
  const picked = new Set(filter.only[dimension] ?? []);
  return groups
    .map((g) => ({
      key: g.key,
      value:
        intervalStats(mergedTurnIntervals(g.turns, now), span[0], end).avg ?? 0,
    }))
    .filter((g) => g.value > 0 || picked.has(g.key))
    .sort((a, b) => b.value - a.value);
}

/** Average concurrent actively working agents over the span's buckets, split by a dimension. */
export function workingSeries(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  unit: Unit,
  now: number,
  dimension: Dimension,
  top = 5,
): Series & { peaks: number[] } {
  const matching = selectWorkingTurns(turns, filter, span, now);
  const total = concurrencyOver(
    mergedTurnIntervals(matching, now),
    span,
    unit,
    now,
  );
  const end = Math.min(span[1], now);
  const grouped = groupBy(matching, DIMENSIONS[dimension].of)
    .map((g) => {
      const intervals = mergedTurnIntervals(g.turns, now);
      return {
        key: g.key,
        intervals,
        avg: intervalStats(intervals, span[0], end).avg ?? 0,
      };
    })
    .filter((g) => g.avg > 0)
    .sort((a, b) => b.avg - a.avg);
  const rest = grouped.slice(top).flatMap((g) => g.intervals);
  const seriesGroups = [
    ...grouped.slice(0, top).map((g) => ({
      key: g.key,
      values: concurrencyOver(g.intervals, span, unit, now).avg,
    })),
    ...(rest.length
      ? [{ key: OTHER, values: concurrencyOver(rest, span, unit, now).avg }]
      : []),
  ];
  return { buckets: total.buckets, groups: seriesGroups, peaks: total.peak };
}

// ---- agent age and lifespan ----

/**
 * Age (in seconds) of `agent` within `[from, to]`, evaluated at
 * `min(closedAt ?? now, to) - createdAt`. Returns null when `createdAt` is
 * unknown or the agent was not alive during `[from, to]`.
 */
export function agentAgeInSpan(
  agent: StatsAgentJson,
  from: number,
  to: number,
  now: number,
): number | null {
  if (agent.createdAt === null) return null;
  const end = agent.closedAt ?? now;
  if (end <= from || agent.createdAt >= to || end <= agent.createdAt)
    return null;
  const at = Math.min(end, to);
  return at > agent.createdAt ? (at - agent.createdAt) / 1000 : null;
}

export interface AgentAgeSummary {
  /** Number of agents with a known age in the window. */
  count: number;
  /** Median age in seconds, or null when none. */
  median: number | null;
  /** 90th-percentile age in seconds, or null when none. */
  p90: number | null;
  /** The oldest agent in the window, with its age in seconds, or null when none. */
  oldest: { agent: StatsAgentJson; age: number } | null;
}

/** Median, p90, and oldest age (in seconds) across `agents` alive during `[from, to]`. */
export function agentAgeStats(
  agents: readonly StatsAgentJson[],
  from: number,
  to: number,
  now: number,
): AgentAgeSummary {
  const ages: number[] = [];
  let oldest: { agent: StatsAgentJson; age: number } | null = null;
  for (const agent of agents) {
    const secs = agentAgeInSpan(agent, from, to, now);
    if (secs === null) continue;
    ages.push(secs);
    if (oldest === null || secs > oldest.age) oldest = { agent, age: secs };
  }
  return {
    count: ages.length,
    median: quantile(ages, 0.5),
    p90: quantile(ages, 0.9),
    oldest,
  };
}

/** Current age summary (median, p90, oldest) of open agents (`closedAt === null`). */
export function openAgentAgeStats(
  agents: readonly StatsAgentJson[],
  now: number,
): AgentAgeSummary {
  const ages: number[] = [];
  let oldest: { agent: StatsAgentJson; age: number } | null = null;
  for (const agent of agents) {
    if (agent.closedAt !== null || agent.createdAt === null) continue;
    const secs = Math.max(0, (now - agent.createdAt) / 1000);
    ages.push(secs);
    if (oldest === null || secs > oldest.age) oldest = { agent, age: secs };
  }
  return {
    count: ages.length,
    median: quantile(ages, 0.5),
    p90: quantile(ages, 0.9),
    oldest,
  };
}

/** Median and p90 agent age per bucket, clamped to `[span[0], min(span[1], now)]`. */
export function agentAgeOver(
  agents: readonly StatsAgentJson[],
  span: Span,
  unit: Unit,
  now: number,
): { buckets: Bucket[]; median: (number | null)[]; p90: (number | null)[] } {
  const all = buckets(span, unit);
  const end = Math.min(span[1], now);
  const median: (number | null)[] = [];
  const p90: (number | null)[] = [];
  for (const b of all) {
    const from = Math.max(b.from, span[0]);
    const to = Math.min(b.to, end);
    if (to <= from) {
      median.push(null);
      p90.push(null);
      continue;
    }
    const stats = agentAgeStats(agents, from, to, now);
    median.push(stats.median);
    p90.push(stats.p90);
  }
  return { buckets: all, median, p90 };
}

/** Median agent age per value of `dimension`, largest first. */
export function agentAgeByDimension(
  agents: readonly StatsAgentJson[],
  filter: StatsFilter,
  span: Span,
  now: number,
  dimension: Dimension,
): { key: string; value: number }[] {
  const end = Math.min(span[1], now);
  const groups = new Map<string, StatsAgentJson[]>();
  for (const a of selectAgents(agents, filter, dimension)) {
    const key = AGENT_DIMENSION[dimension](a);
    const list = groups.get(key);
    if (list) list.push(a);
    else groups.set(key, [a]);
  }
  const picked = new Set(filter.only[dimension] ?? []);
  return [...groups]
    .map(([key, list]) => ({
      key,
      value: agentAgeStats(list, span[0], end, now).median,
    }))
    .filter(
      (g): g is { key: string; value: number } =>
        (g.value !== null && g.value > 0) ||
        (picked.has(g.key) && g.value !== null),
    )
    .sort((a, b) => b.value - a.value);
}

/** Median agent age over the span's buckets, split by a dimension (top groups + OTHER). */
export function agentAgeSeries(
  agents: readonly StatsAgentJson[],
  filter: StatsFilter,
  span: Span,
  unit: Unit,
  now: number,
  dimension: Dimension,
  top = 5,
): Series {
  const filtered = selectAgents(agents, filter);
  const all = buckets(span, unit);
  const end = Math.min(span[1], now);
  const groups = new Map<string, StatsAgentJson[]>();
  for (const a of filtered) {
    const key = AGENT_DIMENSION[dimension](a);
    const list = groups.get(key);
    if (list) list.push(a);
    else groups.set(key, [a]);
  }
  const ranked = [...groups]
    .map(([key, list]) => ({
      key,
      list,
      median: agentAgeStats(list, span[0], end, now).median,
    }))
    .filter(
      (g): g is { key: string; list: StatsAgentJson[]; median: number } =>
        g.median !== null,
    )
    .sort((a, b) => b.median - a.median);
  const rest = ranked.slice(top).flatMap((g) => g.list);
  const seriesGroups = [
    ...ranked.slice(0, top).map((g) => ({
      key: g.key,
      values: agentAgeOver(g.list, span, unit, now).median,
    })),
    ...(rest.length
      ? [{ key: OTHER, values: agentAgeOver(rest, span, unit, now).median }]
      : []),
  ];
  return { buckets: all, groups: seriesGroups };
}

// ---- tools & shell commands ----

export interface ToolCount {
  tool: string;
  total: number;
  /** Counts per group key when broken down by a dimension, in `groups` order (non-zero only). */
  by: { key: string; count: number }[];
}

export interface ToolBreakdown {
  /** Total calls across all turns. */
  totalCalls: number;
  /** Number of distinct items called across all turns. */
  totalTools: number;
  /** Top `top` dimension values by calls, plus OTHER when more exist. Empty without a dimension. */
  groups: string[];
  /** Top `limit` items, most-called first. */
  tools: ToolCount[];
}

/** How shell commands group in `commandBreakdown`: `"subcommand"` (`git status`) or `"program"` (`git`). */
export type CommandGroup = "subcommand" | "program";

function countBreakdown(
  turns: readonly StatTurn[],
  entriesOf: (t: StatTurn) => Iterable<[name: string, count: number]>,
  dimension?: Dimension | null,
  limit = 30,
  top = 5,
): ToolBreakdown {
  const totals = new Map<string, number>();
  const dimTotals = new Map<string, number>();
  const perItem = new Map<string, Map<string, number>>();
  const ofDim = dimension ? DIMENSIONS[dimension].of : null;
  let totalCalls = 0;

  for (const t of turns) {
    const dimKey = ofDim ? ofDim(t) : null;
    for (const [name, n] of entriesOf(t)) {
      if (!(n > 0)) continue;
      totalCalls += n;
      totals.set(name, (totals.get(name) ?? 0) + n);
      if (dimKey !== null) {
        dimTotals.set(dimKey, (dimTotals.get(dimKey) ?? 0) + n);
        let by = perItem.get(name);
        if (!by) {
          by = new Map<string, number>();
          perItem.set(name, by);
        }
        by.set(dimKey, (by.get(dimKey) ?? 0) + n);
      }
    }
  }

  let groups: string[] = [];
  let topSet: Set<string> | null = null;
  if (ofDim) {
    const ranked = [...dimTotals].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const kept = ranked.slice(0, top).map(([k]) => k);
    topSet = new Set(kept);
    groups = ranked.length > top ? [...kept, OTHER] : kept;
  }

  const rankedItems = [...totals]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);

  const tools: ToolCount[] = rankedItems.map(([tool, total]) => {
    if (!topSet) return { tool, total, by: [] };
    const counts = perItem.get(tool);
    if (!counts) return { tool, total, by: [] };
    const by: { key: string; count: number }[] = [];
    let other = 0;
    for (const [k, n] of counts) {
      if (!topSet.has(k)) other += n;
    }
    for (const g of groups) {
      const count = g === OTHER ? other : (counts.get(g) ?? 0);
      if (count > 0) by.push({ key: g, count });
    }
    return { tool, total, by };
  });

  return { totalCalls, totalTools: totals.size, groups, tools };
}

/**
 * Counts tool calls across `turns`, returning the top `limit` tools (default 30),
 * optionally broken down by `dimension` into its top `top` values (default 5) plus OTHER.
 */
export function toolBreakdown(
  turns: readonly StatTurn[],
  dimension?: Dimension | null,
  limit = 30,
  top = 5,
): ToolBreakdown {
  return countBreakdown(
    turns,
    (t) => Object.entries(t.tools),
    dimension,
    limit,
    top,
  );
}

const commandEntries = (
  t: StatTurn,
  group: CommandGroup,
): [string, number][] =>
  group === "program"
    ? Object.entries(t.commands).map(([cmd, n]) => [programOf(cmd), n])
    : Object.entries(t.commands);

/**
 * Counts shell commands run across `turns` (from Bash/shell/run_command/bash/exec),
 * returning the top `limit` commands (default 30), optionally broken down by `dimension`.
 */
export function commandBreakdown(
  turns: readonly StatTurn[],
  dimension?: Dimension | null,
  group: CommandGroup = "subcommand",
  limit = 30,
  top = 5,
): ToolBreakdown {
  return countBreakdown(
    turns,
    (t) => commandEntries(t, group),
    dimension,
    limit,
    top,
  );
}

export interface DimensionTopTools {
  key: string;
  /** Total calls for this dimension value. */
  calls: number;
  /** Top items for this dimension value, most-called first. */
  top: { tool: string; count: number }[];
}

function topCountsByDimension(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  dimension: Dimension,
  entriesOf: (t: StatTurn) => Iterable<[name: string, count: number]>,
  topItems = 5,
): DimensionTopTools[] {
  const pool = select(turns, filter, span, dimension);
  const picked = new Set(filter.only[dimension] ?? []);
  return groupBy(pool, DIMENSIONS[dimension].of)
    .map((g) => {
      const bd = countBreakdown(g.turns, entriesOf, null, topItems);
      return {
        key: g.key,
        calls: bd.totalCalls,
        top: bd.tools.map((t) => ({ tool: t.tool, count: t.total })),
      };
    })
    .filter((g) => g.calls > 0 || picked.has(g.key))
    .sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
}

/**
 * Tool calls and top tools per value of `dimension`, under the other filters
 * (so the dimension's own filter can widen again), largest total calls first.
 */
export function topToolsByDimension(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  dimension: Dimension,
  topTools = 5,
): DimensionTopTools[] {
  return topCountsByDimension(
    turns,
    filter,
    span,
    dimension,
    (t) => Object.entries(t.tools),
    topTools,
  );
}

/**
 * Shell command calls and top commands per value of `dimension`, under the other filters
 * (so the dimension's own filter can widen again), largest total calls first.
 */
export function topCommandsByDimension(
  turns: readonly StatTurn[],
  filter: StatsFilter,
  span: Span,
  dimension: Dimension,
  group: CommandGroup = "subcommand",
  topCommands = 5,
): DimensionTopTools[] {
  return topCountsByDimension(
    turns,
    filter,
    span,
    dimension,
    (t) => commandEntries(t, group),
    topCommands,
  );
}
