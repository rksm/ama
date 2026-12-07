// The stats page's charts: a measure over time, rows of bars, a tiny chart
// for a table cell, and the tooltip that they share. Plain SVG and HTML.
// Text wears the text colors, and only marks wear a series' color.

import { type Bucket, fmt } from "../view/stats.ts";
import { esc } from "./html.ts";

/** A series of a time chart: its name, its color, and a value per bucket. */
export interface ChartGroup {
  label: string;
  color: string;
  values: (number | null)[];
  /** Fill the area under the line (for line charts). */
  area?: boolean;
  /** A dashed line (for line charts), such as what was possible. */
  dash?: boolean;
}

/** A row of a tooltip: a value, the name of what it counts, and the color of its mark. */
export interface TipRow {
  name: string;
  value: string;
  color?: string;
}

/**
 * The tooltip of a view. It hangs in the view's root, and its place counts
 * from the window, which holds a page's fixed overlays (style.css, .window).
 */
export function tooltip(root: HTMLElement) {
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  root.append(tip);
  return {
    show(event: PointerEvent, head: string, rows: readonly TipRow[]): void {
      const title = document.createElement("div");
      title.className = "head";
      title.textContent = head;
      tip.replaceChildren(
        title,
        ...rows.map((r) => {
          const row = document.createElement("div");
          row.className = "row";
          if (r.color) {
            const key = document.createElement("i");
            key.className = "key stroke";
            key.style.setProperty("--c", r.color);
            row.append(key);
          }
          const name = document.createElement("span");
          name.className = "of";
          name.textContent = r.name;
          const value = document.createElement("b");
          value.textContent = r.value;
          row.append(name, value);
          return row;
        }),
      );
      tip.hidden = false;
      const box = (root.closest(".window") ?? root).getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      const { offsetWidth: w, offsetHeight: h } = tip;
      tip.style.left = `${Math.max(4, Math.min(box.width - w - 4, x + 14))}px`;
      tip.style.top = `${Math.max(4, y + 16 + h > box.height ? y - h - 10 : y + 16)}px`;
    },
    hide(): void {
      tip.hidden = true;
    },
  };
}
export type Tooltip = ReturnType<typeof tooltip>;

/** The round number at or above `v` that an axis ends on. */
function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * power).find((x) => x >= v) ?? v;
}

/** The ends of an axis of seconds: round times. */
const SPANS = [
  10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 14400, 28800, 86400, 172800,
];

interface TimeChartOptions {
  /** The values' format. With `fmt.span`, the axis ends on a round time. */
  format: (n: number | null) => string;
  height: number;
  /** Lines, for a measure whose values do not add up. Else stacked columns. */
  lines?: boolean;
  /** The value axis and its grid lines. */
  axis?: boolean;
  /** The chart's name for a screen reader. */
  name: string;
  tip?: Tooltip;
  /** Custom tooltip rows for bucket `i`, replacing the default per-series list. */
  tipRows?: (i: number) => TipRow[];
  /** A drag over the chart picked the span from the first bucket to the last. */
  onBrush?: (from: number, to: number) => void;
  /** A dashed line at a moment, in ms, with its label, drawn when the buckets hold it. */
  marker?: { at: number; label: string };
}

/**
 * Draws a measure over the buckets into `el`. The pointer finds the bucket,
 * and the tooltip then lists every series there.
 */
export function timeChart(
  el: HTMLElement,
  buckets: readonly Bucket[],
  groups: readonly ChartGroup[],
  options: TimeChartOptions,
  signal: AbortSignal,
): void {
  const { format, lines = false, axis = true } = options;
  const W = el.clientWidth || 600;
  const H = options.height;
  const n = buckets.length;
  const totals = buckets.map((_, i) =>
    lines
      ? Math.max(...groups.map((g) => g.values[i] ?? 0))
      : groups.reduce((sum, g) => sum + (g.values[i] ?? 0), 0),
  );
  const top = Math.max(...totals, 0);
  const spans = format === fmt.span;
  const max = spans
    ? (SPANS.find((x) => x >= top) ?? niceMax(top))
    : niceMax(top);
  const tick = (v: number) =>
    spans ? fmt.short(v).replace(/ 00[sm]$/, "") : format(v);
  const left = axis ? Math.max(40, tick(max).length * 7 + 14) : 0;
  const bottom = 18;
  const head = 6;
  const band = (W - left) / Math.max(1, n);
  const plot = H - head - bottom;
  const y = (v: number) => head + plot - (v / max) * plot;
  let svg = "";
  if (axis) {
    for (const part of [0, 0.5, 1]) {
      const at = y(max * part);
      svg += `<line class="grid" x1="${left}" x2="${W}" y1="${at}" y2="${at}"/><text x="${left - 6}" y="${at + 4}" text-anchor="end">${esc(tick(max * part))}</text>`;
    }
  }
  svg += buckets
    .map(
      (_, i) =>
        `<rect class="band" x="${left + i * band}" y="0" width="${band}" height="${H - bottom}"/>`,
    )
    .join("");
  if (lines) {
    const baseY = y(0).toFixed(1);
    for (const g of groups) {
      let path = "";
      let areas = "";
      let seg = "";
      let segStart = "";
      let segEnd = "";
      let segCount = 0;
      let dots = "";
      let pen = false;
      const flushArea = () => {
        if (g.area && segCount > 1) {
          areas += `<path class="area" d="M${segStart} ${baseY}L${seg}L${segEnd} ${baseY}Z" fill="${g.color}" pointer-events="none"/>`;
        }
        seg = "";
        segStart = "";
        segEnd = "";
        segCount = 0;
      };
      g.values.forEach((v, i) => {
        if (v === null) {
          pen = false;
          flushArea();
          return;
        }
        const x = (left + (i + 0.5) * band).toFixed(1);
        const at = y(Math.min(v, max)).toFixed(1);
        path += `${pen ? "L" : "M"}${x} ${at}`;
        if (!segCount) segStart = x;
        seg += `${segCount ? "L" : ""}${x} ${at}`;
        segEnd = x;
        segCount++;
        pen = true;
        if (n <= 45)
          dots += `<circle class="dot" cx="${x}" cy="${at}" r="${n <= 20 ? 4 : 3}" fill="${g.color}"/>`;
      });
      flushArea();
      svg += `${areas}<path class="line${g.dash ? " dash" : ""}" d="${path}" stroke="${g.color}"/>${g.dash ? "" : dots}`;
    }
  } else {
    const w = Math.max(1, Math.min(24, band - (band > 6 ? 2 : 0.5)));
    buckets.forEach((_, i) => {
      const x = left + i * band + (band - w) / 2;
      const live = groups.filter((g) => (g.values[i] ?? 0) > 0);
      let base = 0;
      live.forEach((g, at) => {
        const v = g.values[i] ?? 0;
        // A gap of the surface parts the segments, and only the top one is round.
        const gap = at > 0 && y(base) - y(base + v) > 3 ? 2 : 0;
        const y0 = y(base) - gap;
        const y1 = y(base + v);
        const r = at === live.length - 1 ? Math.min(4, w / 2, y0 - y1) : 0;
        if (y0 - y1 > 0.2)
          svg += `<path d="M${x} ${y0}V${y1 + r}q0 ${-r} ${r} ${-r}H${x + w - r}q${r} 0 ${r} ${r}V${y0}Z" fill="${g.color}" pointer-events="none"/>`;
        base += v;
      });
    });
  }
  // The ticks that start a month or a day come first, and the plain ones fill the room between them.
  const xs = buckets.map((_, i) => left + (i + 0.5) * band);
  const every = Math.ceil(n / Math.max(1, Math.floor((W - left) / 34)));
  const leads: number[] = [];
  buckets.forEach((b, i) => {
    const last = leads.at(-1);
    if (b.lead && (last === undefined || (xs[i] ?? 0) - (xs[last] ?? 0) > 60))
      leads.push(i);
  });
  buckets.forEach((b, i) => {
    const x = xs[i] ?? 0;
    if (leads.includes(i))
      svg += `<text class="lead" x="${x}" y="${H - 4}" text-anchor="middle">${esc(b.lead ?? "")}</text>`;
    else if (
      i % every === 0 &&
      leads.every((l) => Math.abs((xs[l] ?? 0) - x) > 30)
    )
      svg += `<text x="${x}" y="${H - 4}" text-anchor="middle">${esc(b.tick)}</text>`;
  });
  const marked = options.marker;
  const markIndex = marked
    ? buckets.findIndex((b) => b.from <= marked.at && marked.at < b.to)
    : -1;
  const bucket = buckets[markIndex];
  if (marked && bucket) {
    const x = (
      left +
      (markIndex + (marked.at - bucket.from) / (bucket.to - bucket.from)) * band
    ).toFixed(1);
    svg += `<line class="marker" x1="${x}" x2="${x}" y1="${head}" y2="${H - bottom}"/><text class="marker" x="${Number(x) - 4}" y="${head + 10}" text-anchor="end">${esc(marked.label)}</text>`;
  }
  svg += `<rect class="brush" y="0" height="${H - bottom}" width="0"/>`;
  el.innerHTML = `<svg class="chart" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(options.name)}">${svg}</svg>`;

  const root = el.firstElementChild as SVGSVGElement;
  const brush = root.querySelector(".brush");
  const bands = [...root.querySelectorAll(".band")];
  const indexOf = (event: PointerEvent) =>
    Math.max(
      0,
      Math.min(
        n - 1,
        Math.floor(
          (event.clientX - root.getBoundingClientRect().left - left) / band,
        ),
      ),
    );
  let from: number | null = null;
  let hover = -1;
  const setHover = (i: number) => {
    bands[hover]?.classList.remove("hover");
    hover = i;
    bands[i]?.classList.add("hover");
  };
  root.addEventListener(
    "pointermove",
    (event) => {
      const i = indexOf(event);
      if (from !== null) {
        const a = Math.min(from, i);
        brush?.setAttribute("x", String(left + a * band));
        brush?.setAttribute("width", String((Math.abs(from - i) + 1) * band));
      }
      setHover(i);
      const rows = options.tipRows
        ? options.tipRows(i)
        : (() => {
            const list = groups
              .filter((g) => {
                const v = g.values[i];
                return (
                  v !== null &&
                  v !== undefined &&
                  (groups.length === 1 || v !== 0)
                );
              })
              .map((g) => ({
                name: g.label,
                value: format(g.values[i] ?? null),
                ...(groups.length > 1 && { color: g.color }),
              }));
            if (!lines && groups.length > 1)
              list.push({ name: "total", value: format(totals[i] ?? 0) });
            return list;
          })();
      options.tip?.show(
        event,
        buckets[i]?.label ?? "",
        rows.length ? rows : [{ name: "nothing", value: "" }],
      );
    },
    { signal },
  );
  root.addEventListener(
    "pointerleave",
    () => {
      options.tip?.hide();
      setHover(-1);
    },
    { signal },
  );
  const { onBrush } = options;
  if (!onBrush) return;
  root.classList.add("brushes");
  root.addEventListener(
    "pointerdown",
    (event) => {
      from = indexOf(event);
      root.setPointerCapture(event.pointerId);
    },
    { signal },
  );
  root.addEventListener(
    "pointerup",
    (event) => {
      if (from === null) return;
      const to = indexOf(event);
      const [a, b] = [Math.min(from, to), Math.max(from, to)];
      from = null;
      brush?.setAttribute("width", "0");
      // A click picks nothing: only a drag over more than one bucket does.
      const first = buckets[a];
      const last = buckets[b];
      if (a !== b && first && last) onBrush(first.from, last.to);
    },
    { signal },
  );
}

/** A row of `bars`: its name, its value, and whether a filter leaves it out. */
export interface BarRow {
  key: string;
  label: string;
  value: number | null;
  color?: string;
  off?: boolean;
}

/** Rows of a name, a thin bar, and a value, as buttons that call `pick` with the row's key. */
export function barsHtml(
  rows: readonly BarRow[],
  format: (n: number | null) => string,
): string {
  const max = Math.max(...rows.map((r) => r.value ?? 0), 1e-9);
  return rows
    .map(
      (r) =>
        `<button type="button" class="bar-row${r.off ? " off" : ""}" data-pick="${esc(r.key)}" aria-pressed="${!r.off}" title="${esc(r.label)}"><span class="name">${esc(r.label)}</span><span class="track"><i style="width:${(((r.value ?? 0) / max) * 100).toFixed(1)}%${r.color ? `;--c:${r.color}` : ""}"></i></span><span class="val">${esc(format(r.value))}</span></button>`,
    )
    .join("");
}

/** A tiny chart for a table cell: columns for a measure that adds up, a line for the others. */
export function spark(
  values: readonly (number | null)[],
  line: boolean,
  color = "var(--mark)",
  overlay?: {
    values: readonly (number | null)[];
    color: string;
    dash?: boolean;
  },
): string {
  const w = 300;
  const h = 20;
  const max = Math.max(
    ...values.map((v) => v ?? 0),
    ...(overlay ? overlay.values.map((v) => v ?? 0) : []),
    1e-9,
  );
  const band = w / Math.max(1, values.length);
  const linePath = (xs: readonly (number | null)[]) => {
    let path = "";
    let pen = false;
    xs.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      path += `${pen ? "L" : "M"}${((i + 0.5) * band).toFixed(1)} ${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`;
      pen = true;
    });
    return path;
  };
  let body = "";
  if (line) {
    body = `<path d="${linePath(values)}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
    if (overlay) {
      body += `<path d="${linePath(overlay.values)}" fill="none" stroke="${overlay.color}" stroke-width="${overlay.dash ? 1 : 1.5}"${overlay.dash ? ' stroke-dasharray="3 2"' : ""} stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
    }
  } else {
    body = values
      .map((v, i) => {
        const height = v ? Math.max(1, (v / max) * h) : 0;
        return `<rect x="${(i * band).toFixed(1)}" y="${(h - height).toFixed(1)}" width="${Math.max(1, band - (band > 3 ? 1 : 0)).toFixed(1)}" height="${height.toFixed(1)}" fill="${color}"/>`;
      })
      .join("");
  }
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${body}</svg>`;
}
