import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cannedProxy } from "../server/fixtures/quota.ts";
import { Quota } from "../server/quota.ts";
import type { QuotaJson, QuotaSnapshot } from "../view/quota.ts";
import { agentDir, type Env, quotaFile, sessionPaths } from "./paths.ts";
import {
  formatModelQuotaLine,
  quotaCliJson,
  quotaMarkdown,
  readQuotaSnapshot,
} from "./quota.ts";
import { type AgentRecord, PROTO, writeRecord } from "./record.ts";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
const HOUR = 3_600_000;

let root: string;
let env: Env;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-quota-cli-"));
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

async function runQuota(
  args: string[],
  extraEnv: Env = {},
): Promise<{ out: string; err: string; code: number }> {
  const child = Bun.spawn([process.execPath, MAIN, "quota", ...args], {
    env: { ...env, ...extraEnv } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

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
  const json = await quota.get();
  // Add a 24h recent burn pace that drives Claude's 7d window dry for forecast tests.
  return {
    ...json,
    history: [
      {
        provider: "claude",
        name: "7d",
        recent: 0.25,
        usual: null,
        past: [],
        estimatedUntil: null,
        weeks: [],
        ends: [],
      },
    ],
  };
}

async function writeSnapshot(snapshot: QuotaSnapshot): Promise<void> {
  const file = quotaFile(env);
  await mkdir(join(root, "run"), { recursive: true });
  await writeFile(file, JSON.stringify(snapshot));
}

describe("ama quota", () => {
  test("prints a clear message and exits 0 when no snapshot exists", async () => {
    const md = await runQuota([]);
    expect(md.code).toBe(0);
    expect(md.err).toBe("");
    expect(md.out).toContain("Quota unavailable");

    const json = await runQuota(["--format", "json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      available: false,
      model: null,
      error: null,
    });
  });

  test("prints the error plainly when the last fetch failed with no cached data", async () => {
    await writeSnapshot({ quota: null, error: "proxy down" });
    const res = await runQuota([]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("proxy down");
  });

  test("leads with $AMA_AGENT's model from its record and shows all pools and forecasts", async () => {
    const quota = await sampleQuota();
    await writeSnapshot({ quota, error: null });
    const paths = sessionPaths("test-session", env);
    const dir = agentDir(paths, "worker-1");
    await mkdir(dir, { recursive: true });
    const record: AgentRecord = {
      proto: PROTO,
      rev: 1,
      id: "worker-1",
      session: "test-session",
      harness: "claude",
      profile: { name: "claude", command: "claude", args: [], env: {} },
      cwd: root,
      name: "worker",
      workspace: { id: "w1", name: "work", folder: root },
      parent: null,
      createdAt: Date.now(),
      model: "claude-fable-5-2",
      effort: "medium",
      permissionMode: null,
      conversation: null,
      activity: "idle",
      requests: [],
      turns: 0,
      readTurns: 0,
      seq: 0,
      queue: [],
      handled: [],
      context: null,
      notes: [],
      run: null,
      needsRestart: null,
      closed: null,
    };
    await writeRecord(dir, record);

    const res = await runQuota([], { AMA_AGENT: "worker-1" });
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("Model `claude-fable-5-2` -> Claude");
    expect(res.out).toContain("3/4 accounts usable");
    expect(res.out).toContain("dry ");
    expect(res.out).toContain("### Codex");
    expect(res.out).toContain("### Antigravity");
    expect(res.out).toContain("### xAI");
    expect(res.out).toContain("No quota windows reported.");
  });

  test("--model overrides $AMA_AGENT and --format json returns structured forecasts", async () => {
    const quota = await sampleQuota();
    await writeSnapshot({ quota, error: "timeout" });
    const res = await runQuota(["--model", "gpt-6-astra", "--format", "json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out);
    expect(parsed.available).toBe(true);
    expect(parsed.error).toBe("timeout");
    expect(parsed.model).toBe("gpt-6-astra");
    expect(parsed.modelQuota.provider).toBe("codex");
    const claude = parsed.pools.find(
      (p: { provider: string }) => p.provider === "claude",
    );
    const week = claude.windows.find((w: { name: string }) => w.name === "7d");
    expect(week.forecast.paces.recent.dry).not.toBeNull();
  });

  test("warns when last fetch failed or snapshot is stale, while still showing cached pools", async () => {
    const quota = await sampleQuota();
    const now = quota.fetchedAt + 20 * 60_000;
    const md = quotaMarkdown({ quota, error: "502 bad gateway" }, null, now);
    expect(md).toContain("; stale)");
    expect(md).toContain("Warning: last fetch failed (502 bad gateway)");
    expect(md).toContain("### Claude");
    const json = quotaCliJson({ quota, error: "502" }, null, now);
    expect(json.stale).toBe(true);
  });

  test("surfaces per-account auth errors under their pool in markdown output", async () => {
    const quota = await sampleQuota();
    const broken: QuotaJson = {
      ...quota,
      accounts: [
        ...quota.accounts,
        {
          id: "claude-broken.json",
          provider: "claude",
          label: "broken@example.com",
          plan: null,
          disabled: false,
          coolingUntil: null,
          status: "error",
          message: "unauthorized (refresh token invalid)",
          observedAt: null,
          error: "unauthorized (refresh token invalid)",
          windows: [],
          credits: null,
          requests: { success: 0, failed: 0, recent: [] },
        },
      ],
    };
    const md = quotaMarkdown(
      { quota: broken, error: null },
      null,
      quota.fetchedAt,
    );
    expect(md).toContain(
      "- Note: broken@example.com: auth error (unauthorized (refresh token invalid))",
    );
  });

  test("rejects unknown flags or bad format with exit code 2", async () => {
    expect((await runQuota(["--format", "xml"])).code).toBe(2);
    expect((await runQuota(["extra"])).code).toBe(2);
    expect((await runQuota(["--help"])).code).toBe(0);
  });

  test("readQuotaSnapshot returns null when file is missing", async () => {
    expect(await readQuotaSnapshot(env)).toBeNull();
  });
});

describe("formatModelQuotaLine", () => {
  test("formats healthy, dry-forecast, and out-of-quota one-liners", async () => {
    const quota = await sampleQuota();
    const now = quota.fetchedAt + 2 * 60_000;

    const claudeLine = formatModelQuotaLine(
      { quota, error: null },
      "claude-fable-5-2",
      now,
    );
    expect(claudeLine).toContain("quota (2 min ago): Claude (3/4 usable)");
    expect(claudeLine).toContain("5h 100%");
    expect(claudeLine).toContain("24h dry ");

    const geminiLine = formatModelQuotaLine(
      { quota, error: "retry" },
      "gemini-4-neon",
      now,
    );
    expect(geminiLine).toContain("Antigravity (");
    expect(geminiLine).toContain("[last fetch failed]");

    // Pool completely in cooldown
    const outQuota: QuotaJson = {
      ...quota,
      accounts: quota.accounts.map((a) =>
        a.provider === "claude" ? { ...a, coolingUntil: now + HOUR } : a,
      ),
    };
    const outLine = formatModelQuotaLine(
      { quota: outQuota, error: null },
      "claude-opus-5-5",
      now,
    );
    expect(outLine).toContain("Claude OUT until ");
    expect(outLine).toContain("(0/4 usable)");

    // Unknown model returns null
    expect(
      formatModelQuotaLine({ quota, error: null }, "local-llama", now),
    ).toBeNull();
  });
});
