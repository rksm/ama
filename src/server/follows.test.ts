import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { Ssh } from "../conversation/read.ts";
import {
  type FollowAgent,
  type FollowEnd,
  type FollowFn,
  shareFollows,
} from "./follows.ts";

interface FakeUnderlying {
  agent: FollowAgent;
  ssh: Ssh;
  from: number;
  chain?: readonly string[];
  check?: string;
  stopped: boolean;
  send: (entries: Entry[], end: number, check?: string) => void;
  end: (result: FollowEnd) => void;
}

interface Received {
  entries: Entry[];
  end: number;
  check?: string;
}

function reply(at: number, text: string): Entry {
  return { kind: "reply", text, final: true, time: null, at, n: 0 };
}

function makeAgent(
  value = "s1",
  extra: Partial<FollowAgent> & Record<string, unknown> = {},
): FollowAgent {
  return {
    conversation: { agent: "claude", kind: "id", value },
    runner: { model: "claude-opus-5-5" },
    ...extra,
  };
}

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`missing item at ${index}`);
  return item;
}

function fakeFollow() {
  const started: FakeUnderlying[] = [];
  const follow: FollowFn = (agent, ssh, from, onEntries, chain, check) => {
    const ended = Promise.withResolvers<FollowEnd>();
    const underlying: FakeUnderlying = {
      agent,
      ssh,
      from,
      chain,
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

function collector() {
  const batches: Received[] = [];
  const onEntries = (entries: Entry[], end: number, check?: string) => {
    batches.push(
      check === undefined ? { entries, end } : { entries, end, check },
    );
  };
  return { batches, onEntries };
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test("two calls with the same key and from share one underlying follower and get every batch once in order", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const a1 = collector();
  const a2 = collector();

  // Both join before the follower sends anything.
  const f1 = shared(
    makeAgent("s1", { status: "idle", seq: 1 }),
    null,
    100,
    a1.onEntries,
  );
  const f2 = shared(
    makeAgent("s1", { status: "working", seq: 2 }),
    null,
    100,
    a2.onEntries,
  );
  expect(started).toHaveLength(1);

  const u = at(started, 0);
  u.send([], 100, "c0");
  u.send([reply(100, "first")], 150, "c1");
  u.send([reply(150, "second")], 220, "c2");

  const expected: Received[] = [
    { entries: [], end: 100, check: "c0" },
    { entries: [reply(100, "first")], end: 150, check: "c1" },
    { entries: [reply(150, "second")], end: 220, check: "c2" },
  ];
  expect(a1.batches).toEqual(expected);
  expect(a2.batches).toEqual(expected);

  f1.stop();
  f2.stop();
  expect(u.stopped).toBe(true);
});

test("a late call at a held batch end replays later batches then live ones; incompatible offsets get their own follower", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const a1 = collector();

  const f1 = shared(makeAgent("s1"), null, 100, a1.onEntries);
  const u1 = at(started, 0);
  u1.send([], 100, "c0");
  u1.send([reply(100, "b1")], 150, "c1");
  u1.send([], 180, "c1b"); // empty cursor-advancing batch
  u1.send([reply(180, "b2")], 250, "c2");

  // Join at held batch end 150 -> replays empty batch 180 and b2 250, then live.
  const late150 = collector();
  const f150 = shared(
    makeAgent("s1"),
    null,
    150,
    late150.onEntries,
    undefined,
    "c1",
  );

  // Join at follower start 100 -> replays b1, empty batch 180, b2, then live.
  const late100 = collector();
  const f100 = shared(
    makeAgent("s1"),
    null,
    100,
    late100.onEntries,
    undefined,
    "c0",
  );

  // Join at live tip 250 without a check -> gets an empty cursor update for c2, then live.
  const late250NoCheck = collector();
  const f250a = shared(makeAgent("s1"), null, 250, late250NoCheck.onEntries);

  // Join at live tip 250 with matching check -> no redundant empty batch, gets live only.
  const late250Checked = collector();
  const f250b = shared(
    makeAgent("s1"),
    null,
    250,
    late250Checked.onEntries,
    undefined,
    "c2",
  );

  expect(started).toHaveLength(1);

  // Send a live batch BEFORE the replay microtask runs to verify ordering.
  u1.send([reply(250, "live")], 300, "c3");
  await flush();

  expect(late150.batches).toEqual([
    { entries: [], end: 180, check: "c1b" },
    { entries: [reply(180, "b2")], end: 250, check: "c2" },
    { entries: [reply(250, "live")], end: 300, check: "c3" },
  ]);
  expect(late100.batches).toEqual([
    { entries: [reply(100, "b1")], end: 150, check: "c1" },
    { entries: [], end: 180, check: "c1b" },
    { entries: [reply(180, "b2")], end: 250, check: "c2" },
    { entries: [reply(250, "live")], end: 300, check: "c3" },
  ]);
  expect(late250NoCheck.batches).toEqual([
    { entries: [], end: 250, check: "c2" },
    { entries: [reply(250, "live")], end: 300, check: "c3" },
  ]);
  expect(late250Checked.batches).toEqual([
    { entries: [reply(250, "live")], end: 300, check: "c3" },
  ]);

  // Inside a batch (125), before held batches (50), and after follower end (400) each start their own follower.
  const inside = collector();
  const fInside = shared(makeAgent("s1"), null, 125, inside.onEntries);
  const before = collector();
  const fBefore = shared(makeAgent("s1"), null, 50, before.onEntries);
  const after = collector();
  const fAfter = shared(makeAgent("s1"), null, 400, after.onEntries);
  expect(started.map((u) => u.from)).toEqual([100, 125, 50, 400]);

  // A later call matching one of those separate followers shares it too.
  const peer = collector();
  const fPeer = shared(makeAgent("s1"), null, 50, peer.onEntries);
  expect(started).toHaveLength(4);
  at(started, 2).send([reply(50, "from-50")], 90, "c50");
  expect(before.batches).toEqual([
    { entries: [reply(50, "from-50")], end: 90, check: "c50" },
  ]);
  expect(peer.batches).toEqual([
    { entries: [reply(50, "from-50")], end: 90, check: "c50" },
  ]);

  for (const f of [
    f1,
    f150,
    f100,
    f250a,
    f250b,
    fInside,
    fBefore,
    fAfter,
    fPeer,
  ]) {
    f.stop();
  }
  expect(started.every((u) => u.stopped)).toBe(true);
});

test("different checks for the same cursor start separate followers; matching or absent checks share", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);

  // Follower 1 starts with check "aaa" at 100.
  const c1 = collector();
  const f1 = shared(makeAgent("s1"), null, 100, c1.onEntries, undefined, "aaa");

  // Different check at 100 before anything arrived -> own follower.
  const c2 = collector();
  const f2 = shared(makeAgent("s1"), null, 100, c2.onEntries, undefined, "bbb");
  expect(started).toHaveLength(2);
  expect(started.map((u) => u.check)).toEqual(["aaa", "bbb"]);

  // Matching check at 100 -> joins follower 1.
  const c3 = collector();
  const f3 = shared(makeAgent("s1"), null, 100, c3.onEntries, undefined, "aaa");
  expect(started).toHaveLength(2);

  // Follower 1 sends a batch with check "ccc" at 200.
  at(started, 0).send([reply(100, "one")], 200, "ccc");

  // Different check at held batch end 200 -> own follower.
  const c4 = collector();
  const f4 = shared(makeAgent("s1"), null, 200, c4.onEntries, undefined, "ddd");
  expect(started).toHaveLength(3);

  // Matching check at 200 -> shares follower 1.
  const c5 = collector();
  const f5 = shared(makeAgent("s1"), null, 200, c5.onEntries, undefined, "ccc");
  expect(started).toHaveLength(3);

  // Absent check at 200 -> shares follower 1 (only one side knows a check).
  const c6 = collector();
  const f6 = shared(makeAgent("s1"), null, 200, c6.onEntries);
  expect(started).toHaveLength(3);

  // Follower 1 sends initial check mismatch after an unchecked start:
  const c7 = collector();
  const f7 = shared(makeAgent("s2"), null, 50, c7.onEntries);
  const c8 = collector();
  const f8 = shared(
    makeAgent("s2"),
    null,
    50,
    c8.onEntries,
    undefined,
    "stale",
  );
  expect(started).toHaveLength(4);
  at(started, 3).send([], 50, "actual");
  at(started, 3).send([reply(50, "ok")], 80, "next");
  expect(await f8.ended).toMatchObject({ fresh: true });
  expect(c8.batches).toEqual([]);
  expect(c7.batches).toEqual([
    { entries: [], end: 50, check: "actual" },
    { entries: [reply(50, "ok")], end: 80, check: "next" },
  ]);

  await flush();
  for (const f of [f1, f2, f3, f4, f5, f6, f7]) f.stop();
});

test("different keys (conversation, subagent, own, model, chain, ssh) start separate followers", () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const handles = [];

  // Base call.
  handles.push(shared(makeAgent("s1"), null, 0, () => {}));
  // Same key with reordered conversation keys -> shares.
  handles.push(
    shared(
      {
        conversation: { value: "s1", kind: "id", agent: "claude" },
        runner: { model: "claude-opus-5-5" },
      },
      null,
      0,
      () => {},
    ),
  );
  expect(started).toHaveLength(1);

  // Other conversation.
  handles.push(shared(makeAgent("s2"), null, 0, () => {}));
  // Different configDir on conversation.
  handles.push(
    shared(
      {
        conversation: {
          agent: "claude",
          kind: "id",
          value: "s1",
          configDir: "/profile",
        },
        runner: { model: "claude-opus-5-5" },
      },
      null,
      0,
      () => {},
    ),
  );
  // Different subagent.
  handles.push(shared(makeAgent("s1", { subagent: "a1" }), null, 0, () => {}));
  // Different own range.
  handles.push(
    shared(makeAgent("s1", { own: { start: 10 } }), null, 0, () => {}),
  );
  // Different runner.model.
  handles.push(
    shared(
      makeAgent("s1", { runner: { model: "gpt-6.2-sol" } }),
      null,
      0,
      () => {},
    ),
  );
  // Different Codex chain.
  handles.push(shared(makeAgent("s1"), null, 0, () => {}, ["root"]));
  handles.push(shared(makeAgent("s1"), null, 0, () => {}, ["root", "r2"]));
  // Different ssh prefix.
  handles.push(shared(makeAgent("s1"), ["ssh", "agent-1"], 0, () => {}));
  handles.push(shared(makeAgent("s1"), ["ssh", "agent-2"], 0, () => {}));
  // Same ssh prefix values in a new array -> shares with agent-1.
  handles.push(shared(makeAgent("s1"), ["ssh", "agent-1"], 0, () => {}));

  expect(started).toHaveLength(10);
  for (const h of handles) h.stop();
});

test("batch count and byte size bounds drop the oldest batches; dropped cursors get their own follower", async () => {
  // 1. Count bound: maxBatches = 2.
  const byCount = fakeFollow();
  const sharedCount = shareFollows(byCount.follow, { maxBatches: 2 });
  const f1 = sharedCount(makeAgent("s1"), null, 0, () => {});
  const u1 = at(byCount.started, 0);
  u1.send([reply(0, "b1")], 100, "c1");
  u1.send([reply(100, "b2")], 200, "c2");
  u1.send([reply(200, "b3")], 300, "c3"); // drops b1; base advances to (100, "c1")

  // from=0 was dropped -> own follower.
  const fDropped = sharedCount(makeAgent("s1"), null, 0, () => {});
  expect(byCount.started).toHaveLength(2);

  // from=100 is still the base before b2 & b3 -> shares and replays b2, b3.
  const at100 = collector();
  const fAt100 = sharedCount(
    makeAgent("s1"),
    null,
    100,
    at100.onEntries,
    undefined,
    "c1",
  );
  expect(byCount.started).toHaveLength(2);
  await flush();
  expect(at100.batches).toEqual([
    { entries: [reply(100, "b2")], end: 200, check: "c2" },
    { entries: [reply(200, "b3")], end: 300, check: "c3" },
  ]);

  f1.stop();
  fDropped.stop();
  fAt100.stop();

  // 2. Byte-size bound: maxBytes = 200.
  const byBytes = fakeFollow();
  const sharedBytes = shareFollows(byBytes.follow, {
    maxBytes: 200,
    maxBatches: 100,
  });
  const fb1 = sharedBytes(makeAgent("s1"), null, 0, () => {});
  const ub1 = at(byBytes.started, 0);
  const medium = "x".repeat(80); // ~140 bytes of JSON per batch
  ub1.send([reply(0, medium)], 100, "c1");
  ub1.send([reply(100, medium)], 200, "c2"); // drops b1 (~280 > 200)

  const fbDropped = sharedBytes(makeAgent("s1"), null, 0, () => {});
  expect(byBytes.started).toHaveLength(2);

  // A single batch larger than maxBytes drops everything, keeping only live tip 300.
  ub1.send([reply(200, "y".repeat(300))], 300, "c3");
  const fbOld = sharedBytes(makeAgent("s1"), null, 200, () => {});
  expect(byBytes.started).toHaveLength(3);

  const atTip = collector();
  const fbTip = sharedBytes(
    makeAgent("s1"),
    null,
    300,
    atTip.onEntries,
    undefined,
    "c3",
  );
  expect(byBytes.started).toHaveLength(3);
  ub1.send([reply(300, "after-huge")], 350, "c4");
  expect(atTip.batches).toEqual([
    { entries: [reply(300, "after-huge")], end: 350, check: "c4" },
  ]);

  fb1.stop();
  fbDropped.stop();
  fbOld.stop();
  fbTip.stop();
});

test("stopping one subscriber leaves others running and gets nothing more; stopping the last stops the follower", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);
  const c1 = collector();
  const c2 = collector();

  const f1 = shared(makeAgent("s1"), null, 0, c1.onEntries);
  const f2 = shared(makeAgent("s1"), null, 0, c2.onEntries);
  const u = at(started, 0);

  u.send([reply(0, "one")], 50);
  f1.stop();
  f1.stop(); // idempotent
  expect(await f1.ended).toEqual({ reason: "stopped", fresh: false });
  expect(u.stopped).toBe(false);

  u.send([reply(50, "two")], 100);
  expect(c1.batches).toEqual([{ entries: [reply(0, "one")], end: 50 }]);
  expect(c2.batches).toEqual([
    { entries: [reply(0, "one")], end: 50 },
    { entries: [reply(50, "two")], end: 100 },
  ]);

  f2.stop();
  expect(await f2.ended).toEqual({ reason: "stopped", fresh: false });
  expect(u.stopped).toBe(true);

  // Further emissions after stop are ignored; next call starts a fresh follower.
  u.send([reply(100, "late")], 150);
  expect(c2.batches).toHaveLength(2);

  const f3 = shared(makeAgent("s1"), null, 100, () => {});
  expect(started).toHaveLength(2);
  f3.stop();
});

test("when the underlying follower ends, every subscriber settles with the same result and the next call starts a new follower", async () => {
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

    const f1 = shared(makeAgent("s1"), null, 100, () => {});
    const f2 = shared(makeAgent("s1"), null, 100, () => {});
    expect(started).toHaveLength(1);

    at(started, 0).end(result);
    expect(await Promise.all([f1.ended, f2.ended])).toEqual([result, result]);

    // Forgotten after end, so the next call starts a new underlying follower.
    const f3 = shared(makeAgent("s1"), null, 100, () => {});
    expect(started).toHaveLength(2);
    f3.stop();
  }
});

test("a late subscriber still draining replay batches gets them in order before settling when the follower ends", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);

  const f1 = shared(makeAgent("s1"), null, 0, () => {});
  const u = at(started, 0);
  u.send([reply(0, "b1")], 100);
  u.send([reply(100, "b2")], 200);

  const c2 = collector();
  const f2 = shared(makeAgent("s1"), null, 0, c2.onEntries);
  const endResult: FollowEnd = { reason: "ssh dropped", fresh: false };
  u.end(endResult);

  expect(await Promise.all([f1.ended, f2.ended])).toEqual([
    endResult,
    endResult,
  ]);
  expect(c2.batches).toEqual([
    { entries: [reply(0, "b1")], end: 100 },
    { entries: [reply(100, "b2")], end: 200 },
  ]);
});

test("a subscriber that stops during replay of held batches gets no further batches", async () => {
  const { follow, started } = fakeFollow();
  const shared = shareFollows(follow);

  const f1 = shared(makeAgent("s1"), null, 0, () => {});
  const u = at(started, 0);
  u.send([reply(0, "b1")], 100);
  u.send([reply(100, "b2")], 200);
  u.send([reply(200, "b3")], 300);

  // 1. Stop during the first replayed batch.
  const got: number[] = [];
  const f2 = shared(makeAgent("s1"), null, 0, (_entries, end) => {
    got.push(end);
    if (end === 100) f2.stop();
  });
  await flush();
  u.send([reply(300, "b4")], 400);
  expect(got).toEqual([100]);
  expect(await f2.ended).toEqual({ reason: "stopped", fresh: false });
  expect(u.stopped).toBe(false);

  // 2. Stop synchronously before replay microtask runs -> gets zero batches.
  const gotZero: number[] = [];
  const f3 = shared(makeAgent("s1"), null, 0, (_entries, end) => {
    gotZero.push(end);
  });
  f3.stop();
  await flush();
  expect(gotZero).toEqual([]);
  expect(await f3.ended).toEqual({ reason: "stopped", fresh: false });

  // 3. Stopping during replay when it is the last subscriber stops the underlying follower too.
  f1.stop();
  expect(u.stopped).toBe(true);

  const { follow: follow2, started: started2 } = fakeFollow();
  const shared2 = shareFollows(follow2);
  const g1 = shared2(makeAgent("s1"), null, 0, () => {});
  const u2 = at(started2, 0);
  u2.send([reply(0, "b1")], 100);
  u2.send([reply(100, "b2")], 200);
  const gotLast: number[] = [];
  const g2 = shared2(makeAgent("s1"), null, 0, (_entries, end) => {
    gotLast.push(end);
    g2.stop();
  });
  g1.stop(); // g2 is now the sole subscriber, about to drain on microtask
  expect(u2.stopped).toBe(false);
  await flush();
  expect(gotLast).toEqual([100]);
  expect(u2.stopped).toBe(true);
});

test("a synchronous error from the underlying follow propagates and leaves no active entry", () => {
  let calls = 0;
  const flaky: FollowFn = (_agent, _ssh, from, _onEntries) => {
    calls++;
    if (from < 0) throw new Error(`not a byte offset: ${from}`);
    const ended = Promise.withResolvers<FollowEnd>();
    return {
      ended: ended.promise,
      stop() {
        ended.resolve({ reason: "stopped", fresh: false });
      },
    };
  };
  const shared = shareFollows(flaky);
  expect(() => shared(makeAgent("s1"), null, -1, () => {})).toThrow(
    "not a byte offset: -1",
  );
  const ok = shared(makeAgent("s1"), null, 0, () => {});
  expect(calls).toBe(2);
  ok.stop();
});
