// The dashboard's copy of one machine's tables from its feed
// (src/runner/feed.ts). It turns the feed's lines into the machine client's
// events (machine.ts). The copy outlives a connection: its digests let the
// next connection send only the groups that changed meanwhile.

import {
  FEED,
  type FeedFacts,
  type FeedLine,
  type OpenRow,
  TABLES,
  type Table,
} from "../runner/feed.ts";
import type { Workspace } from "../runner/record.ts";
import { isObject } from "../runner/record.ts";
import { parseMetricSample } from "../runner/sys-metrics.ts";
import type { AgentMeta } from "../view/meta.ts";
import type { RoutineFeedRow } from "../view/routines.ts";
import { groupDigests, groupOf, rowTag } from "../view/table.ts";
import type { MachineEvent } from "./machine.ts";

export function feedCopy() {
  const tables: Record<Table, Map<string, unknown>> = {
    agents: new Map(),
    workspaces: new Map(),
    unreadable: new Map(),
    facts: new Map(),
    routines: new Map(),
    meta: new Map(),
  };
  /** The groups of this connection that wait for their table's ready line. */
  let staged = new Map<Table, Map<string, Record<string, unknown>>>();
  /** The hello of this connection. */
  let hello: { proto: number; session: string } | null = null;

  /** The events of the row's change, for a row that is now `value`, or gone for undefined. */
  function events(table: Table, key: string, value: unknown): FeedEvent[] {
    switch (table) {
      case "agents":
        // An agents row leaves only with a closed, unreadable, or gone line.
        return value === undefined
          ? []
          : [{ type: "agent", agent: value as OpenRow }];
      case "workspaces":
        return value === undefined
          ? [{ type: "workspace-gone", id: key }]
          : [{ type: "workspace", workspace: value as Workspace }];
      case "unreadable":
        // It leaves with the agents row that replaces it.
        return value === undefined
          ? []
          : [
              {
                type: "unreadable",
                id: key,
                reason: (value as { reason: string }).reason,
              },
            ];
      case "facts":
        return [
          {
            type: "facts",
            id: key,
            facts: (value as FeedFacts | undefined) ?? null,
          },
        ];
      case "routines":
        return [
          {
            type: "routine",
            key,
            row: (value as RoutineFeedRow | undefined) ?? null,
          },
        ];
      case "meta":
        return [
          {
            type: "meta",
            id: key,
            meta: (value as AgentMeta | undefined) ?? null,
          },
        ];
    }
  }

  return {
    /** The first line of a new connection: the digests of each table. */
    have(): string {
      staged = new Map();
      hello = null;
      const groups = Object.fromEntries(
        TABLES.map((table) => [
          table,
          groupDigests(
            [...tables[table]].map(([key, row]) => [key, rowTag(row)] as const),
          ),
        ]),
      );
      return JSON.stringify({ feed: FEED, groups });
    },

    /**
     * Takes the line into the copy and returns its events. Throws for a
     * line that does not fit the copy, which ends the connection.
     */
    take(line: FeedLine): FeedEvent[] {
      if (line.type === "hello") {
        hello = { proto: line.proto, session: line.session };
        return [];
      }
      if (!hello) throw new Error(`a ${line.type} line before the hello`);
      switch (line.type) {
        case "group": {
          const groups = staged.get(line.table) ?? new Map();
          groups.set(line.group, line.rows);
          staged.set(line.table, groups);
          return [];
        }
        case "ready": {
          /** The facts rows that the groups replaced without a row in their place. */
          const goneFacts: string[] = [];
          for (const table of line.tables) {
            for (const [group, rows] of staged.get(table) ?? []) {
              for (const key of tables[table].keys()) {
                if (groupOf(key) !== group) continue;
                tables[table].delete(key);
                if (table === "facts" && !Object.hasOwn(rows, key)) {
                  goneFacts.push(key);
                }
              }
              for (const [key, row] of Object.entries(rows)) {
                tables[table].set(key, row);
              }
            }
            staged.delete(table);
          }
          const out: FeedEvent[] = [];
          if (line.tables.includes("agents")) {
            out.push({
              type: "snapshot",
              proto: hello.proto,
              session: hello.session,
              agents: [...tables.agents.values()] as OpenRow[],
              workspaces: [...tables.workspaces.values()] as Workspace[],
              unreadable: [...tables.unreadable].map(([id, row]) => ({
                id,
                reason: (row as { reason: string }).reason,
              })),
              ...(line.tables.includes("meta")
                ? {
                    meta: Object.fromEntries(tables.meta) as Record<
                      string,
                      AgentMeta
                    >,
                  }
                : {}),
            });
          }
          if (line.tables.includes("facts")) {
            for (const id of goneFacts)
              out.push({ type: "facts", id, facts: null });
            for (const [id, facts] of tables.facts) {
              out.push({ type: "facts", id, facts: facts as FeedFacts });
            }
          }
          if (line.tables.includes("routines")) {
            out.push({
              type: "routines-ready",
              rows: [...tables.routines.entries()] as [
                string,
                RoutineFeedRow,
              ][],
            });
          }
          return out;
        }
        case "row":
          tables[line.table].set(line.key, line.value);
          return events(line.table, line.key, line.value);
        case "set": {
          const old = tables[line.table].get(line.key);
          if (!isObject(old)) {
            throw new Error(
              `the feed changed the row ${line.key} of ${line.table}, which this copy lacks`,
            );
          }
          const value: Record<string, unknown> = { ...old, ...line.fields };
          for (const field of line.unset) delete value[field];
          tables[line.table].set(line.key, value);
          return events(line.table, line.key, value);
        }
        case "remove":
          tables[line.table].delete(line.key);
          return events(line.table, line.key, undefined);
        case "closed":
          tables.agents.delete(line.record.id);
          tables.meta.delete(line.record.id);
          return [
            {
              type: "agent",
              agent: line.record,
              ...(line.meta !== undefined ? { meta: line.meta } : {}),
            },
          ];
        case "gone":
          return [{ type: "agent-gone", id: line.id }];
        case "routines-error":
          return [{ type: "routines-error", error: line.error }];
        case "metrics":
          return [{ type: "metrics", sample: line.sample }];
      }
    },
  };
}

/** What a line of the feed means to records.ts. The snapshot lacks the problem, which machine.ts adds. */
export type FeedEvent =
  | Omit<Extract<MachineEvent, { type: "snapshot" }>, "problem">
  | Exclude<MachineEvent, { type: "snapshot" | "offline" }>;

/**
 * A feed line, or null for a line of a kind or table that this dashboard
 * does not know, as from a newer ama. A ready line keeps the tables that it
 * knows.
 */
export function parseFeedLine(text: string): FeedLine | null {
  const line: unknown = JSON.parse(text);
  if (!isObject(line) || typeof line.type !== "string") return null;
  if (!FEED_TYPES.includes(line.type)) return null;
  if (line.type === "routines-error") {
    return typeof line.error === "string"
      ? { type: "routines-error", error: line.error }
      : null;
  }
  if (line.type === "metrics") {
    const sample = parseMetricSample(line.sample);
    return sample ? { type: "metrics", sample } : null;
  }
  if ("table" in line && !TABLES.includes(line.table as Table)) return null;
  if (line.type === "ready") {
    if (!Array.isArray(line.tables)) return null;
    const known = line.tables.filter((t) => TABLES.includes(t as Table));
    return known.length ? { type: "ready", tables: known } : null;
  }
  return line as FeedLine;
}

const FEED_TYPES = [
  "hello",
  "group",
  "ready",
  "row",
  "set",
  "remove",
  "closed",
  "gone",
  "routines-error",
  "metrics",
];
