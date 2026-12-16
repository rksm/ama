// The feed: `ama agent feed`. It looks at the session's folder as the watch
// does (watch.ts), and derives each open agent's facts from its transcript
// (facts.ts), but it keeps what it sends as tables of rows, so that each
// dashboard gets only what its copy lacks (DATA-FEED.org, "Tables").
//
// The dashboard writes one line first, its group digests of each table, and
// keeps stdin open; the feed ends when stdin closes. The feed answers:
//
//   {"type":"hello","proto":1,"feed":1,"session":…}
//   {"type":"group","table":…,"group":"3f","rows":{key: row, …}}
//                       a whole group that differs from the dashboard's copy
//   {"type":"ready","tables":[…]}   the tables' groups are all there
//   {"type":"row","table":…,"key":…,"value":…}  a new row
//   {"type":"set","table":…,"key":…,"fields":{…},"unset":[…]}
//                       the fields of a row that changed, and those that went
//   {"type":"remove","table":…,"key":…}
//   {"type":"closed","record":{…}}  an agent that closed, or the record of a
//                       closed one that changed; it leaves the open agents
//   {"type":"gone","id":…}          a forgotten agent
//
// The tables are the open agents, the workspaces, the records that it
// cannot read, the facts, and (when the dashboard's have line names it)
// the routines. The first three are ready after one look at the folder,
// the facts once every open agent's transcript was read, and the routines
// once the routines repo and state folder were scanned. An agents row
// leaves only by a closed, an unreadable, or a gone line.

import { errorMessage } from "../shared/errors.ts";
import type { MachineMetricSample } from "../shared/status.ts";
import type { AgentMeta } from "../view/meta.ts";
import type { RoutineFeedRow } from "../view/routines.ts";
import {
  canonical,
  differingGroups,
  groupDigests,
  groupOf,
  isDigests,
  rowTag,
} from "../view/table.ts";
import { type AgentFacts, trackFacts } from "./facts.ts";
import { type Env, stateDir } from "./paths.ts";
import { type AgentRecord, isObject, PROTO, type Workspace } from "./record.ts";
import { routinesLook, routinesLookMs } from "./routines/feed.ts";
import {
  createSystemMetricsSampler,
  INITIAL_METRICS_DELAY_MS,
  metricsIntervalMs,
} from "./sys-metrics.ts";
import { lookMs, sessionLook } from "./watch.ts";

/** The version of the feed's lines. */
export const FEED = 1;

export const TABLES = [
  "agents",
  "workspaces",
  "unreadable",
  "facts",
  "routines",
  "meta",
] as const;
export type Table = (typeof TABLES)[number];

/**
 * An open agent's row: its record as the watch shows it, without the
 * requests that it handled, which only its runner reads and which change
 * with many writes.
 */
export type OpenRow = Omit<AgentRecord, "handled">;

/** An agent's facts, with the conversation that they were read from. */
export interface FeedFacts extends AgentFacts {
  conversation: string | null;
}

/** The value of each table's rows. */
export interface Rows {
  agents: OpenRow;
  workspaces: Workspace;
  unreadable: { reason: string };
  facts: FeedFacts;
  routines: RoutineFeedRow;
  meta: AgentMeta;
}

export type FeedLine =
  | {
      type: "hello";
      proto: number;
      feed: number;
      session: string;
    }
  | {
      type: "group";
      table: Table;
      group: string;
      rows: Record<string, unknown>;
    }
  | { type: "ready"; tables: Table[] }
  | { type: "row"; table: Table; key: string; value: unknown }
  | {
      type: "set";
      table: Table;
      key: string;
      fields: Record<string, unknown>;
      unset: string[];
    }
  | { type: "remove"; table: Table; key: string }
  | { type: "closed"; record: AgentRecord; meta?: AgentMeta }
  | { type: "gone"; id: string }
  | { type: "routines-error"; error: string }
  | { type: "metrics"; sample: MachineMetricSample };

/** The dashboard's group digests of its copy of each table: the feed's first line of stdin. */
export type Have = Partial<Record<Table, Record<string, string>>>;

/** The digests of the line, or null for a line that is not one. A table that the feed does not know is left out. */
export function parseHave(line: string): Have | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(data) || data.feed !== FEED || !isObject(data.groups)) {
    return null;
  }
  const have: Have = {};
  for (const table of TABLES) {
    const groups = data.groups[table];
    if (groups === undefined) continue;
    if (!isDigests(groups)) return null;
    have[table] = groups;
  }
  return have;
}

/** The change from one row to the next, as the line that says it, or null when nothing changed. */
export function rowChange(
  table: Table,
  key: string,
  old: unknown,
  value: unknown,
): FeedLine | null {
  if (value === undefined) {
    return old === undefined ? null : { type: "remove", table, key };
  }
  if (!isObject(old) || !isObject(value)) {
    return canonical(old) === canonical(value)
      ? null
      : { type: "row", table, key, value };
  }
  const fields: Record<string, unknown> = {};
  const unset: string[] = [];
  for (const field of new Set([...Object.keys(old), ...Object.keys(value)])) {
    if (value[field] === undefined) {
      if (old[field] !== undefined) unset.push(field);
    } else if (
      // canonical() writes an absent field as null, as a field of null.
      old[field] === undefined ||
      canonical(old[field]) !== canonical(value[field])
    ) {
      fields[field] = value[field];
    }
  }
  return Object.keys(fields).length || unset.length
    ? { type: "set", table, key, fields, unset }
    : null;
}

/** The agent's open row. */
export function openRow(record: AgentRecord): OpenRow {
  const { handled: _, ...row } = record;
  return row;
}

/**
 * Feeds the session's tables to a dashboard that has `have`, until `rest`,
 * the rest of stdin, ends.
 */
export async function feed(
  session: string,
  env: Env,
  have: Have,
  rest: AsyncIterable<string>,
  makeRoutinesLook: typeof routinesLook = routinesLook,
): Promise<void> {
  let ended = false;
  void (async () => {
    for await (const _ of rest);
    ended = true;
  })();

  /** Each table as the dashboard has it, after the lines so far. */
  const sent: Record<Table, Map<string, unknown>> = {
    agents: new Map(),
    workspaces: new Map(),
    unreadable: new Map(),
    facts: new Map(),
    routines: new Map(),
    meta: new Map(),
  };
  const sendMeta = have.meta !== undefined;
  /** Sends the change of the row to `value`, or its removal for undefined. */
  function put<T extends Table>(
    table: T,
    key: string,
    value: Rows[T] | undefined,
  ): void {
    const line = rowChange(table, key, sent[table].get(key), value);
    if (!line) return;
    if (value === undefined) sent[table].delete(key);
    else sent[table].set(key, value);
    print(line);
  }
  /** Sends each group of the table that differs from the dashboard's, and takes the rows as sent. */
  function sync<T extends Table>(table: T, rows: Map<string, Rows[T]>): void {
    const mine = groupDigests(
      [...rows].map(([key, row]) => [key, rowTag(row)] as const),
    );
    for (const group of differingGroups(mine, have[table] ?? {})) {
      const inGroup = [...rows].filter(([key]) => groupOf(key) === group);
      print({
        type: "group",
        table,
        group,
        rows: Object.fromEntries(inGroup),
      });
    }
    sent[table] = new Map(rows);
  }

  // The facts wait in `facts` until every open agent's first read is done,
  // and then go as their table's groups.
  const facts = new Map<string, FeedFacts>();
  let factsReady = false;
  const putFacts = (id: string, value: FeedFacts | undefined) => {
    if (factsReady) put("facts", id, value);
    else if (value) facts.set(id, value);
    else facts.delete(id);
  };
  const tracker = trackFacts((id, found) => {
    // The tracker drops a read of an agent that moved to another
    // conversation or left, so its facts belong to the agent's row now.
    const row = sent.agents.get(id) as OpenRow | undefined;
    if (row) {
      putFacts(id, {
        ...found,
        conversation: row.conversation?.value ?? null,
      });
    }
  });
  const forget = (id: string) => {
    tracker.remove(id);
    putFacts(id, undefined);
  };

  // A failed agents look ends the feed, and its tracker stops with it, so no
  // late read writes while ama exits. The routines table is secondary: an
  // initial failure logs to stderr, sends `routines-error`, and disables
  // routines for this feed without ending the agents feed.
  try {
    const look = sessionLook(session, env);
    await look.first();
    print({
      type: "hello",
      proto: PROTO,
      feed: FEED,
      session,
    });
    sync("agents", new Map(look.open().map((r) => [r.id, openRow(r)])));
    sync("workspaces", new Map(look.workspaces().map((w) => [w.id, w])));
    sync(
      "unreadable",
      new Map(look.unreadable().map(({ id, reason }) => [id, { reason }])),
    );
    if (sendMeta) sync("meta", look.openMeta());
    print({
      type: "ready",
      tables: [
        "agents",
        "workspaces",
        "unreadable",
        ...(sendMeta ? (["meta"] as const) : []),
      ],
    });
    for (const record of look.open()) tracker.update(record);
    void tracker.firstReads().then(() => {
      if (ended) return;
      sync("facts", facts);
      factsReady = true;
      print({ type: "ready", tables: ["facts"] });
    });

    let rLook: ReturnType<typeof routinesLook> | null = null;
    let routinesReady = false;
    let routinesInFlight = false;
    let lastRoutinesLook = 0;
    let lastRoutinesError: string | null = null;
    const logRoutinesError = (err: unknown) => {
      const msg = errorMessage(err);
      if (msg === lastRoutinesError) return;
      lastRoutinesError = msg;
      console.error(`ama agent feed: the routines: ${msg}`);
    };
    const failRoutines = (err: unknown) => {
      rLook = null;
      routinesReady = false;
      logRoutinesError(err);
      if (!ended) print({ type: "routines-error", error: errorMessage(err) });
    };
    if (have.routines !== undefined) {
      try {
        const lookR = makeRoutinesLook(session, env);
        rLook = lookR;
        void lookR.first().then(
          (rows) => {
            if (ended || rLook !== lookR) return;
            lastRoutinesError = null;
            sync("routines", rows);
            routinesReady = true;
            lastRoutinesLook = Date.now();
            print({ type: "ready", tables: ["routines"] });
          },
          (err) => {
            if (!ended) failRoutines(err);
          },
        );
      } catch (err) {
        failRoutines(err);
      }
    }

    const rLookMs = routinesLookMs(env);
    const metricsMs = metricsIntervalMs(env);
    const metricsSampler =
      metricsMs > 0 ? createSystemMetricsSampler(stateDir(env), env) : null;
    let metricsInFlight = false;
    let nextMetricsAt =
      metricsSampler !== null
        ? Date.now() + Math.min(INITIAL_METRICS_DELAY_MS, metricsMs)
        : Number.POSITIVE_INFINITY;
    if (metricsSampler) {
      metricsInFlight = true;
      void metricsSampler
        .prime()
        .catch(() => {})
        .finally(() => {
          metricsInFlight = false;
          nextMetricsAt =
            Date.now() + Math.min(INITIAL_METRICS_DELAY_MS, metricsMs);
        });
    }
    while (!ended) {
      await Bun.sleep(lookMs(env));
      const changes = await look.next();
      const closedSent = new Set<string>();
      for (const id of changes.agents) {
        const record = look.record(id);
        const reason = look.reason(id);
        if (record?.closed) {
          put("unreadable", id, undefined);
          sent.agents.delete(id);
          if (sendMeta) sent.meta.delete(id);
          const meta = sendMeta ? (look.meta(id) ?? {}) : undefined;
          print({
            type: "closed",
            record,
            ...(meta !== undefined ? { meta } : {}),
          });
          closedSent.add(id);
          forget(id);
        } else if (record) {
          put("unreadable", id, undefined);
          put("agents", id, openRow(record));
          if (sendMeta) put("meta", id, look.meta(id) ?? undefined);
          tracker.update(record);
        } else if (reason !== null) {
          put("agents", id, undefined);
          if (sendMeta) put("meta", id, undefined);
          put("unreadable", id, { reason });
          forget(id);
        }
      }
      if (sendMeta) {
        for (const id of changes.meta) {
          if (sent.agents.has(id)) put("meta", id, look.meta(id) ?? undefined);
        }
        for (const id of changes.closedMeta) {
          if (closedSent.has(id)) continue;
          const record = look.record(id);
          if (record?.closed) {
            print({ type: "closed", record, meta: look.meta(id) ?? {} });
          }
        }
      }
      for (const id of changes.gone) {
        put("agents", id, undefined);
        put("unreadable", id, undefined);
        if (sendMeta) put("meta", id, undefined);
        forget(id);
        print({ type: "gone", id });
      }
      for (const w of changes.workspaces) put("workspaces", w.id, w);
      for (const id of changes.workspacesGone) put("workspaces", id, undefined);
      if (metricsSampler && !metricsInFlight && Date.now() >= nextMetricsAt) {
        metricsInFlight = true;
        void metricsSampler
          .sample()
          .then(
            (sample) => {
              if (!ended) print({ type: "metrics", sample });
            },
            () => {},
          )
          .finally(() => {
            metricsInFlight = false;
            nextMetricsAt = Date.now() + metricsMs;
          });
      }
      if (
        rLook &&
        routinesReady &&
        !routinesInFlight &&
        Date.now() - lastRoutinesLook >= rLookMs
      ) {
        const lookR = rLook;
        routinesInFlight = true;
        lastRoutinesLook = Date.now();
        void lookR.next().then(
          (rChanges) => {
            routinesInFlight = false;
            if (ended || rLook !== lookR) return;
            lastRoutinesError = null;
            for (const [key, row] of rChanges.changed) {
              put("routines", key, row);
            }
            for (const key of rChanges.gone) put("routines", key, undefined);
            lastRoutinesLook = Date.now();
          },
          (err) => {
            routinesInFlight = false;
            if (ended || rLook !== lookR) return;
            logRoutinesError(err);
            lastRoutinesLook = Date.now();
          },
        );
      }
    }
  } finally {
    ended = true;
    tracker.stop();
  }
}

function print(line: FeedLine): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
