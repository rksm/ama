import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../conversation/stats.ts";
import { cannedProxy } from "../server/fixtures/quota.ts";
import { Quota } from "../server/quota.ts";
import { type QuotaJson, type QuotaSnapshot, weightOf } from "../view/quota.ts";
import { agentDir, type Env, quotaFile, sessionPaths } from "./paths.ts";
import { type AgentRecord, PROTO, writeRecord } from "./record.ts";
import {
  aggregateSpend,
  findAgentTree,
  readTaskSpend,
  spendMarkdown,
} from "./spend.ts";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
const HOUR = 3_600_000;

let root: string;
let env: Env;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-spend-test-"));
  env = {
    PATH: process.env.PATH,
    HOME: root,
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    AMA_SESSION: "test-session",
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function sampleQuota(): Promise<QuotaJson> {
  const quota = new Quota(
    () => ({
      machine: null,
      url: "http://127.0.0.1:8317",
      keyFile: "/key",
      refreshMinutes: 5,
      autoRefresh: true,
    }),
    [{ id: "local", label: "storm", ssh: null }],
    () => {},
    cannedProxy(),
  );
  return quota.get();
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    at: Date.now() - 60_000,
    took: 5,
    first: 1,
    chars: 40,
    model: "claude-opus-5-5",
    effort: "high",
    input: 100_000,
    cacheRead: 500_000,
    cacheWrite: 0,
    output: 10_000,
    cost: null,
    tools: {},
    commands: {},
    failed: 0,
    errors: [],
    interrupted: false,
    misses: [],
    ...overrides,
  };
}

function baseRecord(
  id: string,
  parent: string | null,
  conversation: AgentRecord["conversation"] = null,
): AgentRecord {
  return {
    proto: PROTO,
    rev: 1,
    id,
    session: "test-session",
    harness: "claude",
    profile: { name: "claude", command: "claude", args: [], env: {} },
    cwd: root,
    name: id,
    workspace: { id: "w1", name: "work", folder: root },
    parent,
    createdAt: Date.now(),
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: null,
    conversation,
    activity: "idle",
    requests: [],
    turns: 1,
    readTurns: 0,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    needsRestart: null,
    closed: null,
  };
}

describe("aggregateSpend", () => {
  test("sums self and workers, deduplicates forked turns, prices with ownPrices override, and computes window shares", async () => {
    const quota = await sampleQuota();
    const now = quota.fetchedAt + 60_000;
    const t1 = makeTurn({
      at: now - 30 * 60_000,
      chars: 50,
      model: "claude-opus-5-5",
      input: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 100_000,
    });
    const t2 = makeTurn({
      at: now - 10 * 60_000,
      chars: 80,
      model: "gpt-6.2-astra",
      input: 500_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50_000,
    });
    const w1 = weightOf(t1);
    const snapshot: QuotaSnapshot = {
      quota,
      error: null,
      // Choose rate so w1 is exactly 0.2 of one account -> 0.2 / 4 = 5% of the 4-account Claude pool.
      rates: {
        "claude 7d": 0.2 / w1,
        "codex 7d": 0.35 / weightOf(t2),
      },
      ownPrices: {
        "claude-opus": { input: 2, cacheRead: 0.1, cacheWrite: 2, output: 10 },
      },
      prices: {
        "anthropic/claude-opus-5.5": {
          input: 4,
          cacheRead: 0.2,
          cacheWrite: 5,
          output: 20,
        },
        "openai/gpt-6.2-astra": {
          input: 8,
          cacheRead: 1,
          cacheWrite: 8,
          output: 40,
        },
      },
    };

    const spend = aggregateSpend(
      { id: "root", name: "root" },
      1,
      [
        { turn: t1, harness: "claude", isWorker: false },
        // Duplicate turn (as from a forked worker) must count once.
        { turn: t1, harness: "claude", isWorker: true },
        { turn: t2, harness: "codex", isWorker: true },
      ],
      snapshot,
      now,
    );

    expect(spend.self.turns).toBe(1);
    expect(spend.workersSpend.turns).toBe(1);
    expect(spend.total.turns).toBe(2);
    // ownPrices ("claude-opus": $2/M in, $10/M out) beats fetched ("anthropic/claude-opus-5.5": $4/$20):
    // 1M * 2 + 0.1M * 10 = $3.00
    expect(spend.self.cost).toBeCloseTo(3.0, 6);
    // gpt-6.2-astra: 0.5M * 8 + 0.05M * 40 = $6.00
    expect(spend.workersSpend.cost).toBeCloseTo(6.0, 6);
    expect(spend.total.cost).toBeCloseTo(9.0, 6);
    expect(spend.unpriced).toEqual([]);

    const claude7d = spend.windows.find(
      (w) => w.provider === "claude" && w.window === "7d",
    );
    expect(claude7d?.accountShare).toBeCloseTo(0.2, 6);
    expect(claude7d?.poolShare).toBeCloseTo(0.05, 6);
    // Pro 200 and Pro 500 have 3.5 base units between them.
    expect(
      spend.windows.find((w) => w.provider === "codex")?.poolShare,
    ).toBeCloseTo(0.1);

    const md = spendMarkdown(spend).join("\n");
    expect(md).toContain("## This task's spend (`root`, 1 local worker)");
    expect(md).toContain("~$9.00 notional");
    expect(md).toContain(
      "Claude 7 days (`7d`): ~5.0% of pool (~20% of 1 account)",
    );
  });

  test("excludes turns older than the current window from window share", async () => {
    const quota = await sampleQuota();
    const now = quota.fetchedAt + 60_000;
    const old = makeTurn({ at: now - 20 * 24 * HOUR });
    const snapshot: QuotaSnapshot = {
      quota,
      error: null,
      rates: { "claude 7d": 1e-6 },
    };
    const spend = aggregateSpend(
      { id: "root", name: "root" },
      0,
      [{ turn: old, harness: "claude", isWorker: false }],
      snapshot,
      now,
    );
    expect(spend.total.turns).toBe(1);
    expect(spend.windows).toEqual([]);
  });
});

describe("findAgentTree and ama quota --me", () => {
  test("collects transitive open and closed workers and reads real local transcripts", async () => {
    const paths = sessionPaths("test-session", env);
    const configDir = join(root, "claude-config");
    const slug = root.replace(/[^A-Za-z0-9]/g, "-");
    const projectDir = join(configDir, "projects", slug);
    await mkdir(projectDir, { recursive: true });

    const now = Date.now();
    const writeClaudeTranscript = async (
      sid: string,
      prompt: string,
      input: number,
      output: number,
      offsetSec: number,
    ) => {
      const t0 = new Date(now - offsetSec * 1000).toISOString();
      const t1 = new Date(now - (offsetSec - 2) * 1000).toISOString();
      const lines = [
        JSON.stringify({
          type: "user",
          timestamp: t0,
          message: { role: "user", content: prompt },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: t1,
          message: {
            id: `msg_${sid}`,
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "done" }],
            usage: {
              input_tokens: input,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: output,
            },
          },
        }),
      ];
      await writeFile(
        join(projectDir, `${sid}.jsonl`),
        `${lines.join("\n")}\n`,
      );
    };

    await writeClaudeTranscript(
      "s-root",
      "build feature",
      200_000,
      10_000,
      300,
    );
    await writeClaudeTranscript("s-w1", "check part 1", 100_000, 5_000, 200);
    await writeClaudeTranscript("s-w2", "nested check", 50_000, 2_000, 100);
    await writeClaudeTranscript("s-other", "unrelated", 999_000, 99_000, 50);

    const saveRec = async (rec: AgentRecord) => {
      const dir = agentDir(paths, rec.id);
      await mkdir(dir, { recursive: true });
      await writeRecord(dir, rec);
    };

    const conv = (id: string): AgentRecord["conversation"] => ({
      source: "ama:claude",
      agent: "claude",
      kind: "id",
      value: id,
      configDir,
    });

    await saveRec(baseRecord("root-1", null, conv("s-root")));
    const closedWorker = baseRecord("w-1", "root-1", conv("s-w1"));
    closedWorker.closed = {
      at: now - 50_000,
      by: "request",
      reason: "done",
      turn: false,
      call: null,
    };
    await saveRec(closedWorker);
    await saveRec(baseRecord("w-2", "w-1", conv("s-w2")));
    await saveRec(baseRecord("other-1", null, conv("s-other")));

    const tree = await findAgentTree("root-1", "test-session", env);
    expect(tree.workers.map((w) => w.id).sort()).toEqual(["w-1", "w-2"]);

    const quota = await sampleQuota();
    const snapshot: QuotaSnapshot = {
      quota,
      error: null,
      rates: { "claude 7d": 1e-7 },
      prices: {
        "anthropic/claude-opus-5.5": {
          input: 4,
          cacheRead: 0.2,
          cacheWrite: 5,
          output: 20,
        },
      },
    };
    await mkdir(join(root, "run"), { recursive: true });
    await writeFile(quotaFile(env), JSON.stringify(snapshot));

    const spend = await readTaskSpend(
      "root-1",
      "test-session",
      env,
      snapshot,
      now,
    );
    expect(spend.workers).toBe(2);
    expect(spend.self.turns).toBe(1);
    expect(spend.workersSpend.turns).toBe(2);
    expect(spend.total.input).toBe(350_000);
    expect(spend.total.output).toBe(17_000);
    // Cost: 0.35M * $4 + 0.017M * $20 = $1.40 + $0.34 = $1.74
    expect(spend.total.cost).toBeCloseTo(1.74, 4);

    // Run `ama quota --me` via CLI subprocess
    const run = async (args: string[], extra: Env = {}) => {
      const child = Bun.spawn([process.execPath, MAIN, "quota", ...args], {
        env: { ...env, ...extra } as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { out, err, code };
    };

    // --me without AMA_AGENT exits with 2
    const noAgent = await run(["--me"]);
    expect(noAgent.code).toBe(2);

    // --me with AMA_AGENT shows spend in md and json
    const md = await run(["--me"], { AMA_AGENT: "root-1" });
    expect(md.code).toBe(0);
    expect(md.out).toContain(
      "## This task's spend (`root-1`, 2 local workers)",
    );
    expect(md.out).toContain("~$1.74 notional");
    expect(md.out).toContain("Claude 7 days (`7d`)");

    const json = await run(["--agent", "root-1", "--format", "json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out);
    expect(parsed.spend.total.turns).toBe(3);
    expect(parsed.spend.workers).toBe(2);
    expect(parsed.spend.windows.length).toBeGreaterThan(0);
  });
});
