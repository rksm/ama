// Local own-task spend calculation for `ama quota --me` and `--agent ID`.
// Reads the agent's and its local workers' transcripts directly from this
// machine's session folder, so it stays fresh without triggering a full
// dashboard scan and works on remote machines and in sandboxes.

import { readdir } from "node:fs/promises";
import { readChain } from "../conversation/chain.ts";
import {
  emptyFold,
  foldTurns,
  readTurnItems,
  type Turn,
} from "../conversation/stats.ts";
import { listSubagents } from "../conversation/subagents.ts";
import { priceOf } from "../server/prices.ts";
import { costOf } from "../server/stats.ts";
import {
  forecastAccounts,
  modelPool,
  poolName,
  type QuotaSnapshot,
  weightOf,
  windowBinds,
  windowLabel,
  windowSpan,
} from "../view/quota.ts";
import { fmt } from "../view/stats.ts";
import { agentDir, type Env, sessionPaths } from "./paths.ts";
import { type AgentRecord, readRecord } from "./record.ts";

export interface SpendTotals {
  turns: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  tokens: number;
  /** Estimated dollar cost (harness's own or API list prices), or null when no turn was priced. */
  cost: number | null;
}

export interface WindowImpact {
  provider: string;
  window: string;
  label: string;
  /** Estimated share of the whole pool's window (0..1+). */
  poolShare: number;
  /** Estimated share of one account's window (0..1+). */
  accountShare: number;
  accounts: number;
}

export interface ModelSpend extends SpendTotals {
  model: string;
}

export interface TaskSpend {
  agentId: string;
  agentName: string;
  workers: number;
  self: SpendTotals;
  workersSpend: SpendTotals;
  total: SpendTotals;
  byModel: ModelSpend[];
  unpriced: string[];
  windows: WindowImpact[];
  hasRates: boolean;
}

export interface CollectedTurn {
  turn: Turn;
  harness: string;
  isWorker: boolean;
}

const emptyTotals = (): SpendTotals => ({
  turns: 0,
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  tokens: 0,
  cost: null,
});

function addTurn(target: SpendTotals, turn: Turn, cost: number | null): void {
  target.turns += 1;
  target.input += turn.input;
  target.cacheRead += turn.cacheRead;
  target.cacheWrite += turn.cacheWrite;
  target.output += turn.output;
  target.tokens += turn.input + turn.cacheRead + turn.cacheWrite + turn.output;
  if (cost !== null) {
    target.cost = (target.cost ?? 0) + cost;
  }
}

/**
 * Finds the agent and all transitive worker descendants (open and closed)
 * in the local session folder.
 */
export async function findAgentTree(
  agentId: string,
  session: string,
  env: Env,
): Promise<{ root: AgentRecord; workers: AgentRecord[] }> {
  const paths = sessionPaths(session, env);
  const root = await readRecord(agentDir(paths, agentId));
  if (!root) throw new Error(`no agent ${agentId} in session ${session}`);

  let names: string[];
  try {
    names = await readdir(paths.agents);
  } catch {
    return { root, workers: [] };
  }

  const byParent = new Map<string, AgentRecord[]>();
  await Promise.all(
    names.map(async (name) => {
      if (name === agentId) return;
      try {
        const rec = await readRecord(agentDir(paths, name));
        if (!rec || rec.parent === null) return;
        const list = byParent.get(rec.parent) ?? [];
        list.push(rec);
        byParent.set(rec.parent, list);
      } catch {
        // Skip unreadable or non-agent entries.
      }
    }),
  );

  const workers: AgentRecord[] = [];
  const seen = new Set<string>([agentId]);
  const queue = [agentId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of byParent.get(current) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      workers.push(child);
      queue.push(child.id);
    }
  }
  return { root, workers };
}

/** Reads every turn of one agent's conversation chain and its harness-internal subagents. */
async function readAgentTurns(
  record: AgentRecord,
  isWorker: boolean,
): Promise<CollectedTurn[]> {
  const conversation = record.conversation;
  if (!conversation) return [];
  const out: CollectedTurn[] = [];
  let parts: Awaited<ReturnType<typeof readChain>>;
  try {
    parts = await readChain(conversation, null);
  } catch {
    return [];
  }
  for (const part of parts) {
    try {
      const read = await readTurnItems(
        { conversation: part.conversation, own: part },
        part.start,
        null,
      );
      if (read) {
        const fold = emptyFold();
        foldTurns(fold, read.items);
        for (const turn of fold.turns) {
          out.push({ turn, harness: part.conversation.agent, isWorker });
        }
      }
    } catch {
      // Skip unreadable stint.
    }
    try {
      const subs = await listSubagents(
        { conversation: part.conversation },
        null,
      );
      for (const sub of subs) {
        const read = await readTurnItems(
          { conversation: part.conversation, subagent: sub.id },
          0,
          null,
        );
        if (!read) continue;
        const fold = emptyFold();
        foldTurns(fold, read.items, true);
        for (const turn of fold.turns) {
          out.push({ turn, harness: part.conversation.agent, isWorker });
        }
      }
    } catch {
      // Skip unreadable subagent transcripts.
    }
  }
  return out;
}

/** Reads an agent's and its local workers' spend, combining with pushed rates and prices. */
export async function readTaskSpend(
  agentId: string,
  session: string,
  env: Env,
  snapshot: QuotaSnapshot | null,
  now = Date.now(),
): Promise<TaskSpend> {
  const { root, workers } = await findAgentTree(agentId, session, env);
  const all = [
    { record: root, isWorker: false },
    ...workers.map((record) => ({ record, isWorker: true })),
  ];
  const batches = await Promise.all(
    all.map(({ record, isWorker }) => readAgentTurns(record, isWorker)),
  );
  return aggregateSpend(
    { id: root.id, name: root.name || root.id },
    workers.length,
    batches.flat(),
    snapshot,
    now,
  );
}

/** Pure aggregation of collected turns into totals, model breakdown, and window shares. */
export function aggregateSpend(
  agent: { id: string; name: string },
  workerCount: number,
  collected: readonly CollectedTurn[],
  snapshot: QuotaSnapshot | null,
  now: number,
): TaskSpend {
  const self = emptyTotals();
  const workersSpend = emptyTotals();
  const total = emptyTotals();
  const models = new Map<string, SpendTotals>();
  const unpriced = new Set<string>();
  const seen = new Set<string>();
  const weighted: {
    provider: string;
    group: string | null;
    model: string;
    at: number;
    weight: number;
  }[] = [];

  for (const { turn, harness, isWorker } of collected) {
    // Match src/server/stats.ts deduplication so forked transcripts count once.
    const same = `${turn.at}|${turn.chars}`;
    if (seen.has(same)) continue;
    seen.add(same);

    const model = turn.model ?? "unknown";
    const price = turn.model
      ? (snapshot?.ownPrices && priceOf(turn.model, snapshot.ownPrices)) ||
        (snapshot?.prices && priceOf(turn.model, snapshot.prices)) ||
        null
      : null;
    const cost = costOf(turn, price);
    if (cost === null && turn.model) unpriced.add(turn.model);

    addTurn(isWorker ? workersSpend : self, turn, cost);
    addTurn(total, turn, cost);
    const byModel = models.get(model) ?? emptyTotals();
    addTurn(byModel, turn, cost);
    models.set(model, byModel);

    if (turn.model) {
      const pool =
        harness === "antigravity"
          ? {
              provider: "antigravity",
              group: turn.model.startsWith("gemini") ? "gemini" : "claude",
            }
          : modelPool(turn.model);
      const w = weightOf(turn);
      if (pool && w > 0) {
        weighted.push({ ...pool, model: turn.model, at: turn.at, weight: w });
      }
    }
  }

  const rates = snapshot?.rates ?? {};
  const hasRates = Object.keys(rates).length > 0;
  const windows: WindowImpact[] = [];
  if (snapshot?.quota && hasRates) {
    for (const pool of snapshot.quota.pools) {
      for (const w of pool.windows) {
        const key = `${pool.provider} ${w.name}`;
        const rate = rates[key];
        const span = windowSpan(w.name);
        if (!rate || !span) continue;
        const accounts = forecastAccounts(
          snapshot.quota.accounts,
          pool.provider,
          w.name,
          now,
        );
        if (!accounts.length) continue;
        const windowStart = Math.min(...accounts.map((a) => a.resetAt - span));
        const inWindow = weighted
          .filter(
            (s) =>
              s.provider === pool.provider &&
              s.at >= windowStart &&
              windowBinds(w.name, s.model, s.group),
          )
          .reduce((sum, s) => sum + s.weight, 0);
        if (inWindow <= 0) continue;
        const accountShare = inWindow * rate;
        windows.push({
          provider: pool.provider,
          window: w.name,
          label: windowLabel(w.name),
          poolShare: accountShare / accounts.length,
          accountShare,
          accounts: accounts.length,
        });
      }
    }
  }

  const byModel: ModelSpend[] = [...models.entries()]
    .map(([model, totals]) => ({ model, ...totals }))
    .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens);

  return {
    agentId: agent.id,
    agentName: agent.name,
    workers: workerCount,
    self,
    workersSpend,
    total,
    byModel,
    unpriced: [...unpriced].sort(),
    windows,
    hasRates,
  };
}

/** Formats a TaskSpend block in Markdown for `ama quota --me`. */
export function spendMarkdown(spend: TaskSpend): string[] {
  const who =
    spend.workers > 0
      ? `\`${spend.agentId}\`, ${spend.workers} local ${spend.workers === 1 ? "worker" : "workers"}`
      : `\`${spend.agentId}\``;
  const lines = [`## This task's spend (${who})`];
  if (spend.total.turns === 0) {
    lines.push("- No completed turns recorded in the transcript yet.");
    return lines;
  }

  lines.push(`- Total: ${totalsLine(spend.total, true, spend.unpriced)}`);
  if (spend.workers > 0) {
    lines.push(
      `- Breakdown: self ${totalsLine(spend.self, false, [])} | workers (${spend.workers}) ${totalsLine(spend.workersSpend, false, [])}`,
    );
  }
  if (spend.byModel.length > 1) {
    const parts = spend.byModel.map(
      (m) => `\`${m.model}\` ${totalsLine(m, false, [])}`,
    );
    lines.push(`- By model: ${parts.join("; ")}`);
  }
  if (spend.windows.length > 0) {
    lines.push("- Estimated quota impact (current windows):");
    for (const w of spend.windows) {
      const poolText = formatShare(w.poolShare);
      const acctNote =
        w.accounts > 1 ? ` (~${formatShare(w.accountShare)} of 1 account)` : "";
      lines.push(
        `  - ${poolName(w.provider)} ${w.label} (\`${w.window}\`): ~${poolText} of pool${acctNote}`,
      );
    }
  } else if (!spend.hasRates) {
    lines.push(
      "- Estimated quota impact: unavailable until the dashboard calibrates window rates.",
    );
  }
  return lines;
}

function totalsLine(
  t: SpendTotals,
  detailedTokens: boolean,
  unpriced: readonly string[],
): string {
  const turns = `${t.turns} ${t.turns === 1 ? "turn" : "turns"}`;
  const tokens = detailedTokens
    ? `${fmt.num(t.tokens)} tokens (${fmt.num(t.input)} in, ${fmt.num(t.cacheRead)} cache read, ${fmt.num(t.cacheWrite)} cache write, ${fmt.num(t.output)} out)`
    : `${fmt.num(t.tokens)} tokens`;
  const parts = [turns, tokens];
  if (t.cost !== null) {
    const note =
      unpriced.length > 0
        ? `~${fmt.usd(t.cost)} notional (unpriced: ${unpriced.join(", ")})`
        : `~${fmt.usd(t.cost)} notional`;
    parts.push(note);
  } else if (unpriced.length > 0) {
    parts.push(`unpriced: ${unpriced.join(", ")}`);
  }
  return parts.join(" · ");
}

function formatShare(share: number): string {
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}
