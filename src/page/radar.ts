// The radar of the conversation page (BRIEF.org, "Agent conversation
// page"): a strip at the right edge of the view with one row per prompt of
// the whole conversation, from its outline (GET outline,
// src/conversation/outline.ts), also where the page did not load it yet. A
// row's bar is as long as its turn is large, on a log scale, and its color
// says whose the prompt is. A box marks the part in view, and hatching the
// rows that the page did not load. A hover shows the prompt in a card, and
// a click goes to it, as conversation.ts's jump does.

import type { Entry } from "../conversation/entries.ts";
import type { Outline } from "../server/conversation.ts";
import { type PromptWho, promptLine } from "../view/prompt.ts";
import { clock, keyOf, size } from "./blocks.ts";

/** A prompt of the conversation, as a row of the radar. */
export type RadarRow = {
  /** The key of the prompt's block. */
  key: string;
  at: number;
  who: PromptWho;
  text: string;
  time: string | null;
  /** The bytes of its turn: up to the next prompt, or the conversation's end. */
  size: number;
  /** The page holds its block. */
  loaded: boolean;
};

type Prompt = Extract<Entry, { kind: "prompt" }>;

/**
 * The rows: the outline's prompts, and after its end the loaded prompts,
 * which came live since. The outline's `n` of a prompt whose line starts a
 * rewind is one less than its block's (outline.ts), so a loaded prompt there
 * gives the row its key. Without an outline, as from a machine whose ama
 * lacks it, the loaded prompts alone. `end` is where the conversation ends.
 */
export function radarRows(
  outline: Outline | null,
  prompts: Prompt[],
  end: number,
): RadarRow[] {
  const byKey = new Map(prompts.map((e) => [keyOf(e), e]));
  const after = outline?.end ?? 0;
  const rows = [
    ...(outline?.prompts ?? []).map((p) => {
      const block =
        byKey.get(`${p.at} ${p.n}`) ?? byKey.get(`${p.at} ${p.n + 1}`);
      return { ...p, key: block ? keyOf(block) : `${p.at} ${p.n}` };
    }),
    ...prompts
      .filter((e) => e.at >= after)
      .map((e) => ({
        key: keyOf(e),
        at: e.at,
        ...promptLine(e.text.trim()),
        time: e.time,
      })),
  ];
  return rows.map((row, i) => ({
    ...row,
    size: Math.max(0, (rows[i + 1]?.at ?? end) - row.at),
    loaded: byKey.has(row.key),
  }));
}

/** The radar of a view. */
export type Radar = {
  /** Shows the rows, after a render. */
  show(rows: RadarRow[]): void;
  /** Places the radar and its box of the view anew, after a scroll or a change of size. */
  follow(): void;
};

/** A drawn row's least height: more rows than the rail holds so share one. */
const LEAST_ROW = 3;
/** A row's most height. */
const MOST_ROW = 12;
/** The turn sizes that the bars' length spans, on a log scale. */
const SMALL = Math.log(2e3);
const LARGE = Math.log(2e7);
/** How a group of rows that share a drawn row takes its color: the first who here that one of them has. */
const WHO_ORDER: PromptWho[] = ["you", "agents", "agent", "wait", "ama"];

/**
 * Mounts the radar in `node`, which conversation.css places fixed in the
 * window. It sits beside the view's scrollbar, between the head and the
 * dock. `blockOf` finds the node of a loaded block, and `jump` goes to a
 * row's prompt.
 */
export function mountRadar(options: {
  node: HTMLElement;
  view: HTMLElement;
  head: HTMLElement;
  dock: HTMLElement;
  blockOf: (key: string) => HTMLElement | undefined;
  jump: (row: RadarRow) => void;
  signal: AbortSignal;
}): Radar {
  const { node, view, head, dock, blockOf, jump, signal } = options;
  const bars = document.createElement("div");
  bars.className = "bars";
  const box = document.createElement("div");
  box.className = "in-view";
  const hot = document.createElement("div");
  hot.className = "hot";
  hot.hidden = true;
  const card = document.createElement("div");
  card.className = "radar-card";
  card.hidden = true;
  node.replaceChildren(bars, hot, box, card);

  let rows: RadarRow[] = [];
  /** How the rows look: whose, loaded, and how long their bars are. */
  let looks = "";
  /** What the bars show: the rows' looks and how many drawn rows hold them. */
  let drawn = "";
  /** The row that the pointer is on. */
  let hovered: number | null = null;

  function show(next: RadarRow[]): void {
    rows = next;
    looks = rows
      .map(
        (r) => `${r.who}${r.loaded ? "" : "-"}${Math.round(lengthOf(r) * 20)}`,
      )
      .join(" ");
    // A conversation of one prompt needs no radar.
    node.hidden = rows.length < 2;
    if (hovered !== null && hovered >= rows.length) hovered = null;
    follow();
  }

  function follow(): void {
    if (node.hidden || signal.aborted) return;
    const win = (view.closest(".window") ?? view).getBoundingClientRect();
    const area = view.getBoundingClientRect();
    const narrow = view.classList.contains("narrow");
    const top = head.getBoundingClientRect().bottom + 8;
    const bottom =
      (dock.hidden ? area.bottom : dock.getBoundingClientRect().top) - 8;
    const scrollbar = view.offsetWidth - view.clientWidth;
    const rail = Math.max(0, bottom - top);
    const height = Math.min(MOST_ROW * rows.length, rail);
    node.style.top = `${top - win.top}px`;
    node.style.right = `${win.right - area.right + scrollbar + (narrow ? 2 : 4)}px`;
    node.style.height = `${height}px`;
    draw(Math.min(rows.length, Math.floor(height / LEAST_ROW)));
    const from = placeOf(top);
    const to = placeOf(bottom);
    const unit = height / rows.length;
    box.style.top = `${from * unit}px`;
    box.style.height = `${Math.max(4, (to - from) * unit)}px`;
    if (hovered !== null) showCard(hovered);
  }

  /**
   * Draws `count` rows of bars. More prompts than that share drawn rows: a
   * shared row's bar is as long as its longest turn, it takes the color of
   * its first who in WHO_ORDER, and it shows hatched when one of its rows
   * did not load.
   */
  function draw(count: number): void {
    const now = `${count} ${looks}`;
    if (now === drawn) return;
    drawn = now;
    const groups = Array.from({ length: count }, (_, i) =>
      rows.slice(
        Math.floor((i * rows.length) / count),
        Math.floor(((i + 1) * rows.length) / count),
      ),
    );
    bars.replaceChildren(
      ...groups.map((group, i) => {
        const row = document.createElement("div");
        row.className = "row";
        row.classList.toggle(
          "unloaded",
          group.some((r) => !r.loaded),
        );
        row.style.top = `${(i / count) * 100}%`;
        row.style.height = `${100 / count}%`;
        const bar = document.createElement("div");
        const who = WHO_ORDER.find((w) => group.some((r) => r.who === w));
        bar.className = `bar ${who ?? "you"}`;
        const length = Math.max(...group.map(lengthOf));
        bar.style.width = `calc(3px + (100% - 3px) * ${length.toFixed(3)})`;
        row.append(bar);
        return row;
      }),
    );
  }

  /**
   * Where the view's line `y` stands among the rows, as a row's index and
   * the part of its turn above the line. Between two loaded prompts, the
   * line's place between their blocks tells the part, also across the rows
   * of a gap. Before the first loaded prompt, the start of the entries is
   * the start of the rows before it, and after the last one, the end of the
   * entries is the end of its turn, or of the rows after it.
   */
  function placeOf(y: number): number {
    const entries = view.querySelector("#entries")?.getBoundingClientRect();
    const part = (from: number, to: number) =>
      to <= from ? 1 : Math.max(0, Math.min(1, (y - from) / (to - from)));
    let last = -1;
    let lastTop = 0;
    for (const [i, row] of rows.entries()) {
      if (!row.loaded) continue;
      const block = blockOf(row.key);
      // A block that does not show, as in a folded rewind, has no place.
      if (!block || block.getClientRects().length === 0) continue;
      const top = block.getBoundingClientRect().top;
      if (top > y)
        return last === -1
          ? i * part(entries?.top ?? top, top)
          : last + (i - last) * part(lastTop, top);
      last = i;
      lastTop = top;
    }
    if (last === -1) return 0;
    return last + (rows.length - last) * part(lastTop, entries?.bottom ?? y);
  }

  /** The card of row `i`, beside the radar at the row's height. */
  function showCard(i: number): void {
    const row = rows[i];
    if (!row) return;
    const unit = node.offsetHeight / rows.length;
    hot.hidden = false;
    hot.style.top = `${i * unit}px`;
    hot.style.height = `${Math.max(2, unit)}px`;
    const ms = row.time === null ? Number.NaN : Date.parse(row.time);
    const meta = document.createElement("div");
    meta.className = "meta";
    const who = document.createElement("b");
    who.className = `who ${row.who}`;
    who.textContent = row.who;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = `${i + 1}/${rows.length} · ${size(row.size)}`;
    meta.append(Number.isNaN(ms) ? "" : `${clock(ms)} `, who, count);
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = row.text;
    const parts: Node[] = [meta, text];
    if (!row.loaded) {
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.textContent = "Not loaded yet: a click loads it and goes there";
      parts.push(hint);
    }
    card.replaceChildren(...parts);
    card.hidden = false;
    const middle = (i + 0.5) * unit;
    const room = node.offsetHeight;
    card.style.top = `${Math.max(-8, Math.min(room - card.offsetHeight + 8, middle - card.offsetHeight / 2))}px`;
  }

  /** The row under the pointer's height `y`. */
  const rowAt = (y: number) => {
    const at = node.getBoundingClientRect();
    const i = Math.floor(((y - at.top) / Math.max(1, at.height)) * rows.length);
    return Math.max(0, Math.min(rows.length - 1, i));
  };
  node.addEventListener(
    "pointermove",
    (e) => {
      hovered = rowAt(e.clientY);
      showCard(hovered);
    },
    { signal },
  );
  node.addEventListener(
    "pointerleave",
    () => {
      hovered = null;
      hot.hidden = true;
      card.hidden = true;
    },
    { signal },
  );
  node.addEventListener(
    "click",
    (e) => {
      const row = rows[rowAt(e.clientY)];
      if (row) jump(row);
    },
    { signal },
  );

  return { show, follow };
}

/** A bar's length for a turn, from 0 to 1. */
function lengthOf(row: RadarRow): number {
  const log = Math.log(Math.max(Math.exp(SMALL), row.size));
  return Math.max(0, Math.min(1, (log - SMALL) / (LARGE - SMALL)));
}
