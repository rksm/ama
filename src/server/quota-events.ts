// The routing policy's event log (quota-policy-events.jsonl in --state-dir):
// the patches that ama sent, the cooldowns that the proxy started, and the
// changes of a Codex account's credits. Each event is one JSON line, appended
// as it happens. The log keeps the last 35 days in memory, and its state of
// what it saw last comes from them, so a restart logs no cooldown or balance
// twice.

import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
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
/** A cooldown whose end moves by no more than this is the same cooldown. */
const SAME_COOLDOWN_MS = 60_000;
/** The smallest change of a balance that the log records. */
const MIN_CREDITS_CHANGE = 0.01;
/** The file is written anew, without the old events, once it holds more lines. */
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

export class QuotaEventLog {
  private events: QuotaPolicyEvent[];
  /** The end of the last cooldown seen, by account, scope, and model. */
  private readonly cooldowns = new Map<string, number>();
  /** The last balance seen, by account. */
  private readonly balances = new Map<string, number>();
  private fileLines: number;
  private writing: Promise<void> = Promise.resolve();

  /** `file` is null in tests that keep the log in memory only. */
  constructor(
    private readonly file: string | null,
    loaded: QuotaPolicyEvent[] = [],
    fileLines = loaded.length,
  ) {
    this.events = loaded;
    this.fileLines = fileLines;
    for (const e of loaded) this.remember(e);
  }

  /** Reads the log's file, skipping malformed lines and events older than 35 days. */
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
          const e = JSON.parse(line) as QuotaPolicyEvent;
          return isEvent(e) ? [e] : [];
        } catch {
          return [];
        }
      })
      .filter((e) => now - e.at <= KEEP_MS)
      .sort((a, b) => a.at - b.at);
    return new QuotaEventLog(file, events, lines.length);
  }

  /** Records a patch that the proxy took. */
  patched(event: Omit<Extract<QuotaPolicyEvent, { kind: "patch" }>, "kind">) {
    this.add({ kind: "patch", ...event });
  }

  /**
   * Records each cooldown that started and each balance that changed since
   * the last observation, for every account that is not disabled.
   */
  observe(accounts: QuotaAccount[], now: number): void {
    for (const a of accounts) {
      if (a.disabled) continue;
      const base = { at: now, provider: a.provider, accountId: a.id };
      const label = a.label;
      if (a.coolingUntil !== null && a.coolingUntil > now)
        this.cooldown({
          ...base,
          kind: "cooldown",
          label,
          scope: "credential",
          retryAt: a.coolingUntil,
        });
      for (const c of a.modelCooldowns ?? [])
        if (c.retryAt > now)
          this.cooldown({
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
  }

  private cooldown(event: Extract<QuotaPolicyEvent, { kind: "cooldown" }>) {
    const last = this.cooldowns.get(
      cooldownKey(event.accountId, event.scope, event.model),
    );
    if (
      last !== undefined &&
      Math.abs(event.retryAt - last) <= SAME_COOLDOWN_MS
    )
      return;
    this.add(event);
  }

  private remember(e: QuotaPolicyEvent): void {
    if (e.kind === "cooldown")
      this.cooldowns.set(cooldownKey(e.accountId, e.scope, e.model), e.retryAt);
    else if (e.kind === "credits") this.balances.set(e.accountId, e.balance);
  }

  private add(event: QuotaPolicyEvent): void {
    this.remember(event);
    this.events.push(event);
    const start = this.events.findIndex((e) => event.at - e.at <= KEEP_MS);
    if (start > 0) this.events = this.events.slice(start);
    this.write(event);
  }

  /** Appends the event, or writes the file anew once it holds too many lines. Writes run one after another. */
  private write(event: QuotaPolicyEvent): void {
    const file = this.file;
    if (file === null) return;
    this.writing = this.writing
      .then(async () => {
        if (this.fileLines < MAX_FILE_LINES) {
          await appendFile(file, `${JSON.stringify(event)}\n`);
          this.fileLines++;
          return;
        }
        const kept = this.events;
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(
          temporary,
          kept.map((e) => `${JSON.stringify(e)}\n`).join(""),
        );
        await rename(temporary, file);
        this.fileLines = kept.length;
      })
      .catch((err) =>
        console.error(`ama: writing ${file} failed: ${errorMessage(err)}`),
      );
  }

  /** Resolves once every write so far ended. */
  flushed(): Promise<void> {
    return this.writing;
  }

  /** Each provider's events of the last 7 days, and the newest events, newest first. */
  summary(now: number): {
    byProvider: Record<string, PoolEventSummary>;
    recent: QuotaPolicyEvent[];
  } {
    const byProvider: Record<string, PoolEventSummary> = {};
    for (const e of this.events) {
      const pool = byProvider[e.provider] ?? emptyEventSummary();
      byProvider[e.provider] = pool;
      if (e.kind === "credits") pool.creditsSpent ??= 0;
      if (now - e.at > SUMMARY_MS) continue;
      if (e.kind === "patch") pool.patches++;
      else if (e.kind === "cooldown") {
        if (e.scope === "credential") pool.credentialCooldowns++;
        else pool.modelCooldowns++;
      } else if (e.delta !== null && e.delta < 0)
        pool.creditsSpent = (pool.creditsSpent ?? 0) - e.delta;
    }
    for (const pool of Object.values(byProvider))
      if (pool.creditsSpent !== null)
        pool.creditsSpent = Math.round(pool.creditsSpent * 100) / 100;
    return { byProvider, recent: this.events.slice(-RECENT).reverse() };
  }
}

function isEvent(e: unknown): e is QuotaPolicyEvent {
  if (typeof e !== "object" || e === null) return false;
  const { at, kind, provider, accountId, retryAt, scope, balance } =
    e as Record<string, unknown>;
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  return (
    number(at) &&
    typeof provider === "string" &&
    typeof accountId === "string" &&
    (kind === "patch" ||
      (kind === "cooldown" &&
        number(retryAt) &&
        (scope === "credential" || scope === "model")) ||
      (kind === "credits" && number(balance)))
  );
}
