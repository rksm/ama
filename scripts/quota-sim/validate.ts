// Paired Monte Carlo validation of ama's quota routing policy against
// baselines: every policy meets the same seeded worlds of each regime, and the
// tables give each policy's mean with its paired difference to `legacy` and
// that difference's 95% confidence interval. See README.md.

import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import type { QuotaAccount } from "../../src/view/quota.ts";
import {
  accountPolicyWindows,
  evaluateQuotaPolicy,
  POLICY_RULES,
  type PoolPolicyRuntime,
} from "../../src/view/quota-policy.ts";
import {
  HOUR,
  type Metrics,
  MINUTE,
  type Policy,
  type Regime,
  runWorld,
  WEEK,
} from "./sim.ts";

const USAGE = `Usage: bun run scripts/quota-sim/validate.ts [options]

  --worlds N     worlds per regime (default 80)
  --fast         20 worlds per regime
  --poll-min N   minutes between the policy's polls (default 5)
  --jobs N       worker processes (default half the cores)
  --json         print the results as JSON`;

/** The weekly and 5h numbers that the baselines read, through ama's own window reader. */
function windows(a: QuotaAccount, now: number) {
  const { weekly, short } = accountPolicyWindows(a, now);
  return {
    used7d: weekly?.used ?? 0,
    elapsed7d: weekly?.elapsed ?? null,
    reset7d: weekly?.resetAt ?? null,
    timeLeft7d: weekly?.timeLeftMs ?? null,
    used5h: short?.used ?? 0,
    timeLeft5h: short?.timeLeftMs ?? null,
  };
}

const cooling = (a: QuotaAccount, now: number) =>
  a.coolingUntil !== null && a.coolingUntil > now;

/** No policy: every account at 0, so the proxy's round-robin alone. */
const none: Policy = (accounts) => accounts.map(() => 0);

/** Earliest weekly reset first, a tier per account, with ama's -2 and -1 guards. */
const edf: Policy = (accounts, now) => {
  const out = accounts.map(() => 0);
  const healthy: { index: number; reset: number }[] = [];
  accounts.forEach((a, index) => {
    const w = windows(a, now);
    if (cooling(a, now) || w.used7d >= 1 || w.used5h >= 1) {
      out[index] = -2;
    } else if (
      (w.used7d >= POLICY_RULES.nearWeekly &&
        w.elapsed7d !== null &&
        w.elapsed7d < POLICY_RULES.nearWeekly) ||
      (w.used5h >= POLICY_RULES.shortNear &&
        w.timeLeft5h !== null &&
        w.timeLeft5h > POLICY_RULES.shortNearMinLeftMs)
    ) {
      out[index] = -1;
    } else {
      healthy.push({ index, reset: w.reset7d ?? now + 2 * WEEK + index });
    }
  });
  healthy.sort((a, b) => a.reset - b.reset);
  healthy.forEach((h, rank) => {
    out[h.index] = healthy.length - rank;
  });
  return out;
};

/** The policy before the urgency wedge: +1 at 10 points behind pace (stays down to 3), +2 in the last 24h. */
const legacy: Policy = (accounts, now) =>
  accounts.map((a) => {
    const w = windows(a, now);
    if (cooling(a, now) || w.used7d >= 1 || w.used5h >= 1) return -2;
    if (w.used7d >= 0.92 && w.elapsed7d !== null && w.elapsed7d < 0.92) {
      return -1;
    }
    if (
      w.used5h >= 0.85 &&
      w.timeLeft5h !== null &&
      w.timeLeft5h > 30 * MINUTE
    ) {
      return -1;
    }
    const enter = (a.priority ?? 0) > 0 ? 0.03 : 0.1;
    const behind =
      w.reset7d !== null &&
      w.elapsed7d !== null &&
      w.elapsed7d - w.used7d >= enter;
    if (behind && w.timeLeft7d !== null && w.used5h < 0.5) {
      return w.timeLeft7d <= 24 * HOUR ? 2 : 1;
    }
    return 0;
  });

const ENABLED: PoolPolicyRuntime = {
  enabled: true,
  resetPending: false,
  lastAppliedAt: null,
  lastError: null,
};

/** ama's live policy: the priorities that its server would write to the proxy. */
const ama: Policy = (accounts, now) => {
  const view = evaluateQuotaPolicy(
    accounts,
    { claude: ENABLED, codex: ENABLED },
    now,
  );
  const target = new Map<string, number | null>();
  for (const pool of view.pools) {
    for (const d of pool.accounts) target.set(d.id, d.targetPriority);
  }
  return accounts.map((a) => target.get(a.id) ?? a.priority ?? 0);
};

const POLICIES: { id: string; fn: Policy }[] = [
  { id: "none", fn: none },
  { id: "edf", fn: edf },
  { id: "legacy", fn: legacy },
  { id: "ama", fn: ama },
];
const BASELINE = "legacy";

const CLAUDE: Omit<Regime, "name"> = {
  accounts: 4,
  loadFactor: 0.8,
  dayVariance: 0.6,
  burstProbPerHr: 0.12,
  has5h: true,
  cap5hOf7d: 0.08,
  creditsOverflow: false,
  clockMode: "fixed",
  phaseMode: "even",
  weeks: 6,
  warmupWeeks: 1,
  affinityTtlMs: 24 * HOUR,
  restartsPerWeek: 1,
};
const CODEX: Omit<Regime, "name"> = {
  ...CLAUDE,
  accounts: 2,
  has5h: false,
  cap5hOf7d: 1,
  creditsOverflow: true,
};

const REGIMES: Regime[] = [
  { ...CLAUDE, name: "Claude 4a · 80% · even" },
  { ...CLAUDE, name: "Claude 4a · 80% · clustered", phaseMode: "clustered" },
  {
    ...CLAUDE,
    name: "Claude 4a · 110% · even",
    loadFactor: 1.1,
    dayVariance: 0.55,
    burstProbPerHr: 0.18,
  },
  {
    ...CLAUDE,
    name: "Claude 4a · 85% · swing",
    loadFactor: 0.85,
    dayVariance: 0.9,
    burstProbPerHr: 0.2,
    phaseMode: "random",
  },
  {
    ...CLAUDE,
    name: "Claude 2a · 85% · random",
    accounts: 2,
    loadFactor: 0.85,
    dayVariance: 0.65,
    burstProbPerHr: 0.1,
    phaseMode: "random",
  },
  {
    ...CLAUDE,
    name: "Claude 6a · 80% · random",
    accounts: 6,
    dayVariance: 0.65,
    burstProbPerHr: 0.18,
    phaseMode: "random",
  },
  {
    ...CLAUDE,
    name: "Claude 4a · 85% · loose 5h (16%)",
    loadFactor: 0.85,
    dayVariance: 0.65,
    burstProbPerHr: 0.15,
    cap5hOf7d: 0.16,
  },
  {
    ...CLAUDE,
    name: "Claude 4a · 80% · on-use clustered (12w)",
    dayVariance: 0.55,
    clockMode: "on-use",
    phaseMode: "clustered",
    weeks: 12,
    warmupWeeks: 0,
  },
  {
    ...CODEX,
    name: "Codex 2a · 75% · credits asym",
    loadFactor: 0.75,
    dayVariance: 0.7,
    burstProbPerHr: 0.1,
    phaseMode: "asymmetric",
    warmupWeeks: 0,
  },
  {
    ...CODEX,
    name: "Codex 2a · 105% · credits heavy",
    loadFactor: 1.05,
    dayVariance: 0.65,
    phaseMode: "random",
  },
];

interface Column {
  key: keyof Metrics;
  label: string;
  digits: number;
  /** 100 to show a share as percent. */
  scale?: number;
}

/** The indexes of the regimes that a predicate picks. */
const regimesWhere = (pick: (r: Regime) => boolean) =>
  REGIMES.flatMap((r, i) => (pick(r) ? [i] : []));

const GROUPS: { title: string; regimes: number[]; columns: Column[] }[] = [
  {
    title: "Claude, fixed weekly clocks",
    regimes: regimesWhere((r) => !r.creditsOverflow && r.clockMode === "fixed"),
    columns: [
      { key: "servedSubWork", label: "served", digits: 2 },
      { key: "blockedPct", label: "blocked %", digits: 2, scale: 100 },
      { key: "dryoutHours", label: "dry h", digits: 1 },
      { key: "expiredQuota", label: "expired", digits: 2 },
      { key: "failovers5h", label: "failovers 5h", digits: 0 },
      { key: "failovers7d", label: "failovers 7d", digits: 1 },
      { key: "patchesPerDay", label: "patches/d", digits: 1 },
    ],
  },
  {
    title: "Claude, on-use weekly clocks",
    regimes: regimesWhere((r) => r.clockMode === "on-use"),
    columns: [
      { key: "servedSubWork", label: "served", digits: 2 },
      { key: "dryoutHours", label: "dry h", digits: 1 },
      { key: "expiredQuota", label: "expired", digits: 2 },
      { key: "failovers5h", label: "failovers 5h", digits: 0 },
      { key: "maxResetGapHours", label: "max gap h", digits: 1 },
    ],
  },
  {
    title: "Codex, credits after the week",
    regimes: regimesWhere((r) => r.creditsOverflow),
    columns: [
      { key: "servedSubWork", label: "served", digits: 2 },
      { key: "creditsBurned", label: "credits", digits: 3 },
      { key: "avoidableCredits", label: "avoidable", digits: 3 },
      { key: "expiredQuota", label: "expired", digits: 2 },
    ],
  },
];

/** The hidden first argument of a child process that runs jobs. */
const WORKER = "--worker";

/** One world of one regime, which every policy meets: one pair of the comparison. */
interface Job {
  regime: number;
  world: number;
}
interface Run extends Job {
  metrics: Record<string, Metrics>;
}

function runJobs(jobs: Job[], pollMin: number): Run[] {
  return jobs.map((job) => {
    const regime = REGIMES[job.regime];
    if (!regime) throw new Error(`no regime ${job.regime}`);
    const seed = 90_000 + job.regime * 2003 + job.world * 131;
    const metrics = Object.fromEntries(
      POLICIES.map((p) => [
        p.id,
        runWorld(regime, p.fn, seed, pollMin * MINUTE),
      ]),
    );
    return { ...job, metrics };
  });
}

/**
 * Runs the jobs in up to `processes` child processes of this script. On storm,
 * worker threads stopped scaling at about 8, while child processes ran about
 * twice as many worlds per second.
 */
async function runInProcesses(
  jobs: Job[],
  pollMin: number,
  processes: number,
): Promise<Run[]> {
  const n = Math.min(processes, jobs.length);
  const shares = Array.from({ length: n }, (_, p) =>
    jobs.filter((_, j) => j % n === p),
  );
  const parts = await Promise.all(
    shares.map(async (share) => {
      const child = Bun.spawn([process.execPath, import.meta.path, WORKER], {
        stdin: new Blob([JSON.stringify({ jobs: share, pollMin })]),
        stdout: "pipe",
        stderr: "inherit",
      });
      const out = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error("a worker failed");
      return JSON.parse(out) as Run[];
    }),
  );
  return parts.flat();
}

function count(name: string, value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--${name} takes a whole number from 1 on, not ${value}\n`);
    console.error(USAGE);
    process.exit(2);
  }
  return n;
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** The mean of the paired differences and the half-width of its 95% interval. */
function pairedDelta(xs: number[], base: number[]) {
  const diffs = xs.map((x, i) => x - (base[i] ?? 0));
  const m = mean(diffs);
  const variance =
    diffs.reduce((s, d) => s + (d - m) ** 2, 0) / Math.max(1, diffs.length - 1);
  return { mean: m, ci95: 1.96 * Math.sqrt(variance / diffs.length) };
}

async function main(): Promise<void> {
  const { values } = (() => {
    try {
      return parseArgs({
        options: {
          worlds: { type: "string" },
          fast: { type: "boolean" },
          "poll-min": { type: "string" },
          jobs: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      });
    } catch (error) {
      console.error(`${(error as Error).message}\n\n${USAGE}`);
      process.exit(2);
    }
  })();
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const worlds = count("worlds", values.worlds, values.fast ? 20 : 80);
  const pollMin = count("poll-min", values["poll-min"], 5);
  const processes = count(
    "jobs",
    values.jobs,
    Math.max(1, Math.floor(availableParallelism() / 2)),
  );

  const jobs = REGIMES.flatMap((_, regime) =>
    Array.from({ length: worlds }, (_, world) => ({ regime, world })),
  );
  const started = Date.now();
  const runs = await runInProcesses(jobs, pollMin, processes);
  // Each policy's samples in the same order, so that index i pairs them.
  runs.sort((a, b) => a.regime - b.regime || a.world - b.world);
  console.error(
    `${runs.length} worlds x ${POLICIES.length} policies in ${((Date.now() - started) / 1000).toFixed(1)} s in ${processes} processes`,
  );

  const samples = (regimes: number[], policy: string, column: Column) =>
    runs
      .filter((run) => regimes.includes(run.regime))
      .map(
        (run) => (run.metrics[policy]?.[column.key] ?? 0) * (column.scale ?? 1),
      );

  const groups = GROUPS.map((g) => ({
    title: g.title,
    pairedWorlds: g.regimes.length * worlds,
    columns: g.columns,
    rows: POLICIES.map((p) => ({
      policy: p.id,
      metrics: Object.fromEntries(
        g.columns.map((c) => {
          const xs = samples(g.regimes, p.id, c);
          const delta = pairedDelta(xs, samples(g.regimes, BASELINE, c));
          return [
            c.key,
            { mean: mean(xs), delta: delta.mean, ci95: delta.ci95 },
          ];
        }),
      ),
    })),
  }));

  if (values.json) {
    const regimes = REGIMES.map((regime, index) => {
      const own = runs.filter((run) => run.regime === index);
      const means = POLICIES.map((p) => {
        const ms = own.flatMap((run) => run.metrics[p.id] ?? []);
        const keys = Object.keys(ms[0] ?? {}) as (keyof Metrics)[];
        const avg = keys.map((k) => [k, mean(ms.map((m) => m[k]))]);
        return [p.id, Object.fromEntries(avg)];
      });
      return { ...regime, means: Object.fromEntries(means) };
    });
    const summary = {
      worldsPerRegime: worlds,
      pollMin,
      baseline: BASELINE,
      rules: POLICY_RULES,
      groups: groups.map(({ columns: _, ...g }) => g),
      regimes,
    };
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    `${worlds} worlds x ${REGIMES.length} regimes, polls every ${pollMin} min.`,
  );
  console.log(
    `Each cell: mean (paired difference to ${BASELINE} ± 95% CI, * when the interval leaves out 0).`,
  );
  for (const g of groups) {
    console.log(`\n--- ${g.title}: ${g.pairedWorlds} paired worlds ---`);
    const cells = g.rows.map((row) => [
      row.policy,
      ...g.columns.map((c) => {
        const m = row.metrics[c.key];
        if (!m) return "";
        const sign = m.delta >= 0 ? "+" : "";
        const star = Math.abs(m.delta) > m.ci95 ? "*" : " ";
        return `${m.mean.toFixed(c.digits)} (${sign}${m.delta.toFixed(c.digits)}±${m.ci95.toFixed(c.digits)}${star})`;
      }),
    ]);
    const header = ["policy", ...g.columns.map((c) => c.label)];
    const widths = header.map((h, i) =>
      Math.max(h.length, ...cells.map((row) => (row[i] ?? "").length)),
    );
    const line = (row: string[]) =>
      row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(" | ");
    console.log(line(header));
    console.log(widths.map((w) => "-".repeat(w)).join("-+-"));
    for (const row of cells) console.log(line(row));
  }
}

if (process.argv[2] === WORKER) {
  const { jobs, pollMin } = JSON.parse(await Bun.stdin.text());
  process.stdout.write(JSON.stringify(runJobs(jobs, pollMin)));
} else {
  await main();
}
