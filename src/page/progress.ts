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
  const { at, text, block } = entry;
  const time = `<time title="${esc(when(at))}">${clock(at)}</time>`;
  const headline = `<span class="headline" title="${esc(text)}">${esc(text)}</span>`;
  if (!("worker" in entry))
    return `<button type="button" class="milestone" data-block="${esc(block)}">${time}${headline}</button>`;

  const links = [entry, ...(entry.related ?? [])].map((item, index) => {
    const { name, href } = workerSource(item);
    const label = entry.related?.length ? `↗${index + 1}` : "↗";
    return `<a href="${esc(href)}" data-agent="${esc(name)}" title="${esc(item.worker)} · ${esc(item.text)}" aria-label="Open report from ${esc(item.worker)}">${label}</a>`;
  });
  return `<div class="milestone">${time}${headline}<span class="sources">${links.join("")}</span></div>`;
}

export function progressList(
  history: HTMLDetailsElement,
  jump: (block: string) => void,
) {
  const summary = history.querySelector("summary");
  const list = history.querySelector("#milestones") as HTMLElement;
  const targets = () => [...list.querySelectorAll<HTMLElement>("button, a")];
  let from: HTMLElement | null = null;

  function close() {
    history.open = false;
    if (history.contains(document.activeElement))
      (document.activeElement as HTMLElement).blur();
    from?.focus({ preventScroll: true });
    from = null;
  }

  history.addEventListener("keydown", (event) => {
    if (!history.open || sequencePending()) return;
    const key = keyName(event);
    const rows = targets();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    let next = at;
    if (key === "q" || key === "C-g" || key === "ESC") close();
    else if (key === "n" || key === "↓" || key === "C-n") next++;
    else if (key === "p" || key === "↑" || key === "C-p") next--;
    else if (key === "M-<" || key === "Home") next = 0;
    else if (key === "M->" || key === "End") next = rows.length - 1;
    else return;
    event.preventDefault();
    if (history.open)
      rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
  });
  list.addEventListener("click", (event) => {
    const block = (event.target as Element).closest("button")?.dataset.block;
    if (block) {
      close();
      jump(block);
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
    render(items: ProgressEntry[]) {
      const current = document.activeElement as HTMLElement | null;
      const key = current?.dataset.block ?? current?.dataset.agent;
      const focus = history.contains(current);
      list.innerHTML = items.map(row).join("");
      if (!focus) return;
      const rows = targets();
      const saved = rows.find(
        (r) => (r.dataset.block ?? r.dataset.agent) === key,
      );
      (saved ?? rows[0])?.focus();
    },
  };
}
