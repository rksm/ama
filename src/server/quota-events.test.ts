import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaAccount } from "../view/quota.ts";
import { QuotaEventLog, quotaPolicyEventsFile } from "./quota-events.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-30T22:00:00Z");

function account(
  id: string,
  overrides: Partial<QuotaAccount> = {},
): QuotaAccount {
  return {
    id,
    provider: "codex",
    label: `${id}@example.com`,
    plan: "pro",
    disabled: false,
    coolingUntil: null,
    status: "active",
    message: "",
    observedAt: NOW,
    error: null,
    windows: [],
    credits: null,
    requests: { success: 0, failed: 0, recent: [] },
    priority: 0,
    weight: null,
    ...overrides,
  };
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ama-quota-events-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("QuotaEventLog", () => {
  test("logs a cooldown once while it goes on, also when its end moves, and skips disabled accounts", () => {
    const log = new QuotaEventLog(null);
    const cooling = (until: number, now = NOW) =>
      log.observe(
        [
          account("a", { coolingUntil: until }),
          account("off", { coolingUntil: until, disabled: true }),
        ],
        now,
      );
    cooling(NOW + 30 * MINUTE);
    cooling(NOW + 30 * MINUTE, NOW + MINUTE);
    // The proxy moves the end of a cooldown that goes on.
    cooling(NOW + 45 * MINUTE, NOW + 2 * MINUTE);
    // A fetch sees it end, so the next one is new, even with a close end.
    cooling(NOW, NOW + 3 * MINUTE);
    cooling(NOW + 45 * MINUTE + 30_000, NOW + 4 * MINUTE);
    // One that no fetch saw end is new once its last seen end has passed.
    cooling(NOW + 90 * MINUTE, NOW + 47 * MINUTE);
    const { recent, byProvider } = log.summary(NOW + 50 * MINUTE);
    expect(
      recent.map((e) => (e.kind === "cooldown" ? e.retryAt - NOW : null)),
    ).toEqual([90 * MINUTE, 45 * MINUTE + 30_000, 30 * MINUTE]);
    expect(byProvider.codex).toEqual({
      patches: 0,
      credentialCooldowns: 3,
      modelCooldowns: 0,
      creditsSpent: null,
    });
  });

  test("tells a model's cooldowns apart from each other and from the account's", () => {
    const log = new QuotaEventLog(null);
    const retryAt = NOW + DAY;
    log.observe(
      [
        account("a", {
          provider: "claude",
          coolingUntil: retryAt,
          modelCooldowns: [
            { model: "claude-fable-5-2", retryAt, reason: "quota" },
            { model: "claude-opus-5-5", retryAt },
          ],
        }),
      ],
      NOW,
    );
    const { recent, byProvider } = log.summary(NOW);
    expect(recent).toHaveLength(3);
    expect(recent[1]).toEqual({
      at: NOW,
      kind: "cooldown",
      provider: "claude",
      accountId: "a",
      label: "a@example.com",
      scope: "model",
      model: "claude-fable-5-2",
      reason: "quota",
      retryAt,
    });
    expect(byProvider.claude?.modelCooldowns).toBe(2);
    expect(byProvider.claude?.credentialCooldowns).toBe(1);
  });

  test("logs a balance when first seen and on each change of a cent or more, and sums what was spent", () => {
    const log = new QuotaEventLog(null);
    const balance = (b: number, now: number) =>
      log.observe(
        [account("a", { credits: { balance: b, unlimited: false } })],
        now,
      );
    balance(100, NOW);
    balance(100.004, NOW + MINUTE);
    balance(95.5, NOW + 2 * MINUTE);
    balance(120, NOW + 3 * MINUTE);
    balance(110.25, NOW + 4 * MINUTE);
    const { recent, byProvider } = log.summary(NOW + 5 * MINUTE);
    expect(
      recent.map((e) => (e.kind === "credits" ? [e.balance, e.delta] : null)),
    ).toEqual([
      [110.25, -9.75],
      [120, 24.5],
      [95.5, -4.5],
      [100, null],
    ]);
    expect(byProvider.codex?.creditsSpent).toBe(14.25);
  });

  test("counts only the last 7 days, and names at most the 20 newest events", () => {
    const log = new QuotaEventLog(null);
    const patch = (at: number) =>
      log.patched({
        at,
        provider: "claude",
        accountId: "a",
        label: "a",
        tier: "behind",
        fromPriority: 0,
        toPriority: 1,
        reason: "Needs 1.30× pace",
      });
    patch(NOW - 8 * DAY);
    for (let i = 24; i >= 0; i--) patch(NOW - i * MINUTE);
    const { recent, byProvider } = log.summary(NOW);
    expect(byProvider.claude?.patches).toBe(25);
    expect(recent).toHaveLength(20);
    expect(recent[0]?.at).toBe(NOW);
    expect(recent[19]?.at).toBe(NOW - 19 * MINUTE);
  });

  test("appends to its file, and after a restart logs no cooldown or balance twice", async () => {
    await withDir(async (dir) => {
      const file = quotaPolicyEventsFile(dir);
      const accounts = [
        account("a", {
          coolingUntil: NOW + 30 * MINUTE,
          credits: { balance: 50, unlimited: false },
        }),
      ];
      const first = await QuotaEventLog.load(file, NOW);
      first.observe(accounts, NOW);
      await first.flushed();
      // A line of no event, and a last line torn by a crash, go at the load.
      await writeFile(
        file,
        `${await readFile(file, "utf8")}{"kind":"patch"}\n{"at":`,
      );
      const second = await QuotaEventLog.load(file, NOW + MINUTE);
      second.observe(accounts, NOW + MINUTE);
      await second.flushed();
      expect(second.summary(NOW + MINUTE).recent).toHaveLength(2);
      const lines = (await readFile(file, "utf8")).split("\n");
      expect(lines.map((l) => l && JSON.parse(l).kind)).toEqual([
        "cooldown",
        "credits",
        "",
      ]);
    });
  });

  test("keeps a change that an override held off across a restart", async () => {
    await withDir(async (dir) => {
      const file = quotaPolicyEventsFile(dir);
      const first = await QuotaEventLog.load(file, NOW);
      const held = {
        at: NOW,
        provider: "claude",
        accountId: "claude-1.json",
        label: "a@example.com",
        tier: "near" as const,
        fromPriority: 0,
        toPriority: -1,
        override: 2,
        reason: "Weekly 96% used",
      };
      first.held(held);
      await first.flushed();
      const second = await QuotaEventLog.load(file, NOW + MINUTE);
      expect(second.summary(NOW + MINUTE).recent).toEqual([
        { kind: "held", ...held },
      ]);
    });
  });

  test("drops events older than 35 days at the load, also from the file", async () => {
    await withDir(async (dir) => {
      const file = quotaPolicyEventsFile(dir);
      const old = JSON.stringify({
        at: NOW - 40 * DAY,
        kind: "cooldown",
        provider: "codex",
        accountId: "a",
        label: "a",
        scope: "credential",
        retryAt: NOW - 40 * DAY + MINUTE,
      });
      await writeFile(file, `${old}\n`.repeat(5000));
      const log = await QuotaEventLog.load(file, NOW);
      expect(log.summary(NOW).recent).toEqual([]);
      log.observe([account("a", { coolingUntil: NOW + MINUTE })], NOW);
      await log.flushed();
      const lines = (await readFile(file, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "").at).toBe(NOW);
    });
  });

  test("writes its file anew once it holds 5000 lines and twice the kept events, each event once", async () => {
    await withDir(async (dir) => {
      const file = quotaPolicyEventsFile(dir);
      const line = (i: number) =>
        JSON.stringify({
          at: NOW - 34 * DAY,
          kind: "cooldown",
          provider: "codex",
          accountId: `old-${i}`,
          label: "old",
          scope: "credential",
          retryAt: NOW - 34 * DAY + MINUTE,
        });
      await writeFile(
        file,
        Array.from({ length: 4999 }, (_, i) => `${line(i)}\n`).join(""),
      );
      const log = await QuotaEventLog.load(file, NOW);
      // Two days on, the old events have expired; three cooldowns come at once.
      const later = NOW + 2 * DAY;
      log.observe(
        ["a", "b", "c"].map((id) =>
          account(id, { coolingUntil: later + MINUTE }),
        ),
        later,
      );
      await log.flushed();
      const lines = (await readFile(file, "utf8")).trim().split("\n");
      expect(lines.map((l) => JSON.parse(l).accountId)).toEqual([
        "a",
        "b",
        "c",
      ]);
    });
  });

  test("names no event older than 35 days after a quiet spell", () => {
    const log = new QuotaEventLog(null);
    log.observe([account("a", { coolingUntil: NOW + MINUTE })], NOW);
    expect(log.summary(NOW + 36 * DAY)).toEqual({ byProvider: {}, recent: [] });
  });

  test("starts when it cannot write its file anew, and writes it anew once a write works again", async () => {
    await withDir(async (dir) => {
      const file = quotaPolicyEventsFile(dir);
      const cool = (log: QuotaEventLog, id: string) =>
        log.observe([account(id, { coolingUntil: NOW + MINUTE })], NOW);
      const first = await QuotaEventLog.load(file, NOW);
      cool(first, "a");
      await first.flushed();
      await writeFile(file, `${await readFile(file, "utf8")}{"at":`);
      // The folder takes no write, as on a full disk, for the load and for
      // the next two events.
      await chmod(dir, 0o500);
      let log: QuotaEventLog;
      try {
        log = await QuotaEventLog.load(file, NOW);
        expect(log.summary(NOW).recent).toHaveLength(1);
        cool(log, "b");
        cool(log, "c");
        await log.flushed();
      } finally {
        await chmod(dir, 0o700);
      }
      cool(log, "d");
      await log.flushed();
      const lines = (await readFile(file, "utf8")).trim().split("\n");
      expect(lines.map((l) => JSON.parse(l).accountId)).toEqual([
        "a",
        "b",
        "c",
        "d",
      ]);
    });
  });
});
