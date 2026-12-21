// A row is one dashboard summary run. Work done in the same prompt cannot
// be priced separately, so each run belongs to exactly one use.
import type { CallTokens } from "../ai/summary.ts";
import type { Span, StatsFilter } from "./stats.ts";

export const SUMMARY_USES = {
  agent: "Agent + progress",
  workers: "Agent + progress + worker reports",
  topics: "Agent + progress + worker topics",
  workspace: "Workspace headline",
  closed: "Closed agent",
};

export const SUMMARY_TRIGGERS = {
  auto: "Automatic refresh",
  periodic: "15-minute refresh",
  manual: "Manual refresh",
};

export interface SummaryCall {
  at: number;
  use: keyof typeof SUMMARY_USES;
  trigger: keyof typeof SUMMARY_TRIGGERS;
  machine: string;
  model: string;
  effort: string;
  fast: boolean;
  failed: boolean;
  tokens: CallTokens | null;
}

export type PricedSummary = SummaryCall & { cost: number | null };

export function selectSummaries(
  calls: readonly PricedSummary[],
  filter: StatsFilter,
  [from, to]: Span,
) {
  const { machine, model, effort } = filter.only;
  return calls.filter(
    (c) =>
      c.at >= from &&
      c.at < to &&
      (!machine?.length || machine.includes(c.machine)) &&
      (!model?.length || model.includes(c.model)) &&
      (!effort?.length || effort.includes(c.effort)),
  );
}

export function summaryTotals(calls: readonly PricedSummary[]) {
  let input = 0,
    cacheRead = 0,
    cacheWrite = 0,
    output = 0,
    cost = 0;
  let missing = 0,
    priced = 0,
    failed = 0;
  for (const call of calls) {
    if (call.failed) failed++;
    if (!call.tokens) {
      missing++;
      continue;
    }
    input += call.tokens.input;
    cacheRead += call.tokens.cacheRead;
    cacheWrite += call.tokens.cacheWrite;
    output += call.tokens.output;
    if (call.cost !== null) {
      priced++;
      cost += call.cost;
    }
  }
  return {
    calls: calls.length,
    input,
    cacheRead,
    cacheWrite,
    output,
    tokens: input + cacheRead + cacheWrite + output,
    missing,
    failed,
    priced,
    cost: priced || !calls.length ? cost : null,
    perCall: priced ? cost / priced : null,
  };
}
