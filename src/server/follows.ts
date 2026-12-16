// Shares one transcript follower among conversation page streams that follow
// the same agent, bringing a page that joins later up to date from its own
// cursor while the follower holds the batches between them.

import type { Entry } from "../conversation/entries.ts";
import type { Agent, Follower, Ssh } from "../conversation/read.ts";

/** The agent fields that following depends on, matching chainAgent in src/conversation/chain.ts. */
export type FollowAgent = Agent & { runner?: { model: string | null } };

/** A batch of new entries up to byte `end`, with an optional check of the bytes before `end`. */
export type FollowOnEntries = (
  entries: Entry[],
  end: number,
  check?: string,
) => void;

/** A transcript follower factory wrapped by shareFollows. */
export type FollowFn = (
  agent: FollowAgent,
  ssh: Ssh,
  from: number,
  onEntries: FollowOnEntries,
  chain?: readonly string[],
  check?: string,
) => Follower;

export type FollowEnd = Awaited<Follower["ended"]>;

export interface ShareFollowsOptions {
  /** Maximum total JSON byte size of held batches per shared follower. */
  maxBytes?: number;
  /** Maximum number of held batches per shared follower. */
  maxBatches?: number;
}

/** Default bound on held batch JSON bytes per running follower (4 MB). */
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
/** Default bound on held batch count per running follower. */
export const DEFAULT_MAX_BATCHES = 500;

interface Cursor {
  end: number;
  check: string | undefined;
}

interface HeldBatch {
  entries: Entry[];
  end: number;
  check: string | undefined;
  bytes: number;
}

interface QueuedBatch {
  entries: Entry[];
  end: number;
  check: string | undefined;
}

interface Subscriber {
  onEntries: FollowOnEntries;
  active: boolean;
  /** True while queued replay batches are draining on a microtask. */
  draining: boolean;
  queue: QueuedBatch[];
  /** Set when the underlying follower ends while this subscriber is still draining. */
  pendingEnd: FollowEnd | null;
  /**
   * Caller's resume check when it joined at `base` before the follower emitted
   * a check for `base`. Verified if an initial empty batch at `base` brings one.
   */
  unverifiedCheck: string | undefined;
  resolveEnded: (result: FollowEnd) => void;
}

/**
 * Wraps a follow function so calls with the same key and a compatible cursor
 * share one underlying follower.
 *
 * A call joins a running follower of the same key when `from` equals either the
 * cursor before the oldest held batch (the follower's start before any eviction)
 * or the `end` of a held batch, and any check known on both sides agrees. The
 * joining subscriber gets the held batches after `from` in order, then live
 * ones. Otherwise the call starts a follower of its own, which later calls may
 * also share.
 */
export function shareFollows(
  follow: FollowFn,
  options: ShareFollowsOptions = {},
): FollowFn {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  const active = new Map<string, Set<SharedFollower>>();

  const forget = (key: string, shared: SharedFollower) => {
    const group = active.get(key);
    if (!group) return;
    group.delete(shared);
    if (group.size === 0) active.delete(key);
  };

  return (agent, ssh, from, onEntries, chain, check) => {
    const key = followKey(agent, ssh, chain);
    const group = active.get(key);
    if (group) {
      for (const shared of group) {
        const joined = shared.tryJoin(from, check, onEntries);
        if (joined) return joined;
      }
    }

    const shared = new SharedFollower(from, check, maxBytes, maxBatches, () =>
      forget(key, shared),
    );
    const handle = shared.addFirst(onEntries);

    // Start the underlying follower before registering in `active` so a
    // synchronous throw (e.g. invalid offset) leaves no stale entry behind.
    const underlying = follow(
      agent,
      ssh,
      from,
      (entries, end, batchCheck) => shared.onBatch(entries, end, batchCheck),
      chain,
      check,
    );
    if (!shared.attachUnderlying(underlying)) return handle;

    let set = active.get(key);
    if (!set) {
      set = new Set();
      active.set(key, set);
    }
    set.add(shared);

    underlying.ended.then(
      (result) => shared.finish(result),
      (err) => shared.finish({ reason: String(err), fresh: false }),
    );
    return handle;
  };
}

class SharedFollower {
  /**
   * Cursor immediately before `batches[0]`, or the follower's current cursor
   * when `batches` is empty. Starts at the follower's initial `(from, check)`
   * and advances whenever the oldest held batch is evicted.
   */
  private base: Cursor;
  private readonly batches: HeldBatch[] = [];
  private heldBytes = 0;
  private readonly subscribers = new Set<Subscriber>();
  private underlying: Follower | null = null;
  private done = false;

  constructor(
    from: number,
    check: string | undefined,
    private readonly maxBytes: number,
    private readonly maxBatches: number,
    private readonly onForget: () => void,
  ) {
    this.base = { end: from, check };
  }

  /** Returns false if the follower already stopped synchronously during follow(). */
  attachUnderlying(underlying: Follower): boolean {
    this.underlying = underlying;
    if (this.done) {
      underlying.stop();
      return false;
    }
    return true;
  }

  addFirst(onEntries: FollowOnEntries): Follower {
    const { sub, handle } = this.makeSubscriber(onEntries, undefined);
    this.subscribers.add(sub);
    return handle;
  }

  /**
   * Joins this follower if `from` matches `base` or a held batch's `end` and
   * checks agree. Replays held batches after `from` on a microtask so callers
   * receive the Follower handle before any callback runs and can stop mid-replay.
   */
  tryJoin(
    from: number,
    check: string | undefined,
    onEntries: FollowOnEntries,
  ): Follower | null {
    if (this.done) return null;
    const match = this.matchCursor(from, check);
    if (!match) return null;

    const replay: QueuedBatch[] = this.batches
      .slice(match.afterIndex)
      .map(({ entries, end, check: c }) => ({ entries, end, check: c }));

    // If joining at the live tip without knowing its check yet, send an empty
    // cursor update so the subscriber learns the check even while idle.
    if (
      replay.length === 0 &&
      check === undefined &&
      match.cursor.check !== undefined
    ) {
      replay.push({
        entries: [],
        end: match.cursor.end,
        check: match.cursor.check,
      });
    }

    const unverifiedCheck =
      match.atBase && match.cursor.check === undefined ? check : undefined;
    const { sub, handle } = this.makeSubscriber(onEntries, unverifiedCheck);
    this.subscribers.add(sub);

    if (replay.length > 0) {
      sub.queue.push(...replay);
      sub.draining = true;
      queueMicrotask(() => this.drain(sub));
    }
    return handle;
  }

  /** Handles a batch from the underlying follower. */
  onBatch(entries: Entry[], end: number, check?: string): void {
    if (this.done) return;

    const isBaseUpdate =
      entries.length === 0 &&
      this.batches.length === 0 &&
      end === this.base.end;

    if (isBaseUpdate) {
      if (check !== undefined) this.base.check = check;
    } else if (
      entries.length === 0 &&
      this.batches.length > 0 &&
      end === this.batches[this.batches.length - 1]?.end
    ) {
      const last = this.batches[this.batches.length - 1];
      if (last && check !== undefined) last.check = check;
    } else {
      const bytes =
        entries.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(entries));
      this.batches.push({ entries, end, check, bytes });
      this.heldBytes += bytes;
      while (
        this.batches.length > this.maxBatches ||
        (this.heldBytes > this.maxBytes && this.batches.length > 0)
      ) {
        const dropped = this.batches.shift();
        if (!dropped) break;
        this.heldBytes -= dropped.bytes;
        this.base = { end: dropped.end, check: dropped.check };
      }
    }

    // Snapshot subscribers so adding/removing during callbacks never skips or duplicates.
    for (const sub of [...this.subscribers]) {
      if (!sub.active) continue;
      if (sub.unverifiedCheck !== undefined) {
        if (isBaseUpdate && check !== undefined) {
          if (sub.unverifiedCheck !== check) {
            this.detach(sub, {
              reason: `cursor check mismatch at byte ${end}`,
              fresh: true,
            });
            continue;
          }
          sub.unverifiedCheck = undefined;
        } else if (!isBaseUpdate) {
          sub.unverifiedCheck = undefined;
        }
      }
      if (sub.draining) {
        sub.queue.push({ entries, end, check });
      } else {
        sub.onEntries(entries, end, check);
      }
    }
  }

  /** Ends this shared follower when the underlying follower settles. */
  finish(result: FollowEnd): void {
    if (this.done) return;
    this.done = true;
    this.onForget();
    this.batches.length = 0;
    this.heldBytes = 0;
    const subs = [...this.subscribers];
    this.subscribers.clear();
    for (const sub of subs) {
      if (!sub.active) continue;
      if (sub.draining) {
        sub.pendingEnd = result;
      } else {
        sub.active = false;
        sub.resolveEnded(result);
      }
    }
  }

  private matchCursor(
    from: number,
    check: string | undefined,
  ): { cursor: Cursor; afterIndex: number; atBase: boolean } | null {
    // Search newest batch to oldest, then base.
    for (let i = this.batches.length - 1; i >= 0; i--) {
      const batch = this.batches[i];
      if (batch && batch.end === from) {
        return checksAgree(batch.check, check)
          ? {
              cursor: { end: batch.end, check: batch.check },
              afterIndex: i + 1,
              atBase: false,
            }
          : null;
      }
    }
    if (this.base.end === from) {
      return checksAgree(this.base.check, check)
        ? { cursor: this.base, afterIndex: 0, atBase: true }
        : null;
    }
    return null;
  }

  private makeSubscriber(
    onEntries: FollowOnEntries,
    unverifiedCheck: string | undefined,
  ): { sub: Subscriber; handle: Follower } {
    const ended = Promise.withResolvers<FollowEnd>();
    const sub: Subscriber = {
      onEntries,
      active: true,
      draining: false,
      queue: [],
      pendingEnd: null,
      unverifiedCheck,
      resolveEnded: ended.resolve,
    };
    const handle: Follower = {
      ended: ended.promise,
      stop: () => this.detach(sub, { reason: "stopped", fresh: false }),
    };
    return { sub, handle };
  }

  private drain(sub: Subscriber): void {
    try {
      while (sub.active && sub.queue.length > 0) {
        const batch = sub.queue.shift();
        if (!batch) break;
        sub.onEntries(batch.entries, batch.end, batch.check);
      }
    } finally {
      sub.draining = false;
    }
    if (sub.active && sub.pendingEnd !== null) {
      const result = sub.pendingEnd;
      sub.pendingEnd = null;
      sub.active = false;
      sub.resolveEnded(result);
    }
  }

  private detach(sub: Subscriber, result: FollowEnd): void {
    if (!sub.active) return;
    sub.active = false;
    sub.queue.length = 0;
    sub.pendingEnd = null;
    this.subscribers.delete(sub);
    sub.resolveEnded(result);
    if (this.subscribers.size === 0 && !this.done) {
      this.done = true;
      this.onForget();
      this.batches.length = 0;
      this.heldBytes = 0;
      this.underlying?.stop();
    }
  }
}

function checksAgree(a: string | undefined, b: string | undefined): boolean {
  return a === undefined || b === undefined || a === b;
}

/**
 * Stable key for sharing followers: ssh prefix, the agent fields that reading
 * depends on (`conversation`, `subagent`, `own`, `runner.model`), and `chain`.
 */
function followKey(
  agent: FollowAgent,
  ssh: Ssh,
  chain?: readonly string[],
): string {
  return canonicalJson({
    ssh: ssh ?? null,
    conversation: agent.conversation ?? null,
    subagent: agent.subagent ?? null,
    own: agent.own
      ? { start: agent.own.start, end: agent.own.end ?? null }
      : null,
    model: agent.runner?.model ?? null,
    chain: chain ?? null,
  });
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
