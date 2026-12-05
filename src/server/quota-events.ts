// The routing policy's event log (quota-policy-events.jsonl in --state-dir):
// the patches that the proxy took, the cooldowns seen at a fetch, and the
// changes of a Codex account's credits. Each event is one JSON line, appended
// as it happens. The log keeps the last 35 days in memory, and its state of
// what it saw last comes from them, so a restart logs no balance twice, and
// a cooldown only when the proxy extended it (see BRIEF.org). It writes the
// file anew with those days at a load that dropped a line, once the file
// holds twice the kept events and 5000 lines, and after a failed write.

import {
  appendFile,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { errorMessage } from "../shared/errors.ts";
import type { QuotaAccount } from "../view/quota.ts";
import type {
  PoolEventSummary,
  QuotaPolicyEvent,
} from "../view/quota-policy.ts";

const DAY = 86_400_000;
/** How long the log keeps an event. */
const KEEP_MS = 35 * DAY;
/** The span of a pool's summary. */
const SUMMARY_MS = 7 * DAY;
/** A cooldown seen again no later than this after its last seen end is the same cooldown. */
const SAME_COOLDOWN_MS = 60_000;
/** The smallest change of a balance that the log records. */
const MIN_CREDITS_CHANGE = 0.01;
/** The file is written anew, without the old events, from this many lines on. */
const MAX_FILE_LINES = 5000;
/** How many of the newest events the summary names. */
const RECENT = 20;

export function quotaPolicyEventsFile(stateDir: string): string {
  return `${stateDir}/quota-policy-events.jsonl`;
}

export const emptyEventSummary = (): PoolEventSummary => ({
  patches: 0,
  credentialCooldowns: 0,
  modelCooldowns: 0,
  creditsSpent: null,
});

const cooldownKey = (accountId: string, scope: string, model = "") =>
  `${accountId}\n${scope}\n${model}`;

/** Writes `events` as the whole file, through a temporary file, which a failure removes. */
async function rewrite(file: string, events: QuotaPolicyEvent[]) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(
      temporary,
      events.map((e) => `${JSON.stringify(e)}\n`).join(""),
    );
    await rename(temporary, file);
  } catch (err) {
    await unlink(temporary).catch(() => {});
    throw err;
  }
}

export class QuotaEventLog {
  private events: QuotaPolicyEvent[];
  /**
   * The end of each cooldown seen at the last fetch, by account, scope, and
   * model. After a restart, the end that the log names last stands in.
   */
  private readonly cooldowns = new Map<string, number>();
  /** The last balance seen, by account. */
  private readonly balances = new Map<string, number>();
  /** The lines that the file holds once the queued writes ended. */
  private fileLines: number;
  private writing: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(event: QuotaPolicyEvent) => void>();

  /** Subscribes to newly appended policy events (used to mirror them into the quota log ring). */
  listen(fn: (event: QuotaPolicyEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * `file` is null in tests that keep the log in memory only. `broken` says
   * that a write failed, so the file may end in a torn line: the next write
   * then writes it anew.
   */
  constructor(
    private readonly file: string | null,
    loaded: QuotaPolicyEvent[] = [],
    private broken = false,
  ) {
    this.events = loaded;
    this.fileLines = loaded.length;
    for (const e of loaded) this.remember(e);
  }

  /**
   * Reads the log's file, skipping malformed lines and events older than 35
   * days. When it skipped any, as a line torn by a crash, it writes the file
   * anew, so the next append starts on a line of its own. A failed write,
   * as on a full disk, leaves that to the next event, and the server starts.
   */
  static async load(file: string, now = Date.now()): Promise<QuotaEventLog> {
    let text = "";
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const lines = text.split("\n").filter((l) => l.trim());
    const events = lines
      .flatMap((line) => {
        try {
          const e: unknown = JSON.parse(line);
          return isEvent(e) ? [e] : [];
        } catch {
          return [];
        }
      })
      .filter((e) => now - e.at <= KEEP_MS)
      .sort((a, b) => a.at - b.at);
    let broken = false;
    if (events.length < lines.length || (text && !text.endsWith("\n")))
      try {
        await rewrite(file, events);
      } catch (err) {
        console.error(`ama: writing ${file} failed: ${errorMessage(err)}`);
        broken = true;
      }
    return new QuotaEventLog(file, events, broken);
  }

  /** Records a patch that the proxy took. */
  patched(event: Omit<Extract<QuotaPolicyEvent, { kind: "patch" }>, "kind">) {
    this.add({ kind: "patch", ...event });
  }

  /** Records a change of the policy's priority that an override held off. */
  held(event: Omit<Extract<QuotaPolicyEvent, { kind: "held" }>, "kind">) {
    this.add({ kind: "held", ...event });
  }

  /**
   * Records each cooldown that started and each balance that changed since
   * the last observation, for every account that is not disabled.
   */
  observe(accounts: QuotaAccount[], now: number): void {
    const observed = new Set<string>();
    const cooling = new Set<string>();
    for (const a of accounts) {
      if (a.disabled) continue;
      observed.add(a.id);
      const base = { at: now, provider: a.provider, accountId: a.id };
      const label = a.label;
      if (a.coolingUntil !== null && a.coolingUntil > now)
        this.cooldown(cooling, {
          ...base,
          kind: "cooldown",
          label,
          scope: "credential",
          retryAt: a.coolingUntil,
        });
      for (const c of a.modelCooldowns ?? [])
        if (c.retryAt > now)
          this.cooldown(cooling, {
            ...base,
            kind: "cooldown",
            label,
            scope: "model",
            model: c.model,
            ...(c.reason && { reason: c.reason }),
            retryAt: c.retryAt,
          });
      const balance = a.credits?.balance;
      if (typeof balance !== "number" || !Number.isFinite(balance)) continue;
      const last = this.balances.get(a.id);
      if (last !== undefined && Math.abs(balance - last) < MIN_CREDITS_CHANGE)
        continue;
      this.add({
        ...base,
        kind: "credits",
        label,
        balance,
        delta: last === undefined ? null : balance - last,
        unlimited: a.credits?.unlimited === true,
      });
    }
    // A cooldown that a fetch saw end is over, so the next one is new.
    for (const key of this.cooldowns.keys())
      if (!cooling.has(key) && observed.has(key.slice(0, key.indexOf("\n"))))
        this.cooldowns.delete(key);
  }

  /** Logs a cooldown unless it goes on from the last fetch, also with a later end. */
  private cooldown(
    cooling: Set<string>,
    event: Extract<QuotaPolicyEvent, { kind: "cooldown" }>,
  ) {
    const key = cooldownKey(event.accountId, event.scope, event.model);
    cooling.add(key);
    const last = this.cooldowns.get(key);
    if (last !== undefined && last + SAME_COOLDOWN_MS >= event.at)
      this.cooldowns.set(key, event.retryAt);
    else this.add(event);
  }

  private remember(e: QuotaPolicyEvent): void {
    if (e.kind === "cooldown")
      this.cooldowns.set(cooldownKey(e.accountId, e.scope, e.model), e.retryAt);
    else if (e.kind === "credits") this.balances.set(e.accountId, e.balance);
  }

  /**
   * Keeps the event, and queues its append, or a rewrite with the events
   * kept now once the file holds twice as many lines and at least 5000.
   * Writes run one after another, and each rewrite holds exactly the events
   * before the appends queued after it. After a failed write, the next one
   * rewrites, whatever it was queued as.
   */
  private add(event: QuotaPolicyEvent): void {
    this.remember(event);
    this.events.push(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures.
      }
    }
    const start = this.events.findIndex((e) => event.at - e.at <= KEEP_MS);
    if (start > 0) this.events = this.events.slice(start);
    const file = this.file;
    if (file === null) return;
    const kept = this.events.slice();
    const whole =
      this.fileLines + 1 >= Math.max(MAX_FILE_LINES, 2 * kept.length);
    this.fileLines = whole ? kept.length : this.fileLines + 1;
    this.writing = this.writing.then(async () => {
      try {
        if (whole || this.broken) await rewrite(file, kept);
        else await appendFile(file, `${JSON.stringify(event)}\n`);
        this.broken = false;
      } catch (err) {
        this.broken = true;
        console.error(`ama: writing ${file} failed: ${errorMessage(err)}`);
      }
    });
  }

  /** Resolves once every write so far ended. */
  flushed(): Promise<void> {
    return this.writing;
  }

  /** Up to `limit` newest policy events in chronological order (oldest first), for /status logs. */
  recentEvents(limit = 200): QuotaPolicyEvent[] {
    if (limit <= 0) return [];
    return this.events.slice(-limit);
  }

  /** Each provider's events of the last 7 days, and the newest events, newest first. */
  summary(now: number): {
    byProvider: Record<string, PoolEventSummary>;
    recent: QuotaPolicyEvent[];
  } {
    const byProvider: Record<string, PoolEventSummary> = {};
    const kept = this.events.filter((e) => now - e.at <= KEEP_MS);
    for (const e of kept) {
      const pool = byProvider[e.provider] ?? emptyEventSummary();
      byProvider[e.provider] = pool;
      if (e.kind === "credits") pool.creditsSpent ??= 0;
      if (now - e.at > SUMMARY_MS) continue;
      if (e.kind === "patch") pool.patches++;
      else if (e.kind === "cooldown") {
        if (e.scope === "credential") pool.credentialCooldowns++;
        else pool.modelCooldowns++;
      } else if (e.kind === "credits" && e.delta !== null && e.delta < 0)
        pool.creditsSpent = (pool.creditsSpent ?? 0) - e.delta;
    }
    for (const pool of Object.values(byProvider))
      if (pool.creditsSpent !== null)
        pool.creditsSpent = Math.round(pool.creditsSpent * 100) / 100;
    return { byProvider, recent: kept.slice(-RECENT).reverse() };
  }
}

/** Whether a line of the file holds an event with every field that the page reads. */
function isEvent(e: unknown): e is QuotaPolicyEvent {
  if (typeof e !== "object" || e === null) return false;
  const v = e as Record<string, unknown>;
  const number = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  const text = (x: unknown) => typeof x === "string";
  const maybe = (x: unknown, check: (x: unknown) => boolean) =>
    x === undefined || check(x);
  const models = (x: unknown) => Array.isArray(x) && x.every(text);
  if (!number(v.at) || !text(v.provider) || !text(v.accountId)) return false;
  if (!text(v.label)) return false;
  if (v.kind === "patch")
    return (
      text(v.tier) &&
      number(v.fromPriority) &&
      number(v.toPriority) &&
      text(v.reason) &&
      maybe(v.fromExcluded, models) &&
      maybe(v.toExcluded, models)
    );
  if (v.kind === "held")
    return (
      text(v.tier) &&
      number(v.fromPriority) &&
      number(v.toPriority) &&
      number(v.override) &&
      text(v.reason)
    );
  if (v.kind === "cooldown")
    return (
      number(v.retryAt) &&
      (v.scope === "credential" || v.scope === "model") &&
      maybe(v.model, text) &&
      maybe(v.reason, text)
    );
  if (v.kind === "credits")
    return (
      number(v.balance) &&
      (v.delta === null || number(v.delta)) &&
      typeof v.unlimited === "boolean"
    );
  return false;
}
