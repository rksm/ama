// `ama quota`: prints the model accounts' quota and forecasts from the latest
// snapshot that the dashboard server pushed to this machine's runtime folder
// (quota.json). Works on every machine and in sandboxes without calling the
// dashboard HTTP API. Also formats the one-line summary that `ama agent start`
// prints to stderr.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import {
  type Forecast,
  forecast,
  isAuthError,
  type ModelQuota,
  modelQuota,
  type PaceForecast,
  type PoolWindow,
  planEstimate,
  poolName,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  type QuotaPool,
  type QuotaPrice,
  type QuotaSnapshot,
  quotaTime,
  WARN_USED,
  windowLabel,
  windowShort,
  windowSpan,
} from "../view/quota.ts";
import { age } from "../view/view.ts";
import {
  agentDir,
  type Env,
  quotaFile,
  sessionName,
  sessionPaths,
} from "./paths.ts";
import { isObject, readRecord } from "./record.ts";
import { readTaskSpend, spendMarkdown, type TaskSpend } from "./spend.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Snapshots older than this show a staleness note. */
const STALE_MS = 15 * MINUTE;
/** Pool display order, matching src/page/quota.ts. */
const ORDER = ["claude", "codex", "antigravity", "xai"];
const MODELS: Record<string, string> = {
  claude: "`claude-*`",
  codex: "`gpt-*`",
  antigravity: "`gemini-*` (Gemini group)",
  xai: "`grok-*`",
};

export const QUOTA_USAGE = `Usage:
  ama quota [--me | --agent ID] [--model MODEL] [--session NAME] [--format md|json]

Prints the model accounts' quota and forecasts from the latest snapshot
that the dashboard server pushed to this machine's runtime folder.
Inside an ama agent ($AMA_AGENT), it leads with that agent's model and
binding windows, then lists all pools. --model leads with MODEL instead.
--me (or --agent ID) also reads the agent's and its local workers'
transcripts to show turns, tokens, notional cost, and estimated quota
window share. --format defaults to md (or json for structured output).`;

/** Reads the pushed quota snapshot from this machine's runtime folder, or null if absent. */
export async function readQuotaSnapshot(
  env: Env,
): Promise<QuotaSnapshot | null> {
  const file = quotaFile(env);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) throw new Error(`${file} is not a quota snapshot`);
  const quota = isObject(parsed.quota)
    ? (parsed.quota as unknown as QuotaJson)
    : null;
  const error = typeof parsed.error === "string" ? parsed.error : null;
  const rates = isObject(parsed.rates)
    ? Object.fromEntries(
        Object.entries(parsed.rates).filter(
          (e): e is [string, number] =>
            typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] > 0,
        ),
      )
    : undefined;
  const readPriceMap = (raw: unknown) =>
    isObject(raw)
      ? Object.fromEntries(
          Object.entries(raw).filter(
            (e): e is [string, QuotaPrice] =>
              isObject(e[1]) &&
              typeof e[1].input === "number" &&
              typeof e[1].cacheRead === "number" &&
              typeof e[1].cacheWrite === "number" &&
              typeof e[1].output === "number",
          ),
        )
      : undefined;
  const ownPrices = readPriceMap(parsed.ownPrices);
  const prices = readPriceMap(parsed.prices);
  return {
    quota,
    error,
    ...(rates && Object.keys(rates).length > 0 && { rates }),
    ...(ownPrices && Object.keys(ownPrices).length > 0 && { ownPrices }),
    ...(prices && Object.keys(prices).length > 0 && { prices }),
  };
}

/** Runs `ama quota` and returns its exit code. */
export async function quotaCommand(
  args: string[],
  env: Env,
  now = Date.now(),
): Promise<number> {
  let values: {
    me?: boolean;
    agent?: string;
    model?: string;
    session?: string;
    format?: string;
    help?: boolean;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        me: { type: "boolean" },
        agent: { type: "string" },
        model: { type: "string" },
        session: { type: "string" },
        format: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (err) {
    console.error(`ama quota: ${errorMessage(err)}\n${QUOTA_USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(QUOTA_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`ama quota: unexpected "${positionals[0]}"\n${QUOTA_USAGE}`);
    return 2;
  }
  if (values.me && values.agent !== undefined) {
    console.error("ama quota: give --me or --agent, not both");
    return 2;
  }
  const format = values.format ?? "md";
  if (format !== "md" && format !== "json") {
    console.error(`ama quota: --format must be md or json, not "${format}"`);
    return 2;
  }

  let spendTarget: string | null = null;
  if (values.me) {
    if (!env.AMA_AGENT) {
      console.error("ama quota: --me needs $AMA_AGENT, or pass --agent ID");
      return 2;
    }
    spendTarget = env.AMA_AGENT;
  } else if (values.agent !== undefined) {
    spendTarget = values.agent;
  }

  let snapshot: QuotaSnapshot | null;
  try {
    snapshot = await readQuotaSnapshot(env);
  } catch (err) {
    console.error(`ama quota: ${errorMessage(err)}`);
    return 1;
  }

  let spend: TaskSpend | null = null;
  if (spendTarget !== null) {
    try {
      const session = sessionName(values.session, env);
      spend = await readTaskSpend(spendTarget, session, env, snapshot, now);
    } catch (err) {
      console.error(`ama quota: ${errorMessage(err)}`);
      return 1;
    }
  }

  const model =
    values.model ??
    (await agentModel(
      spendTarget ?? env.AMA_AGENT ?? null,
      values.session,
      env,
    ));
  if (!snapshot) {
    if (format === "json") {
      console.log(
        JSON.stringify(
          { available: false, model, error: null, ...(spend && { spend }) },
          null,
          2,
        ),
      );
    } else {
      const lines = [
        "Quota unavailable: no snapshot has been pushed to this machine yet (quota may be off in config.yaml, or the dashboard has not fetched yet).",
      ];
      if (spend) lines.push("", ...spendMarkdown(spend));
      console.log(lines.join("\n"));
    }
    return 0;
  }
  if (!snapshot.quota) {
    if (format === "json") {
      console.log(
        JSON.stringify(
          {
            available: false,
            model,
            error: snapshot.error,
            ...(spend && { spend }),
          },
          null,
          2,
        ),
      );
    } else {
      const lines = [
        `Quota unavailable: last fetch failed (${snapshot.error ?? "unknown error"}).`,
      ];
      if (spend) lines.push("", ...spendMarkdown(spend));
      console.log(lines.join("\n"));
    }
    return 0;
  }

  if (format === "json") {
    console.log(
      JSON.stringify(quotaCliJson(snapshot, model, now, spend), null, 2),
    );
  } else {
    console.log(quotaMarkdown(snapshot, model, now, spend));
  }
  return 0;
}

/** Looks up an agent's model from its local record. */
async function agentModel(
  id: string | null,
  sessionFlag: string | undefined,
  env: Env,
): Promise<string | null> {
  if (!id) return null;
  try {
    const paths = sessionPaths(sessionName(sessionFlag, env), env);
    const record = await readRecord(agentDir(paths, id));
    return record?.model || null;
  } catch {
    return null;
  }
}

/**
 * One-line quota summary for `ama agent start`'s stderr, or null when no
 * snapshot is available or no pool serves the model.
 */
export async function modelQuotaLine(
  model: string,
  env: Env,
  now = Date.now(),
): Promise<string | null> {
  let snapshot: QuotaSnapshot | null;
  try {
    snapshot = await readQuotaSnapshot(env);
  } catch {
    return null;
  }
  if (!snapshot?.quota) return null;
  return formatModelQuotaLine(snapshot, model, now);
}

/** Pure formatter for `ama agent start`'s one-line stderr summary. */
export function formatModelQuotaLine(
  snapshot: QuotaSnapshot,
  model: string,
  now: number,
): string | null {
  const quota = snapshot.quota;
  if (!quota) return null;
  const mq = modelQuota(quota, model, now);
  if (!mq) return null;
  if (!mq.out && mq.windows.length === 0) return null;
  const freshness = age(quota.fetchedAt, now);
  const parts: string[] = [];
  if (mq.out) {
    const until = mq.backAt ? ` until ${quotaTime(mq.backAt, now)}` : "";
    parts.push(
      `${poolName(mq.provider)} OUT${until} (0/${mq.accounts} usable)`,
    );
  } else {
    parts.push(`${poolName(mq.provider)} (${mq.usable}/${mq.accounts} usable)`);
  }
  for (const w of mq.windows) {
    parts.push(compactWindow(quota, mq.provider, w, now));
  }
  const suffix = snapshot.error ? " [last fetch failed]" : "";
  return `quota (${freshness}): ${parts.join(" · ")}${suffix}`;
}

function compactWindow(
  quota: QuotaJson,
  provider: string,
  w: PoolWindow,
  now: number,
): string {
  const short = windowShort(w.name, provider);
  const f = forecast(quota, provider, w.name, now);
  const weekly = (windowSpan(w.name) ?? 0) > DAY;
  const details: string[] = [];
  if (w.resetAt && w.resetAt > now) {
    details.push(`resets ${quotaTime(w.resetAt, now)}`);
  }
  if (f) {
    const dryPace = f.paces.find((p) => p.perHour !== null && p.dry);
    if (dryPace?.dry) {
      const label = paceName(dryPace.pace, weekly);
      const kind = f.credits ? "credits" : "dry";
      details.push(
        `${label} ${kind} ${roundTime(dryPace.dry.from, weekly, now)}`,
      );
    } else {
      const peaks = f.paces
        .filter((p) => p.perHour !== null)
        .map((p) => p.peak);
      if (peaks.length > 0) {
        details.push(`<= ${pct(Math.max(...peaks))}`);
      }
    }
  }
  return details.length > 0
    ? `${short} ${pct(w.used)} (${details.join(", ")})`
    : `${short} ${pct(w.used)}`;
}

/** Markdown report for `ama quota` (default output). */
export function quotaMarkdown(
  snapshot: QuotaSnapshot,
  model: string | null,
  now: number,
  spend: TaskSpend | null = null,
): string {
  const quota = snapshot.quota as QuotaJson;
  const stale = now - quota.fetchedAt > STALE_MS;
  const fetchedClock = new Date(quota.fetchedAt).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const lines: string[] = [
    `Quota (fetched ${age(quota.fetchedAt, now)}, ${fetchedClock}${stale ? "; stale" : ""})`,
  ];
  if (snapshot.error) {
    lines.push(
      `Warning: last fetch failed (${snapshot.error}); showing older numbers.`,
    );
  }

  if (model) {
    const mq = modelQuota(quota, model, now);
    if (mq) {
      lines.push("", ...modelSection(quota, model, mq, now));
    } else {
      lines.push("", `Model \`${model}\`: no quota pool tracks this model.`);
    }
  }

  if (spend) {
    lines.push("", ...spendMarkdown(spend));
  }

  lines.push("", "## Pools");
  const pools = sortedPools(quota.pools);
  if (pools.length === 0) {
    lines.push("", "No pools reported.");
  }
  for (const pool of pools) {
    lines.push("", ...poolSection(quota, pool, now));
  }
  return lines.join("\n");
}

function modelSection(
  quota: QuotaJson,
  model: string,
  mq: ModelQuota,
  now: number,
): string[] {
  const status = mq.out
    ? `OUT until ${mq.backAt ? quotaTime(mq.backAt, now) : "reset"} (0/${mq.accounts} accounts usable)`
    : `${mq.usable}/${mq.accounts} accounts usable`;
  const lines = [`Model \`${model}\` -> ${poolName(mq.provider)} (${status})`];
  if (mq.windows.length === 0) {
    lines.push("- No quota windows reported for this pool.");
    return lines;
  }
  for (const w of mq.windows) {
    const f = forecast(quota, mq.provider, w.name, now);
    const weekly = (windowSpan(w.name) ?? 0) > DAY;
    const reset =
      w.resetAt && w.resetAt > now
        ? `resets ${quotaTime(w.resetAt, now)}`
        : "reset unknown";
    const fc = f ? ` · forecast: ${forecastSummary(f, weekly, now)}` : "";
    const warn = w.used >= WARN_USED ? " [NEAR LIMIT]" : "";
    lines.push(
      `- ${windowLabel(w.name)} (\`${w.name}\`): ${pct(w.used)} used, ${reset}${fc}${warn}`,
    );
  }
  return lines;
}

function poolSection(quota: QuotaJson, pool: QuotaPool, now: number): string[] {
  const { accounts, usable, cooling, creditsText } = poolLive(
    quota.accounts,
    pool.provider,
    now,
  );
  const notes = [`${usable}/${accounts} accounts usable`];
  if (cooling.length > 0) {
    const first = Math.min(...cooling);
    notes.push(`${cooling.length} in cooldown until ${quotaTime(first, now)}`);
  }
  if (creditsText) notes.push(`credits: ${creditsText}`);
  const modelsNote = MODELS[pool.provider] ? ` — ${MODELS[pool.provider]}` : "";
  const lines = [
    `### ${poolName(pool.provider)} (${notes.join("; ")})${modelsNote}`,
  ];
  const estimate = planEstimate(pool);
  if (estimate) lines.push(estimate);
  if (pool.windows.length === 0) {
    lines.push("No quota windows reported.");
    return lines;
  }
  lines.push(
    "| Window | Used | Accounts | First reset | Forecast (recent / window / usual) |",
    "|---|---|---|---|---|",
  );
  for (const w of pool.windows) {
    const f = forecast(quota, pool.provider, w.name, now);
    const weekly = (windowSpan(w.name) ?? 0) > DAY;
    const reset =
      w.resetAt && w.resetAt > now ? quotaTime(w.resetAt, now) : "—";
    const fc = f ? forecastTableCell(f, weekly, now) : "—";
    lines.push(
      `| ${windowLabel(w.name)} (\`${w.name}\`) | ${pct(w.used)} | ${w.known}/${accounts} | ${reset} | ${fc} |`,
    );
  }
  const issues = quota.accounts
    .filter((a) => a.provider === pool.provider && !a.disabled)
    .flatMap((a) => {
      const proxyErr = proxyErrorMessage(a, now);
      if (isAuthError(a, now) && proxyErr) {
        return [`${a.label}: auth error (${proxyErr})`];
      }
      if (a.error) {
        const detail =
          proxyErr && !a.error.includes(proxyErr)
            ? `${proxyErr}; ${a.error}`
            : a.error;
        return [`${a.label}: ${detail}`];
      }
      if (proxyErr) {
        return [`${a.label}: proxy error (${proxyErr})`];
      }
      return [];
    });
  for (const issue of issues) {
    lines.push(`- Note: ${issue}`);
  }
  return lines;
}

/** Compact JSON output for `ama quota --format json`, including computed forecasts. */
export function quotaCliJson(
  snapshot: QuotaSnapshot,
  model: string | null,
  now: number,
  spend: TaskSpend | null = null,
) {
  const quota = snapshot.quota as QuotaJson;
  const mq = model ? modelQuota(quota, model, now) : null;
  return {
    available: true,
    fetchedAt: quota.fetchedAt,
    ageMs: Math.max(0, now - quota.fetchedAt),
    stale: now - quota.fetchedAt > STALE_MS,
    error: snapshot.error,
    model,
    modelQuota: mq,
    ...(spend && { spend }),
    pools: sortedPools(quota.pools).map((pool) => {
      const live = poolLive(quota.accounts, pool.provider, now);
      return {
        provider: pool.provider,
        name: poolName(pool.provider),
        accounts: live.accounts,
        units: pool.units ?? pool.accounts,
        usable: live.usable,
        coolingCount: live.cooling.length,
        coolingUntil:
          live.cooling.length > 0 ? Math.min(...live.cooling) : null,
        credits: live.credits,
        windows: pool.windows.map((w) => {
          const f = forecast(quota, pool.provider, w.name, now);
          return {
            name: w.name,
            label: windowLabel(w.name),
            used: w.used,
            resetAt: w.resetAt,
            known: w.known,
            forecast: f
              ? {
                  credits: f.credits,
                  paces: Object.fromEntries(
                    f.paces.map((p) => [
                      p.pace,
                      {
                        perHour: p.perHour,
                        peak: p.peak,
                        peakAt: p.peakAt,
                        dry: p.dry,
                      },
                    ]),
                  ),
                }
              : null,
          };
        }),
      };
    }),
  };
}

function poolLive(
  allAccounts: readonly QuotaAccount[],
  provider: string,
  now: number,
) {
  const active = allAccounts.filter(
    (a) => a.provider === provider && !a.disabled,
  );
  const cooling = active
    .map((a) => a.coolingUntil ?? 0)
    .filter((until) => until > now);
  const unlimited = active.some((a) => a.credits?.unlimited);
  const balance = active.reduce((sum, a) => sum + (a.credits?.balance ?? 0), 0);
  const credits = unlimited
    ? { unlimited: true, balance: null as number | null }
    : balance > 0
      ? { unlimited: false, balance: Math.round(balance) }
      : null;
  const creditsText = unlimited
    ? "unlimited"
    : balance > 0
      ? Math.round(balance).toLocaleString("en-US")
      : null;
  return {
    accounts: active.length,
    usable: active.length - cooling.length,
    cooling,
    credits,
    creditsText,
  };
}

function sortedPools(pools: readonly QuotaPool[]): QuotaPool[] {
  const rank = (p: string) => {
    const i = ORDER.indexOf(p);
    return i < 0 ? ORDER.length : i;
  };
  return [...pools].sort(
    (a, b) =>
      rank(a.provider) - rank(b.provider) ||
      a.provider.localeCompare(b.provider),
  );
}

const pct = (used: number) => `${Math.round(used * 100)}%`;

function paceName(pace: PaceForecast["pace"], weekly: boolean): string {
  if (pace === "recent") return weekly ? "24h" : "1h";
  if (pace === "window") return weekly ? "week" : "window";
  return "usual";
}

function roundTime(ms: number, weekly: boolean, now: number): string {
  const unit = weekly ? HOUR : 5 * MINUTE;
  return quotaTime(Math.round(ms / unit) * unit, now);
}

function outcomeText(
  f: Forecast,
  p: PaceForecast,
  weekly: boolean,
  now: number,
): string {
  if (p.perHour === null) return "—";
  if (p.dry && f.credits) {
    return `credits ${roundTime(p.dry.from, weekly, now)} (back ${roundTime(p.dry.until, weekly, now)})`;
  }
  if (p.dry) {
    return `dry ${roundTime(p.dry.from, weekly, now)} (back ${roundTime(p.dry.until, weekly, now)})`;
  }
  return `<= ${pct(p.peak)}`;
}

function forecastSummary(f: Forecast, weekly: boolean, now: number): string {
  return f.paces
    .map((p) => `${paceName(p.pace, weekly)} ${outcomeText(f, p, weekly, now)}`)
    .join(", ");
}

function forecastTableCell(f: Forecast, weekly: boolean, now: number): string {
  return f.paces
    .map(
      (p) => `${paceName(p.pace, weekly)}: ${outcomeText(f, p, weekly, now)}`,
    )
    .join(" / ");
}
