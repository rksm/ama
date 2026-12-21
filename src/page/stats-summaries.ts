// The dashboard's own costs stay separate from the costs of agent turns.
import { buckets, fmt, perBucket, type Span, unitFor } from "../view/stats.ts";
import {
  type PricedSummary,
  SUMMARY_TRIGGERS,
  SUMMARY_USES,
  summaryTotals,
} from "../view/stats-summaries.ts";
import { esc } from "./html.ts";
import { type Tooltip, timeChart } from "./stats-charts.ts";

// Individual summaries often cost fractions of a cent.
function usd(n: number | null) {
  if (n === null || n === 0 || n >= 0.1) return fmt.usd(n);
  return n < 0.00001 ? "<$0.00001" : `$${n.toFixed(5)}`;
}

export function summaryCost(t: ReturnType<typeof summaryTotals>) {
  return (t.priced && t.priced < t.calls ? "≥" : "") + usd(t.cost);
}

function line(label: string, rows: PricedSummary[], color = "") {
  const t = summaryTotals(rows);
  const number = (n: number) =>
    t.missing === t.calls
      ? "–"
      : (t.missing ? "≥" : "") + n.toLocaleString("en-US");
  const key = color ? `<i class="key" style="--c:${color}"></i>` : "";
  return `<tr><th scope="row">${key}${esc(label)}</th>
    <td>${t.calls.toLocaleString("en-US")}</td>
    <td>${number(t.input)}</td><td>${number(t.cacheRead)}</td><td>${number(t.cacheWrite)}</td><td>${number(t.output)}</td>
    <td>${number(t.tokens)}</td><td>${esc(summaryCost(t))}</td><td>${esc(usd(t.perCall))}</td></tr>`;
}

function section(title: string, lines: string[]) {
  return `<tbody><tr><th scope="col">${title}</th><th>Calls</th><th>Fresh in</th><th>Cache read</th><th>Cache write</th><th>Output</th><th>Tokens</th><th>Est. cost</th><th>Per call</th></tr>${lines.join("")}</tbody>`;
}

export function drawSummaries(
  detail: HTMLElement,
  calls: PricedSummary[],
  range: Span,
  first: number | undefined,
  tip: Tooltip,
  onBrush: (from: number, to: number) => void,
  signal: AbortSignal,
) {
  const since = first ? `First recorded call ${fmt.time(first)}.` : "";
  if (!calls.length) {
    detail.textContent = `No summary calls recorded for this selection. ${since}`;
    return;
  }
  const total = summaryTotals(calls);
  const unit = unitFor(range);
  const all = buckets(range, unit);
  const groups = [...Map.groupBy(calls, (c) => c.use)].map(([use, rows]) => ({
    label: SUMMARY_USES[use],
    color: `var(--s${Object.keys(SUMMARY_USES).indexOf(use) + 1})`,
    rows,
    values: perBucket(rows, all).map((bucket) =>
      total.priced ? summaryTotals(bucket).cost : bucket.length,
    ),
  }));
  const triggers = Map.groupBy(calls, (c) => SUMMARY_TRIGGERS[c.trigger]);
  const models = Map.groupBy(
    calls,
    (c) => `${c.model} · ${c.effort}${c.fast ? " · fast" : ""}`,
  );
  const byUse = groups.map((g) => line(g.label, g.rows, g.color));
  const table =
    section("By use", [...byUse, line("Total", calls)]) +
    section(
      "By trigger",
      [...triggers].map(([label, rows]) => line(label, rows)),
    ) +
    section(
      "By model",
      [...models].map(([label, rows]) => line(label, rows)),
    );
  const unpriced = new Set(
    calls.filter((c) => c.tokens && c.cost === null).map((c) => c.model),
  );
  const warnings = [
    total.failed ? `${total.failed} failed.` : "",
    total.missing ? `${total.missing} without token counts.` : "",
    unpriced.size
      ? `No price for ${[...unpriced].join(", ")}. Use Fetch prices below.`
      : "",
    total.priced < calls.length
      ? "Estimates and averages include only priced calls."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const chart = `${total.priced ? "Estimated cost" : "Calls"} per ${unit}`;
  detail.innerHTML = `<div class="summary-note">One call can cover progress and workers together. Each breakdown counts it once. ${esc(since)}</div>
    ${warnings ? `<div class="summary-note">${esc(warnings)}</div>` : ""}
    <table class="summary-costs" aria-label="Dashboard summary usage">${table}</table>
    <div class="legend">${chart} by use · Drag over the chart to pick a span.</div>
    <div class="time"></div>
    <div class="summary-note">This dashboard only. Range, machine, model and effort filters apply. Estimates use current model prices without a fast mode surcharge.</div>`;
  timeChart(
    detail.querySelector(".time") as HTMLElement,
    all,
    groups,
    {
      format: total.priced ? usd : fmt.num,
      height: 150,
      name: chart,
      tip,
      onBrush,
    },
    signal,
  );
}
