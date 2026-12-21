// The HTML pieces that the overview and the page of closed agents share, and
// texts that the conversation page shares too.
// Text from a record, a transcript, or a summary goes in through esc or fmt.

import type { Link } from "../ai/summary.ts";
import type { AgentView, Cleanup } from "../server/state.ts";
import {
  isUnread,
  STATUS,
  type Status,
  stateLabel,
  webLinks,
} from "../view/view.ts";

export const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );

/** Escapes text and shows `backticks` as code, as the one-off page did. */
export const fmt = (s: string) =>
  esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

export function badge(status: Status): string {
  return `<span class="badge s-${status}">${STATUS[status].label}</span>`;
}

/** The tooltip of the state "unread" on the overview and the conversation page. */
export const UNREAD_TITLE =
  "The agent finished a turn that nobody has read since. Its conversation page marks it read.";

/** The tooltip of a pending close-and-cleanup's tag, on the overview and the conversation page. */
export const CLEANUP_TITLE = "The agent closes once its cleanup is done";

/** The text of a pending close-and-cleanup's tag. */
export function cleanupLabel(cleanup: Cleanup): string {
  return cleanup.checking ? "checking cleanup" : "cleaning up";
}

/** An unread agent's blue dot, before its name or a count of unread agents. */
export const UNREAD_DOT = `<span class="unread-dot" aria-hidden="true"></span>`;

/** The tag of the agent's state. An unread agent's tag stands out. */
export function stateTag(agent: AgentView): string {
  const unread = isUnread(agent);
  return `<span class="tag${unread ? " unread" : ""}" title="${unread ? UNREAD_TITLE : "The agent's state"}">${esc(stateLabel(agent.record.status, unread))}</span>`;
}

/** The mark next to a status that Robert set by hand. */
export function setByHand(title: string): string {
  return `<span class="tag" title="${esc(title)}">set by hand</span>`;
}

/**
 * A summary's "State and next step": the next step, its web links, the line
 * `ran` that says when the summary ran, and the outdated mark.
 */
export function noteHtml(
  next: string,
  links: Link[],
  ran: string,
  outdated: boolean,
): string {
  const shown = webLinks(links)
    .map(
      (l) =>
        `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`,
    )
    // The space lets a long list of links wrap between links.
    .join(" ");
  const mark = outdated
    ? `<span class="tag" title="The agent did something after this summary.">outdated</span>`
    : "";
  return `${fmt(next || "—")}${shown ? `<div class="links">${shown}</div>` : ""}<div class="ran">${esc(ran)}${mark}</div>`;
}

// Line icons drawn in the text color, so they follow the theme. style.css sizes and strokes them.
export const ICONS = {
  refresh: `<path d="M20 12a8 8 0 1 1-2.34-5.66L20 9"/><path d="M20 4v5h-5"/>`,
  prompt: `<path d="M4 5h16v11H9l-5 4z"/>`,
  close: `<path d="M6 6l12 12M18 6 6 18"/>`,
  // Ends a process, unlike the X, which only hides something.
  power: `<path d="M12 3v8"/><path d="M6.34 6.34a8 8 0 1 0 11.32 0"/>`,
  // A bell with a slash: silences agents until they do something.
  silence: `<path d="M8.7 3A6 6 0 0 1 18 8c0 2 .2 3.6.6 5"/><path d="M17 17H3s3-2 3-9c0-.6.1-1.2.3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/>`,
  // A play triangle: starts a closed agent's session again.
  resume: `<path d="M8 5v14l11-7z"/>`,
  // Starts something new, such as an agent in a new tab.
  plus: `<path d="M12 5v14M5 12h14"/>`,
  // Two sheets: copies something.
  copy: `<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>`,
  // An arrow up: sends a prompt.
  send: `<path d="M12 19V5M5 12l7-7 7 7"/>`,
  // Copilot's accept button: an arrow to a bar, as the Tab key shows.
  accept: `<path d="M4 12h12M11 7l5 5-5 5"/><path d="M20 5v14"/>`,
  paperclip: `<path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6L15 6.6"/>`,
  // A check mark: the prompt went out.
  check: `<path d="M5 12l5 5L20 7"/>`,
  // A clock: an agent's wait (BRIEF.org, "Agent waits").
  clock: `<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>`,
  // A spark: a model writes something.
  spark: `<path d="M12 3c.6 4.6 3.9 8.1 9 9-5.1.9-8.4 4.4-9 9-.6-4.6-3.9-8.1-9-9 5.1-.9 8.4-4.4 9-9z"/>`,
  // A square, as on a media player: stops the agent's turn.
  stop: `<rect x="7" y="7" width="10" height="10" rx="1" fill="currentColor"/>`,
  // A shell prompt: opens the list of commands, as M-x does.
  commands: `<path d="m5 7 5 5-5 5"/><path d="M12 17h7"/>`,
  // Chevrons pointing outward/inward: expand or collapse all folds.
  expand: `<path d="m7 9 5-5 5 5"/><path d="m7 15 5 5 5-5"/>`,
  collapse: `<path d="m7 4 5 5 5-5"/><path d="m7 20 5-5 5 5"/>`,
};

/**
 * Copilot's accept button (copilot.ts) of a text editor. It shows while a
 * suggestion does, and only on a touch screen, whose keyboard has no →
 * (style.css).
 */
export const ACCEPT_BUTTON = `<button type="button" class="icon accept" title="Accept the suggestion" aria-label="Accept the suggestion" hidden><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.accept}</svg></button>`;

/** A button that shows only an icon. Its label is both the tooltip and the name for screen readers. */
export function iconButton(
  icon: keyof typeof ICONS,
  label: string,
  attrs: string,
): string {
  return `<button type="button" class="icon" title="${esc(label)}" aria-label="${esc(label)}" ${attrs}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon]}</svg></button>`;
}

/**
 * An agent's work text as the link to its conversation page. The link fills
 * the cell's width, so a click on the work opens the page. It is a real link,
 * so a middle click opens a new tab. A cut text's link has the full text as
 * its title.
 */
export function workLink(
  href: string,
  content: string,
  attrs = "",
  title = "Open the conversation",
): string {
  return `<a class="work" href="${esc(href)}" title="${esc(title)}" ${attrs}>${content}</a>`;
}

// A few hues that read as different colors in the light and the dark theme.
const LABEL_HUES = [0, 28, 80, 145, 185, 215, 265, 320];

/**
 * A label's chip. A hash of the name picks the hue, so a label has the same
 * color on every page and needs no setup. style.css makes the colors from
 * the hue.
 */
export function labelChip(name: string, fromAi = false): string {
  return fromAi
    ? `<span class="label-chip ai" style="${labelHue(name)}" title="The AI summary gave this label">${esc(name)}</span>`
    : `<span class="label-chip" style="${labelHue(name)}">${esc(name)}</span>`;
}

/** The style that gives an element with the class label-chip the label's hue. */
export function labelHue(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `--hue: ${LABEL_HUES[hash % LABEL_HUES.length]}`;
}

/**
 * Points the ID references of a buffer's markup, aria-labelledby and
 * popovertarget, at the elements of those IDs inside the buffer's root.
 * Two buffers of one page hold the same IDs in one document (frame.ts), and
 * the browser would resolve an ID to the first buffer's element.
 */
export function bindReferences(root: HTMLElement): void {
  const inRoot = (id: string) => root.querySelector(`#${CSS.escape(id)}`);
  for (const el of root.querySelectorAll("[aria-labelledby]")) {
    const ids = el.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
    el.ariaLabelledByElements = ids
      .map(inRoot)
      .filter((label) => label !== null);
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>(
    "button[popovertarget]",
  ))
    button.popoverTargetElement = inRoot(
      button.getAttribute("popovertarget") ?? "",
    );
}
