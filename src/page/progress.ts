// Each conversation window keeps its own position in the history. The
// underlying request is shared across windows by the conversation buffer.
import { type ProgressEntry, progressKey } from "../view/meta.ts";
import { when } from "../view/view.ts";
import { workerSource } from "./agent-links.ts";
import { clock } from "./blocks.ts";
import { esc } from "./html.ts";
import { sequencePending } from "./keyboard.ts";
import { keyName } from "./keys.ts";

function row(entry: ProgressEntry, title = entry.text): string {
  const { at, text, block } = entry;
  const time = `<time title="${esc(when(at))}">${clock(at)}</time>`;
  const headline = `<span class="headline" title="${esc(text)}">${esc(title)}</span>`;
  if (!("worker" in entry))
    return `<button type="button" class="milestone" data-block="${esc(block)}">${time}${headline}</button>`;

  const links = [entry, ...(entry.related ?? [])].map((item, index) => {
    const { name, href } = workerSource(item);
    const label = entry.related?.length ? `↗${index + 1}` : "↗";
    return `<a href="${esc(href)}" data-agent="${esc(name)}" title="${esc(item.worker)} · ${esc(item.text)}" aria-label="Open report from ${esc(item.worker)}">${label}</a>`;
  });
  return `<div class="milestone">${time}${headline}<span class="sources">${links.join("")}</span></div>`;
}

function outline(items: ProgressEntry[], expanded: Set<string>) {
  const groups = Map.groupBy(items, progressKey);
  const recent = 8;
  const lines: string[] = [];
  for (const [key, entries] of groups) {
    if (lines.length === recent) {
      const open = expanded.has("older");
      lines.push(
        `<button type="button" data-expand="older" aria-expanded="${open}">Earlier progress (${groups.size - recent})</button>`,
      );
      if (!open) break;
    }
    const first = entries[0];
    if (!first) continue;
    const latest = row(first, first.outcome?.title);
    if (entries.length === 1) {
      lines.push(latest);
      continue;
    }
    const open = expanded.has(key);
    lines.push(`<section data-outcome="${esc(key)}">
      <div class="outcome-line">${latest}<button type="button" data-expand="${esc(key)}" aria-expanded="${open}" aria-label="Show or hide ${entries.length} reports">${entries.length} reports</button></div>
      ${open ? `<div class="reports">${entries.map((item) => row(item)).join("")}</div>` : ""}
    </section>`);
  }
  return lines.join("");
}

export function progressList(
  history: HTMLDetailsElement,
  jump: (block: string) => void,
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
  let items: ProgressEntry[] = [];

  function close() {
    history.open = false;
    if (history.contains(document.activeElement))
      (document.activeElement as HTMLElement).blur();
    from?.focus({ preventScroll: true });
    from = null;
  }

  // Keep the selected source through an automatic refresh, even if a newer
  // report put a different outcome at the top.
  function render(selected: HTMLElement | null) {
    const id = (node: HTMLElement) =>
      node.dataset.block ?? node.dataset.agent ?? node.dataset.expand;
    const focus = history.contains(selected);
    const key = selected && id(selected);
    const report = selected?.closest(".reports");
    list.innerHTML = outline(items, expanded);
    if (!focus) return;
    const rows = targets();
    const saved = rows.find(
      (r) => id(r) === key && !!r.closest(".reports") === !!report,
    );
    (saved ?? rows[0])?.focus();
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
    const button = (event.target as Element).closest("button");
    if (button?.dataset.expand) return fold(button);
    if (button?.dataset.block) {
      close();
      jump(button.dataset.block);
    }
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
    render(entries: ProgressEntry[]) {
      items = entries;
      render(document.activeElement as HTMLElement | null);
    },
  };
}
