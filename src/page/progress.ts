// Each conversation window keeps its own position in the history. The
// underlying request is shared across windows by the conversation buffer.
import type { ProgressEntry } from "../view/meta.ts";
import { when } from "../view/view.ts";
import { workerSource } from "./agent-links.ts";
import { clock } from "./blocks.ts";
import { esc } from "./html.ts";
import { sequencePending } from "./keyboard.ts";
import { keyName } from "./keys.ts";

function row(entry: ProgressEntry): string {
  const { at, text, block, worker } = entry;
  const time = `<time title="${esc(when(at))}">${clock(at)}</time>`;
  const headline = `<span class="headline" title="${esc(text)}">${esc(text)}</span>`;
  if (!worker)
    return `<button type="button" class="milestone" data-block="${esc(block)}">${time}${headline}</button>`;
  const { name, href } = workerSource({ worker, block });
  const link = `<a href="${esc(href)}" data-agent="${esc(name)}" title="${esc(worker)} · ${esc(text)}" aria-label="Open report from ${esc(worker)}">↗</a>`;
  return `<div class="milestone">${time}${headline}<span class="sources">${link}</span></div>`;
}

function outline(items: ProgressEntry[], expanded: Set<string>) {
  const recent = 8;
  const lines: string[] = [];
  for (const item of items) {
    if (lines.length === recent) {
      const open = expanded.has("older");
      lines.push(
        `<button type="button" data-expand="older" aria-expanded="${open}">Earlier progress (${items.length - recent})</button>`,
      );
      if (!open) break;
    }
    lines.push(row(item));
  }
  return lines.join("");
}

// Identify a report by its source, since a new summary can insert rows
// before it. The newest source also appears on the folded headline.
export interface ProgressPlace {
  source: string;
  report: boolean;
  expanded: string[];
  y: number;
  prompt: boolean;
}

const source = (node: HTMLElement) =>
  node.dataset.block ?? node.dataset.agent ?? node.dataset.expand;

export function progressList(
  history: HTMLDetailsElement,
  follow: (place: ProgressPlace, block?: string) => void,
) {
  const summary = history.querySelector("summary");
  const list = history.querySelector("#milestones") as HTMLElement;
  const targets = () => [
    ...list.querySelectorAll<HTMLElement>(
      "[data-block], a, [data-expand=older]",
    ),
  ];
  const expanded = new Set<string>();
  let from: HTMLElement | null = null;
  let returning: ProgressPlace | undefined;
  let items: ProgressEntry[] = [];

  function close() {
    history.open = false;
    if (history.contains(document.activeElement))
      (document.activeElement as HTMLElement).blur();
    from?.focus({ preventScroll: true });
    from = null;
  }

  function place(target: HTMLElement): ProgressPlace {
    return {
      source: source(target) ?? "",
      report: !!target.closest(".reports"),
      expanded: [...expanded],
      y: target.getBoundingClientRect().top - list.getBoundingClientRect().top,
      prompt: !!from?.closest("#dock"),
    };
  }

  function render(selected: HTMLElement | null) {
    const at =
      returning ??
      (selected && history.contains(selected) ? place(selected) : undefined);
    returning = undefined;
    list.innerHTML = outline(items, expanded);
    if (!at) return;
    const rows = targets();
    const saved = rows.find(
      (r) => source(r) === at.source && !!r.closest(".reports") === at.report,
    );
    if (!saved) return rows[0]?.focus();
    saved.focus({ preventScroll: true });
    list.scrollTop +=
      saved.getBoundingClientRect().top -
      list.getBoundingClientRect().top -
      at.y;
  }

  function fold(target: HTMLElement, all = false) {
    const group = target.closest<HTMLElement>("[data-outcome]");
    const key = group?.dataset.outcome ?? target.dataset.expand;
    if (all) expanded.clear();
    else if (!key) return;
    else if (!expanded.delete(key)) expanded.add(key);
    render(group?.querySelector("[data-block], a") ?? target);
  }

  history.addEventListener("keydown", (event) => {
    if (!history.open || sequencePending()) return;
    const key = keyName(event);
    const current = event.target as HTMLElement;
    const rows = targets();
    const at = rows.indexOf(current);
    let next = at;
    if (key === "q" || key === "C-g" || key === "ESC") close();
    else if (key === "TAB" || key === "S-TAB") fold(current, key === "S-TAB");
    else if (key === "n" || key === "↓" || key === "C-n") next++;
    else if (key === "p" || key === "↑" || key === "C-p") next--;
    else if (key === "M-<" || key === "Home") next = 0;
    else if (key === "M->" || key === "End") next = rows.length - 1;
    else return;
    event.preventDefault();
    if (next !== at)
      rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
  });
  list.addEventListener("click", (event) => {
    const target = (event.target as Element).closest<HTMLElement>("button, a");
    if (
      !target ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (target.dataset.expand) return fold(target);
    follow(place(target), target.dataset.block);
  });

  return {
    toggle() {
      if (history.open) return close();
      from =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      history.open = true;
      summary?.focus({ preventScroll: true });
    },
    restore(saved: ProgressPlace, prompt: HTMLElement | null) {
      if (!Array.isArray(saved.expanded) || !Number.isFinite(saved.y)) return;
      for (const key of saved.expanded) expanded.add(key);
      returning = saved;
      from = saved.prompt ? prompt : null;
      history.open = true;
    },
    render(entries: ProgressEntry[]) {
      items = entries;
      render(document.activeElement as HTMLElement | null);
    },
  };
}
