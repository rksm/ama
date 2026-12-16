// Shares one transcript follower among conversation streams for the same agent,
// replaying bounded in-memory batches to pages that join from a held cursor.

import type { Entry } from "../conversation/entries.ts";
import type { Agent, Follower, Ssh } from "../conversation/read.ts";
import { canonical } from "../view/table.ts";

export type FollowAgent = Agent;

export type FollowOnEntries = (
  entries: Entry[],
  end: number,
  check?: string,
) => void;

export type FollowFn = (
  agent: FollowAgent,
  ssh: Ssh,
  from: number,
  onEntries: FollowOnEntries,
  chain?: readonly string[],
  check?: string,
) => Follower;

type FollowEnd = Awaited<Follower["ended"]>;
type Cursor = { end: number; check: string | undefined };
type Batch = Cursor & { entries: Entry[]; bytes: number };
type Subscriber = {
  onEntries: FollowOnEntries;
  resolve: (result: FollowEnd) => void;
};

/** Default bounds on batches held per running follower (4 MB JSON, 500 batches). */
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_BATCHES = 500;

/**
 * Wraps a follow function so calls with the same key and a compatible cursor
 * share one underlying follower.
 *
 * A call joins a running follower when `from` equals either the cursor before
 * the oldest held batch or a held batch's `end`, and either the caller passed
 * no check or the checks match. Held batches after `from` replay synchronously
 * before returning; otherwise the call starts a follower of its own.
 */
export function shareFollows(
  follow: FollowFn,
  options: { maxBytes?: number; maxBatches?: number } = {},
): FollowFn {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  const active = new Map<
    string,
    Set<
      (
        from: number,
        check: string | undefined,
        on: FollowOnEntries,
      ) => Follower | null
    >
  >();

  return (agent, ssh, from, onEntries, chain, check) => {
    const key = followKey(agent, ssh, chain);
    for (const tryJoin of active.get(key) ?? []) {
      const joined = tryJoin(from, check, onEntries);
      if (joined) return joined;
    }

    // Cursor right before batches[0], or the live cursor when batches is empty.
    let base: Cursor = { end: from, check };
    const batches: Batch[] = [];
    let heldBytes = 0;
    const subscribers = new Set<Subscriber>();
    let underlying: Follower | null = null;
    let done = false;
    // Until the follower's first batch, `base.check` is the first caller's,
    // which the machine may still find wrong: only the same check joins.
    let verified = false;

    const forget = () => {
      done = true;
      batches.length = 0;
      heldBytes = 0;
      const group = active.get(key);
      if (!group) return;
      group.delete(tryJoin);
      if (group.size === 0) active.delete(key);
    };

    const subscribe = (on: FollowOnEntries): Follower => {
      const ended = Promise.withResolvers<FollowEnd>();
      const sub: Subscriber = { onEntries: on, resolve: ended.resolve };
      subscribers.add(sub);
      return {
        ended: ended.promise,
        stop() {
          if (!subscribers.delete(sub)) return;
          sub.resolve({ reason: "stopped", fresh: false });
          if (subscribers.size === 0 && !done) {
            forget();
            underlying?.stop();
          }
        },
      };
    };

    const tryJoin = (
      at: number,
      callerCheck: string | undefined,
      on: FollowOnEntries,
    ): Follower | null => {
      if (done) return null;
      const ok = (c: Cursor) =>
        c.check === callerCheck || (verified && callerCheck === undefined);
      let cursor: Cursor | null = null;
      let after = 0;
      for (let i = batches.length - 1; i >= 0; i--) {
        const b = batches[i];
        if (b && b.end === at) {
          if (!ok(b)) return null;
          cursor = b;
          after = i + 1;
          break;
        }
      }
      if (!cursor) {
        if (base.end !== at || !ok(base)) return null;
        cursor = base;
      }

      const replay = batches.slice(after);
      for (const b of replay) on(b.entries, b.end, b.check);
      // A caller without a check joining at the live tip learns it while idle.
      if (
        replay.length === 0 &&
        callerCheck === undefined &&
        cursor.check !== undefined
      ) {
        on([], cursor.end, cursor.check);
      }
      return subscribe(on);
    };

    const onBatch: FollowOnEntries = (entries, end, batchCheck) => {
      if (done) return;
      verified = true;
      const tip = batches.at(-1) ?? base;
      if (entries.length === 0 && end === tip.end) {
        if (batchCheck !== undefined) tip.check = batchCheck;
      } else {
        const bytes =
          entries.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(entries));
        batches.push({ entries, end, check: batchCheck, bytes });
        heldBytes += bytes;
        while (
          batches.length > maxBatches ||
          (heldBytes > maxBytes && batches.length > 0)
        ) {
          const dropped = batches.shift();
          if (!dropped) break;
          heldBytes -= dropped.bytes;
          base = { end: dropped.end, check: dropped.check };
        }
      }
      for (const sub of [...subscribers]) {
        if (subscribers.has(sub)) sub.onEntries(entries, end, batchCheck);
      }
    };

    const finish = (result: FollowEnd) => {
      if (done) return;
      forget();
      const subs = [...subscribers];
      subscribers.clear();
      for (const sub of subs) sub.resolve(result);
    };

    const handle = subscribe(onEntries);
    // Start before registering so a synchronous throw leaves no stale entry.
    underlying = follow(agent, ssh, from, onBatch, chain, check);
    if (done) {
      underlying.stop();
      return handle;
    }

    const group = active.get(key) ?? new Set();
    group.add(tryJoin);
    active.set(key, group);

    underlying.ended.then(finish, (err) =>
      finish({ reason: String(err), fresh: false }),
    );
    return handle;
  };
}

function followKey(
  agent: FollowAgent,
  ssh: Ssh,
  chain?: readonly string[],
): string {
  return canonical({
    ssh: ssh ?? null,
    conversation: agent.conversation ?? null,
    subagent: agent.subagent ?? null,
    own: agent.own
      ? { start: agent.own.start, end: agent.own.end ?? null }
      : null,
    chain: chain ?? null,
  });
}
