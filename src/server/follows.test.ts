import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { Follower } from "../conversation/read.ts";
import { type FollowAgent, type FollowFn, shareFollows } from "./follows.ts";

type FollowEnd = Awaited<Follower["ended"]>;
type Batch = [entries: Entry[], end: number, check?: string];

interface FakeUnderlying {
  from: number;
  check?: string;
  stopped: boolean;
  send: (entries: Entry[], end: number, check?: string) => void;
  end: (result: FollowEnd) => void;
}

const reply = (at: number, text: string): Entry => ({
  kind: "reply",
  text,
  final: true,
  time: null,
  at,
  n: 0,
});

const agent = (
  value = "s1",
  extra: Partial<FollowAgent> & Record<string, unknown> = {},
): FollowAgent => ({
  conversation: { agent: "claude", kind: "id", value },
  ...extra,
});

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`missing item at ${index}`);
  return item;
}

function fakeFollow() {
  const started: FakeUnderlying[] = [];
  const follow: FollowFn = (_agent, _ssh, from, onEntries, _chain, check) => {
    const ended = Promise.withResolvers<FollowEnd>();
    const underlying: FakeUnderlying = {
      from,
      check,
      stopped: false,
      send: onEntries,
      end: ended.resolve,
    };
    started.push(underlying);
    return {
      ended: ended.promise,
      stop() {
        underlying.stopped = true;
        ended.resolve({ reason: "stopped", fresh: false });
      },
    };
  };
  return { follow, started };
}

function collect() {
  const got: Batch[] = [];
  const on = (entries: Entry[], end: number, check?: string) => {
    got.push(check === undefined ? [entries, end] : [entries, end, check]);
  };
  return { got, on };
}

const noop = () => {};

test("same key and from shares one follower and delivers every batch once in order", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const a1 = collect();
  const a2 = collect();

  // Both join before anything arrives; unrelated fields (status, seq) share one key.
  const f1 = shared(agent("s1", { status: "idle", seq: 1 }), null, 100, a1.on);
  const f2 = shared(
    agent("s1", { status: "working", seq: 2 }),
    null,
    100,
    a2.on,
  );
  expect(started).toHaveLength(1);

  const u = at(started, 0);
  u.send([], 100, "c0");
  u.send([reply(100, "first")], 150, "c1");
  u.send([reply(150, "second")], 220, "c2");

  const expected: Batch[] = [
    [[], 100, "c0"],
    [[reply(100, "first")], 150, "c1"],
    [[reply(150, "second")], 220, "c2"],
  ];
  expect(a1.got).toEqual(expected);
  expect(a2.got).toEqual(expected);

  f1.stop();
  f2.stop();
});

test("late join replays held batches synchronously then live ones; incompatible offsets start their own follower", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const f1 = shared(agent(), null, 100, noop);
  const u1 = at(started, 0);
  u1.send([], 100, "c0");
  u1.send([reply(100, "b1")], 150, "c1");
  u1.send([], 180, "c1b");
  u1.send([reply(180, "b2")], 250, "c2");

  const late150 = collect();
  const f150 = shared(agent(), null, 150, late150.on, undefined, "c1");
  const late100 = collect();
  const f100 = shared(agent(), null, 100, late100.on, undefined, "c0");
  // Caller without a check joining at the live tip learns c2 via an empty cursor update.
  const tipNoCheck = collect();
  const fTipA = shared(agent(), null, 250, tipNoCheck.on);
  const tipChecked = collect();
  const fTipB = shared(agent(), null, 250, tipChecked.on, undefined, "c2");
  expect(started).toHaveLength(1);

  expect(late150.got).toEqual([
    [[], 180, "c1b"],
    [[reply(180, "b2")], 250, "c2"],
  ]);
  expect(tipNoCheck.got).toEqual([[[], 250, "c2"]]);
  expect(tipChecked.got).toEqual([]);

  u1.send([reply(250, "live")], 300, "c3");
  expect(late150.got.at(-1)).toEqual([[reply(250, "live")], 300, "c3"]);
  expect(late100.got).toEqual([
    [[reply(100, "b1")], 150, "c1"],
    [[], 180, "c1b"],
    [[reply(180, "b2")], 250, "c2"],
    [[reply(250, "live")], 300, "c3"],
  ]);
  expect(tipNoCheck.got).toEqual([
    [[], 250, "c2"],
    [[reply(250, "live")], 300, "c3"],
  ]);
  expect(tipChecked.got).toEqual([[[reply(250, "live")], 300, "c3"]]);

  // Inside a batch, before held batches, or after end -> own follower, also shareable.
  const fInside = shared(agent(), null, 125, noop);
  const before = collect();
  const fBefore = shared(agent(), null, 50, before.on);
  const fAfter = shared(agent(), null, 400, noop);
  expect(started.map((u) => u.from)).toEqual([100, 125, 50, 400]);

  const peer = collect();
  const fPeer = shared(agent(), null, 50, peer.on);
  expect(started).toHaveLength(4);
  at(started, 2).send([reply(50, "from-50")], 90, "c50");
  expect(peer.got).toEqual(before.got);

  for (const f of [
    f1,
    f150,
    f100,
    fTipA,
    fTipB,
    fInside,
    fBefore,
    fAfter,
    fPeer,
  ])
    f.stop();
});

test("checks must match when caller sends one; missing caller check shares", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);

  // Unknown cursor check -> caller with a check starts its own follower.
  const f0 = shared(agent("s0"), null, 50, noop);
  const f0Checked = shared(agent("s0"), null, 50, noop, undefined, "c0");
  expect(started).toHaveLength(2);

  // Known start check "aaa": mismatch starts own, match shares.
  const f1 = shared(agent(), null, 100, noop, undefined, "aaa");
  const fDiff = shared(agent(), null, 100, noop, undefined, "bbb");
  const fSame = shared(agent(), null, 100, noop, undefined, "aaa");
  expect(started).toHaveLength(4);
  expect(started.slice(2).map((u) => u.check)).toEqual(["aaa", "bbb"]);

  // Held batch end with check "ccc": mismatch -> own; match or absent -> shares.
  at(started, 2).send([reply(100, "one")], 200, "ccc");
  const fEndDiff = shared(agent(), null, 200, noop, undefined, "ddd");
  const fEndSame = shared(agent(), null, 200, noop, undefined, "ccc");
  const fEndNone = shared(agent(), null, 200, noop);
  expect(started).toHaveLength(5);

  for (const f of [
    f0,
    f0Checked,
    f1,
    fDiff,
    fSame,
    fEndDiff,
    fEndSame,
    fEndNone,
  ])
    f.stop();
});

test("different keys start separate followers while equivalent keys share", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const handles = [
    shared(agent(), null, 0, noop),
    // Reordered conversation fields -> shares with base.
    shared(
      {
        conversation: { value: "s1", kind: "id", agent: "claude" },
      },
      null,
      0,
      noop,
    ),
    shared(agent("s2"), null, 0, noop),
    shared(
      agent("s1", {
        conversation: {
          agent: "claude",
          kind: "id",
          value: "s1",
          configDir: "/profile",
        },
      }),
      null,
      0,
      noop,
    ),
    shared(agent("s1", { subagent: "a1" }), null, 0, noop),
    shared(agent("s1", { own: { start: 10 } }), null, 0, noop),
    // A record's other fields, such as its model, read nothing -> shares with base.
    shared(agent("s1", { runner: { model: "gpt-6.2-sol" } }), null, 0, noop),
    shared(agent(), null, 0, noop, ["root"]),
    shared(agent(), null, 0, noop, ["root", "r2"]),
    shared(agent(), ["ssh", "agent-1"], 0, noop),
    shared(agent(), ["ssh", "agent-2"], 0, noop),
    // Equal ssh array -> shares with agent-1.
    shared(agent(), ["ssh", "agent-1"], 0, noop),
  ];
  expect(started).toHaveLength(9);
  for (const h of handles) h.stop();
});

test("count and byte bounds drop oldest batches; dropped cursors start their own follower", () => {
  // Count bound: maxBatches = 2.
  const byCount = fakeFollow();
  const sharedCount = shareFollows(byCount.follow, { maxBatches: 2 });
  const f1 = sharedCount(agent(), null, 0, noop);
  const u1 = at(byCount.started, 0);
  u1.send([reply(0, "b1")], 100, "c1");
  u1.send([reply(100, "b2")], 200, "c2");
  u1.send([reply(200, "b3")], 300, "c3"); // drops b1; base becomes (100, "c1")

  const fDropped = sharedCount(agent(), null, 0, noop);
  expect(byCount.started).toHaveLength(2);

  const at100 = collect();
  const fAt100 = sharedCount(agent(), null, 100, at100.on, undefined, "c1");
  expect(byCount.started).toHaveLength(2);
  expect(at100.got).toEqual([
    [[reply(100, "b2")], 200, "c2"],
    [[reply(200, "b3")], 300, "c3"],
  ]);
  for (const f of [f1, fDropped, fAt100]) f.stop();

  // Byte bound: maxBytes = 200.
  const byBytes = fakeFollow();
  const sharedBytes = shareFollows(byBytes.follow, { maxBytes: 200 });
  const fb1 = sharedBytes(agent(), null, 0, noop);
  const ub1 = at(byBytes.started, 0);
  ub1.send([reply(0, "x".repeat(80))], 100, "c1");
  ub1.send([reply(100, "x".repeat(80))], 200, "c2"); // drops b1
  const fbDropped = sharedBytes(agent(), null, 0, noop);
  expect(byBytes.started).toHaveLength(2);

  // An oversized batch drops all held batches while keeping live tip 300 shareable.
  ub1.send([reply(200, "y".repeat(300))], 300, "c3");
  const fbOld = sharedBytes(agent(), null, 200, noop);
  expect(byBytes.started).toHaveLength(3);

  const atTip = collect();
  const fbTip = sharedBytes(agent(), null, 300, atTip.on, undefined, "c3");
  expect(byBytes.started).toHaveLength(3);
  ub1.send([reply(300, "after")], 350, "c4");
  expect(atTip.got).toEqual([[[reply(300, "after")], 350, "c4"]]);
  for (const f of [fb1, fbDropped, fbOld, fbTip]) f.stop();
});

test("stop detaches one subscriber and stops the underlying follower when the last leaves", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const c1 = collect();
  const c2 = collect();

  const f1 = shared(agent(), null, 0, c1.on);
  const f2 = shared(agent(), null, 0, c2.on);
  const u = at(started, 0);

  u.send([reply(0, "one")], 50);
  f1.stop();
  f1.stop();
  expect(await f1.ended).toEqual({ reason: "stopped", fresh: false });
  expect(u.stopped).toBe(false);

  u.send([reply(50, "two")], 100);
  expect(c1.got).toEqual([[[reply(0, "one")], 50]]);
  expect(c2.got).toEqual([
    [[reply(0, "one")], 50],
    [[reply(50, "two")], 100],
  ]);

  f2.stop();
  expect(await f2.ended).toEqual({ reason: "stopped", fresh: false });
  expect(u.stopped).toBe(true);

  const f3 = shared(agent(), null, 100, noop);
  expect(started).toHaveLength(2);
  f3.stop();
});

test("underlying end settles all subscribers with the same result and forgets the follower", async () => {
  const results: FollowEnd[] = [
    { reason: "byte 100 does not start a line", fresh: true },
    {
      reason: "Codex rollout changed",
      fresh: false,
      restart: true,
      chain: ["root", "rollout-2"],
    },
    { reason: "ssh: connection closed", fresh: false },
  ];

  for (const result of results) {
    const { follow, started } = fakeFollow();
    const shared = shareFollows(follow);
    const f1 = shared(agent(), null, 100, noop);
    const f2 = shared(agent(), null, 100, noop);
    at(started, 0).end(result);
    expect(await Promise.all([f1.ended, f2.ended])).toEqual([result, result]);

    const f3 = shared(agent(), null, 100, noop);
    expect(started).toHaveLength(2);
    f3.stop();
  }

  // Synchronous throw from underlying follow propagates without registering a follower.
  const { follow, started } = fakeFollow();
  const guarded = shareFollows((a, ssh, from, onEntries, chain, check) => {
    if (from < 0) throw new Error(`not a byte offset: ${from}`);
    return follow(a, ssh, from, onEntries, chain, check);
  });
  expect(() => guarded(agent(), null, -1, noop)).toThrow(
    "not a byte offset: -1",
  );
  const ok = guarded(agent(), null, 0, noop);
  expect(started).toHaveLength(1);
  ok.stop();
});

test("until its first batch, a follower that a resume started takes only callers with the same check", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  // A resume with a check that the machine has not confirmed yet.
  const resumed = shared(agent(), null, 100, noop, undefined, "old");
  const fresh = collect();
  const page = shared(agent(), null, 100, fresh.on);
  expect(started).toHaveLength(2);
  const again = shared(agent(), null, 100, noop, undefined, "old");
  expect(started).toHaveLength(2);
  // The first batch confirms it: a caller without a check joins and learns it.
  at(started, 0).send([], 100, "old");
  const late = collect();
  const joined = shared(agent(), null, 100, late.on);
  expect(started).toHaveLength(2);
  expect(late.got).toEqual([[[], 100, "old"]]);
  expect(fresh.got).toEqual([]);
  for (const f of [resumed, page, again, joined]) f.stop();
});
