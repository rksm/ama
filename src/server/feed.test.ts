import { expect, test } from "bun:test";
import { type FeedLine, rowChange } from "../runner/feed.ts";
import { groupDigests, groupOf, rowTag } from "../view/table.ts";
import { feedCopy, parseFeedLine } from "./feed.ts";

const agent = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  activity: "idle",
  conversation: { value: `c-${id}` },
  ...fields,
});
const hello: FeedLine = { type: "hello", proto: 1, feed: 1, session: "s" };

test("the copy turns the feed's groups and changes into the watch's events, and its digests ask only for what changed", () => {
  const copy = feedCopy();
  // The test's rows hold only the fields that it looks at.
  const take = (line: FeedLine): unknown[] => copy.take(line);
  expect(JSON.parse(copy.have())).toEqual({
    feed: 1,
    groups: {
      agents: {},
      workspaces: {},
      unreadable: {},
      facts: {},
      routines: {},
      meta: {},
    },
  });
  expect(() => take({ type: "gone", id: "a1" })).toThrow();
  take(hello);
  const a1 = agent("a1");
  const a2 = agent("a2");
  const w1 = { id: "w1", name: "w", folder: "/f", order: 0 };
  for (const [table, key, row] of [
    ["agents", "a1", a1],
    ["agents", "a2", a2],
    ["workspaces", "w1", w1],
  ] as const) {
    take({
      type: "group",
      table,
      group: groupOf(key),
      rows: { [key]: row },
    });
  }
  const [snapshot] = take({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable"],
  });
  expect(snapshot).toEqual({
    type: "snapshot",
    proto: 1,
    session: "s",
    agents: [a1, a2],
    workspaces: [w1],
    unreadable: [],
    meta: {},
  });
  const facts = {
    lastActivity: "2026-12-16T10:00:00.000Z",
    model: { model: null, effort: null },
    tasks: null,
    conversation: "c-a1",
  };
  take({
    type: "group",
    table: "facts",
    group: groupOf("a1"),
    rows: { a1: facts },
  });
  expect(take({ type: "ready", tables: ["facts"] })).toEqual([
    { type: "facts", id: "a1", facts },
  ]);

  // A change of fields, as the machine computes it, gives the whole row.
  const working = { ...a1, activity: "working", conversation: undefined };
  const change = rowChange("agents", "a1", a1, working);
  expect(change).toEqual({
    type: "set",
    table: "agents",
    key: "a1",
    fields: { activity: "working" },
    unset: ["conversation"],
  });
  expect(take(change as FeedLine)).toEqual([
    { type: "agent", agent: { id: "a1", activity: "working" } },
  ]);
  expect(() =>
    take({
      type: "set",
      table: "agents",
      key: "a9",
      fields: {},
      unset: [],
    }),
  ).toThrow();
  expect(take({ type: "remove", table: "workspaces", key: "w1" })).toEqual([
    { type: "workspace-gone", id: "w1" },
  ]);
  const closed = { ...a2, closed: { by: "request" }, handled: [] };
  expect(take({ type: "closed", record: closed as never, meta: {} })).toEqual([
    { type: "agent", agent: closed, meta: {} },
  ]);

  // The next connection's digests are the machine's of the same rows.
  const have = JSON.parse(copy.have());
  const digests = (rows: [string, unknown][]) =>
    groupDigests(rows.map(([key, row]) => [key, rowTag(row)]));
  expect(have.groups.agents).toEqual(
    digests([["a1", { id: "a1", activity: "working" }]]),
  );
  expect(have.groups.workspaces).toEqual({});
  expect(have.groups.facts).toEqual(digests([["a1", facts]]));

  // A group that comes again replaces the copy's rows of that group.
  take(hello);
  take({ type: "group", table: "agents", group: groupOf("a1"), rows: {} });
  const [again] = take({ type: "ready", tables: ["agents"] });
  expect(again).toMatchObject({ type: "snapshot", agents: [] });
});

test("a field that goes from absent to null is a change, so the copy's digests stay the machine's", () => {
  expect(rowChange("agents", "a1", { rev: 1 }, { rev: 2, x: null })).toEqual({
    type: "set",
    table: "agents",
    key: "a1",
    fields: { rev: 2, x: null },
    unset: [],
  });
  expect(rowChange("agents", "a1", { x: null }, { x: null })).toBeNull();
});

test("a ready line keeps the tables that this dashboard knows, and a reconnect drops the facts that went", () => {
  const ready = (tables: unknown) =>
    parseFeedLine(JSON.stringify({ type: "ready", tables }));
  expect(ready(["agents", "future"])).toEqual({
    type: "ready",
    tables: ["agents"],
  });
  expect(ready(["future"])).toBeNull();
  expect(ready("agents")).toBeNull();
  expect(
    parseFeedLine(JSON.stringify({ type: "row", table: "future" })),
  ).toBeNull();

  const copy = feedCopy();
  const take = (line: FeedLine): unknown[] => copy.take(line);
  const facts = {
    lastActivity: null,
    model: { model: null, effort: null },
    tasks: null,
    conversation: null,
  };
  take(hello);
  take({ type: "ready", tables: ["agents", "workspaces", "unreadable"] });
  take({
    type: "group",
    table: "facts",
    group: groupOf("a1"),
    rows: { a1: facts },
  });
  take({ type: "ready", tables: ["facts"] });
  // The agent closed while the dashboard was away: its facts' group comes empty.
  copy.have();
  take(hello);
  take({ type: "ready", tables: ["agents", "workspaces", "unreadable"] });
  take({ type: "group", table: "facts", group: groupOf("a1"), rows: {} });
  expect(take({ type: "ready", tables: ["facts"] })).toEqual([
    { type: "facts", id: "a1", facts: null },
  ]);
});

test("the routines table syncs via groups and emits routines-ready and routine updates", () => {
  const copy = feedCopy();
  const take = (line: FeedLine): unknown[] => copy.take(line);
  take({ type: "hello", proto: 1, feed: 1, session: "s" });
  const [snap] = take({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable"],
  });
  expect(snap).toMatchObject({ type: "snapshot", proto: 1, session: "s" });

  const row1 = { name: "mail", nextCheck: 1000 };
  const removed1 = {
    removed: { name: "old", machine: "s", at: 500, commit: null },
  };
  take({
    type: "group",
    table: "routines",
    group: groupOf("mail"),
    rows: { mail: row1 },
  });
  take({
    type: "group",
    table: "routines",
    group: groupOf(".removed/old.500"),
    rows: { ".removed/old.500": removed1 },
  });
  expect(take({ type: "ready", tables: ["routines"] })).toEqual([
    {
      type: "routines-ready",
      rows: [
        ["mail", row1],
        [".removed/old.500", removed1],
      ],
    },
  ]);

  const setLine = rowChange("routines", "mail", row1, {
    ...row1,
    nextCheck: 2000,
  });
  expect(setLine).toEqual({
    type: "set",
    table: "routines",
    key: "mail",
    fields: { nextCheck: 2000 },
    unset: [],
  });
  expect(take(setLine as FeedLine)).toEqual([
    { type: "routine", key: "mail", row: { name: "mail", nextCheck: 2000 } },
  ]);
  expect(take({ type: "remove", table: "routines", key: "mail" })).toEqual([
    { type: "routine", key: "mail", row: null },
  ]);

  // Digests reflect the remaining removed row only.
  const have = JSON.parse(copy.have());
  expect(have.groups.routines).toEqual(
    groupDigests([[".removed/old.500", rowTag(removed1)]]),
  );
});

test("feed parses and forwards metrics lines and rejects malformed ones", () => {
  const copy = feedCopy();
  copy.take(hello);
  const sample = {
    at: 1_700_000_000_000,
    cpuPct: 42.5,
    cpus: 16,
    load1: 3.1,
    memUsedBytes: 16_000_000_000,
    memTotalBytes: 64_000_000_000,
    swapUsedBytes: 0,
    swapTotalBytes: 8_000_000_000,
    netRxBytesPerSec: 1200,
    netTxBytesPerSec: 800,
    diskReadBytesPerSec: 4096,
    diskWriteBytesPerSec: 2048,
    diskFreeBytes: 100_000_000_000,
    diskTotalBytes: 500_000_000_000,
  };
  const parsed = parseFeedLine(JSON.stringify({ type: "metrics", sample }));
  expect(parsed).toEqual({ type: "metrics", sample });
  if (!parsed) throw new Error("expected parsed line");
  expect(copy.take(parsed)).toEqual([{ type: "metrics", sample }]);
  expect(
    parseFeedLine(JSON.stringify({ type: "metrics", sample: { at: "bad" } })),
  ).toBeNull();
});

test("feed parses and forwards routines-error lines and rejects malformed ones", () => {
  const copy = feedCopy();
  copy.take(hello);
  const parsed = parseFeedLine(
    JSON.stringify({ type: "routines-error", error: "EACCES" }),
  );
  expect(parsed).toEqual({ type: "routines-error", error: "EACCES" });
  if (!parsed) throw new Error("expected parsed line");
  expect(copy.take(parsed)).toEqual([
    { type: "routines-error", error: "EACCES" },
  ]);
  expect(
    parseFeedLine(JSON.stringify({ type: "routines-error", error: 123 })),
  ).toBeNull();
});

test("meta table syncs via groups, emits live meta updates, and carries meta on closed", () => {
  const copy = feedCopy();
  const take = (line: FeedLine): unknown[] => copy.take(line);
  take(hello);
  const a1 = agent("a1");
  const m1 = { labels: ["urgent"] };
  take({
    type: "group",
    table: "agents",
    group: groupOf("a1"),
    rows: { a1 },
  });
  take({
    type: "group",
    table: "meta",
    group: groupOf("a1"),
    rows: { a1: m1 },
  });
  const [snap] = take({
    type: "ready",
    tables: ["agents", "workspaces", "unreadable", "meta"],
  });
  expect(snap).toMatchObject({
    type: "snapshot",
    agents: [a1],
    meta: { a1: m1 },
  });

  const updated = rowChange("meta", "a1", m1, {
    labels: ["urgent"],
    manualStatus: "done",
  });
  expect(take(updated as FeedLine)).toEqual([
    {
      type: "meta",
      id: "a1",
      meta: { labels: ["urgent"], manualStatus: "done" },
    },
  ]);

  const closed = { ...a1, closed: { by: "request" }, handled: [] };
  expect(
    take({
      type: "closed",
      record: closed as never,
      meta: { labels: ["urgent"] },
    }),
  ).toEqual([{ type: "agent", agent: closed, meta: { labels: ["urgent"] } }]);
});
