import { expect, test } from "bun:test";
import { type FeedLine, rowChange } from "../runner/feed.ts";
import { groupDigests, groupOf, rowTag } from "../view/table.ts";
import { feedCopy } from "./feed.ts";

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
    groups: { agents: {}, workspaces: {}, unreadable: {}, facts: {} },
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
  expect(take({ type: "closed", record: closed as never })).toEqual([
    { type: "agent", agent: closed },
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
