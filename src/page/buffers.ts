// The tab's buffers, as plain data and functions without DOM code
// (BRIEF.org, "Frame and buffers"). A buffer is named by its address, the path
// alone (bufferOf). The tab keeps the order in which its windows showed buffers and the
// place of each buffer that no window shows. Each window keeps the buffers
// that it showed before and after its own. The frame stores this data and
// calls these functions. Each function returns new data and changes none.

import type { AgentView, Change, TargetInfo } from "../server/state.ts";
import type { TabMarks } from "../shared/app.ts";
import {
  conversationAddress,
  findMachine,
  isUnread,
  type Row,
  statusOf,
} from "../view/view.ts";
import { logSpecOfBufferPath } from "./agent-links.ts";

/** What a buffer shows, read from its address. */
export type BufferKind =
  | "overview"
  | "recently-closed"
  | "stats"
  | "quota"
  | "routines"
  | "routines-timeline"
  | "routine"
  | "routine-new"
  | "routine-edit"
  | "search"
  | "notes"
  | "status"
  | "status-log"
  | "agent"
  | "subagent"
  | "closed-agent";

const KINDS: [RegExp, BufferKind][] = [
  [/^\/$/, "overview"],
  [/^\/closed$/, "recently-closed"],
  [/^\/stats$/, "stats"],
  [/^\/quota$/, "quota"],
  [/^\/routines$/, "routines"],
  // The log book's old address shows the Ledger (routines.ts).
  [/^\/routines\/log$/, "routines"],
  [/^\/routines\/timeline$/, "routines-timeline"],
  // The routine editor (ROUTINES.org, D85), of a new routine and of one.
  [/^\/routines\/new$/, "routine-new"],
  [/^\/routines\/[^/]+\/[^/]+$/, "routine"],
  [/^\/routines\/[^/]+\/[^/]+\/edit$/, "routine-edit"],
  [/^\/search$/, "search"],
  [/^\/notes$/, "notes"],
  [/^\/status$/, "status"],
  [/^\/agents\/[^/]+\/[^/]+$/, "agent"],
  [/^\/agents\/[^/]+\/[^/]+\/subagents\/[^/]+$/, "subagent"],
  [/^\/closed\/[^/]+\/[^/]+$/, "closed-agent"],
];

/** The kind of the buffer at `address`, or undefined when it names none. */
export function bufferKind(address: string): BufferKind | undefined {
  const direct = KINDS.find(([pattern]) => pattern.test(address))?.[1];
  if (direct) return direct;
  if (
    address.startsWith("/status/log/") &&
    !address.includes("?") &&
    !address.includes("#") &&
    logSpecOfBufferPath(address) !== null
  ) {
    return "status-log";
  }
  return undefined;
}

/**
 * The name of the buffer at `address`: its path, without the query and the
 * hash, which hold the buffer's arguments, such as the overview's filters.
 */
export const bufferOf = (address: string): string =>
  address.replace(/[?#].*$/s, "");

/**
 * The agent whose conversation the buffer at `address` shows, by the
 * machine's label or ID and the agent's ID: a subagent's page names its
 * parent agent. Undefined for another buffer, also for a closed agent's
 * page, whose address names the closed entry and not the agent.
 */
export function conversationAgent(
  address: string,
): { machine: string; id: string } | undefined {
  const path = bufferOf(address);
  const kind = bufferKind(path);
  const [, , machine = "", id = ""] = path.split("/").map(decodeURIComponent);
  if (kind === "agent" || kind === "subagent") return { machine, id };
  return undefined;
}

/** One end of a text selection in a block: its data-key, its text node index, and its offset. */
export interface TextEnd {
  key: string;
  node: number;
  offset: number;
}

/** A text selection or cursor in a conversation's blocks (point.ts). */
export interface TextSelection {
  anchor: TextEnd;
  focus: TextEnd;
  /** Whether the Emacs mark (C-SPC) was active. */
  marked?: boolean;
}

/** Whether a saved block selection spans non-empty text rather than a collapsed cursor. */
export const hasTextSelection = (text: TextSelection | undefined): boolean =>
  text !== undefined &&
  (text.anchor.key !== text.focus.key ||
    text.anchor.node !== text.focus.node ||
    text.anchor.offset !== text.focus.offset);

/** A text field's cursor and selection, as HTMLTextAreaElement keeps them. */
export interface FieldSelection {
  start: number;
  end: number;
  direction?: "forward" | "backward" | "none";
}

/**
 * A buffer's selected item and the scroll position of its root, as
 * keyboard.ts keeps them.
 */
export interface Place {
  selected: string | undefined;
  scrollY: number;
  /** The page followed its bottom, as a conversation does, so it starts there and follows it again. */
  bottom?: boolean;
  /**
   * The first item in view, by its data-key, and how far below the root's
   * top it started, so a page of another width can start with it.
   */
  anchor?: { key: string; y: number };
  /** The text selection or cursor in a conversation's blocks (point.ts). */
  text?: TextSelection;
  /** The cursor in the text of the note beside a block, when the keys were in it (cards.ts). */
  note?: TextSelection;
  /** The cursor and selection in the page's prompt box (agent-panel.ts). */
  prompt?: FieldSelection;
  /** Where the keys were when the buffer was left, for a conversation with a saved block selection. */
  focus?: "list" | "prompt";
}

/** What the tab keeps about its buffers, in sessionStorage. */
export interface TabBuffers {
  /** The addresses that a window showed, the most recently shown first. */
  recent: string[];
  /** The place of each buffer that no window shows, by address. */
  places: Record<string, Place>;
}

export const NO_BUFFERS: TabBuffers = { recent: [], places: {} };

/** Puts `address` first in the recent order: a window shows it now. */
export function touchBuffer(tab: TabBuffers, address: string): TabBuffers {
  return {
    ...tab,
    recent: [address, ...tab.recent.filter((a) => a !== address)],
  };
}

/** Keeps the place of a buffer that no window shows any more. */
export function rememberPlace(
  tab: TabBuffers,
  address: string,
  place: Place,
): TabBuffers {
  return { ...tab, places: { ...tab.places, [address]: place } };
}

/** Forgets a killed buffer: its rank in the recent order and its place. */
export function forgetBuffer(tab: TabBuffers, address: string): TabBuffers {
  const { [address]: _, ...places } = tab.places;
  return { recent: tab.recent.filter((a) => a !== address), places };
}

/**
 * Reads what JSON.stringify made of a TabBuffers back. Storage is untrusted:
 * an older frame may have written another shape. So anything that does not
 * fit, such as an address that names no buffer, gives NO_BUFFERS.
 */
export function readTabBuffers(text: string | null): TabBuffers {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "null");
  } catch {
    return NO_BUFFERS;
  }
  if (typeof data !== "object" || data === null) return NO_BUFFERS;
  const { recent, places } = data as Record<string, unknown>;
  const isAddress = (a: unknown) => typeof a === "string" && !!bufferKind(a);
  if (
    !Array.isArray(recent) ||
    !recent.every(isAddress) ||
    new Set(recent).size !== recent.length ||
    typeof places !== "object" ||
    places === null ||
    Array.isArray(places)
  ) {
    return NO_BUFFERS;
  }
  const checked: Record<string, Place> = {};
  for (const [address, value] of Object.entries(places)) {
    const place = readPlace(value);
    if (!isAddress(address) || !place) return NO_BUFFERS;
    checked[address] = place;
  }
  return { recent, places: checked };
}

const nonNegInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function readEnd(value: unknown): TextEnd | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { key, node, offset } = value as Record<string, unknown>;
  if (typeof key !== "string" || !nonNegInt(node) || !nonNegInt(offset))
    return undefined;
  return { key, node, offset };
}

function readText(value: unknown): TextSelection | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) return null;
  const { anchor, focus, marked } = value as Record<string, unknown>;
  const a = readEnd(anchor);
  const f = readEnd(focus);
  if (!a || !f || !(marked === undefined || typeof marked === "boolean"))
    return null;
  return { anchor: a, focus: f, ...(marked ? { marked } : {}) };
}

function readPrompt(value: unknown): FieldSelection | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) return null;
  const { start, end, direction } = value as Record<string, unknown>;
  if (
    !nonNegInt(start) ||
    !nonNegInt(end) ||
    !(
      direction === undefined ||
      direction === "forward" ||
      direction === "backward" ||
      direction === "none"
    )
  )
    return null;
  return { start, end, ...(direction ? { direction } : {}) };
}

/**
 * Reads a place that JSON.stringify made back, from untrusted storage, with
 * only its known fields, or undefined when it does not fit.
 */
export function readPlace(value: unknown): Place | undefined {
  const { selected, scrollY, bottom, anchor, text, note, prompt, focus } =
    (value ?? {}) as Record<string, unknown>;
  const { key, y } = (anchor ?? {}) as Record<string, unknown>;
  const checkedText = readText(text);
  const checkedNote = readText(note);
  const checkedPrompt = readPrompt(prompt);
  if (
    !(selected === undefined || typeof selected === "string") ||
    typeof scrollY !== "number" ||
    !Number.isFinite(scrollY) ||
    !(bottom === undefined || typeof bottom === "boolean") ||
    !(
      anchor === undefined ||
      (typeof key === "string" && typeof y === "number" && Number.isFinite(y))
    ) ||
    checkedText === null ||
    checkedNote === null ||
    checkedPrompt === null ||
    !(focus === undefined || focus === "list" || focus === "prompt")
  )
    return undefined;
  return {
    selected,
    scrollY,
    ...(bottom ? { bottom } : {}),
    ...(anchor ? { anchor: { key: key as string, y: y as number } } : {}),
    ...(checkedText ? { text: checkedText } : {}),
    ...(checkedNote ? { note: checkedNote } : {}),
    ...(checkedPrompt ? { prompt: checkedPrompt } : {}),
    ...(focus ? { focus } : {}),
  };
}

/**
 * A window's buffer and the buffers that it showed before and after it, as
 * the window tree keeps them, each by its address with its arguments, such
 * as the Recently closed page's filters, as the window last showed it. In
 * order, the window's history reads `[...back, address, ...forward]`, and
 * it holds each buffer once, as Emacs's list of a window's previous buffers
 * does: the lists compare addresses by their buffer (bufferOf).
 */
export interface History {
  /** The address of the shown buffer, with its arguments. */
  address: string;
  /** The buffers that the window showed before, the oldest first. */
  back: string[];
  /** The buffers that previous-buffer left, the nearest first. */
  forward: string[];
}

/**
 * The address, with its arguments, that the lists of `windows` hold for the
 * buffer `name`: the first window's first, which the caller puts first.
 */
export function addressIn(
  windows: readonly History[],
  name: string,
): string | undefined {
  for (const { address, back, forward } of windows) {
    const found = [address, ...back, ...forward].find(
      (a) => bufferOf(a) === name,
    );
    if (found) return found;
  }
  return undefined;
}

/** The addresses of `addresses` whose buffer is not `buffer`. */
const without = (addresses: readonly string[], buffer: string) =>
  addresses.filter((address) => bufferOf(address) !== buffer);

/**
 * Shows `address` in the window: the window's buffer goes to the end of its
 * back list, and the forward list empties. The same buffer with other
 * arguments only takes the new address.
 */
export function showBuffer<W extends History>(window: W, address: string): W {
  const buffer = bufferOf(address);
  if (buffer === bufferOf(window.address)) return { ...window, address };
  const back = without([...window.back, window.address], buffer);
  return { ...window, address, back, forward: [] };
}

/**
 * Replaces the window's shown buffer in place without pushing the old address
 * onto its back list or clearing its forward list, as when a restored tab
 * redirects a closed agent to /closed/<id>.
 */
export function replaceBuffer<W extends History>(
  window: W,
  address: string,
): W {
  const buffer = bufferOf(address);
  return {
    ...window,
    address,
    back: without(window.back, buffer),
    forward: without(window.forward, buffer),
  };
}

/** previous-buffer: shows the last buffer of the back list, if any. */
export function previousBuffer<W extends History>(window: W): W {
  const address = window.back.at(-1);
  if (address === undefined) return window;
  return {
    ...window,
    address,
    back: window.back.slice(0, -1),
    forward: [window.address, ...window.forward],
  };
}

/** next-buffer: shows the first buffer of the forward list, if any. */
export function nextBuffer<W extends History>(window: W): W {
  const [address, ...forward] = window.forward;
  if (address === undefined) return window;
  return {
    ...window,
    address,
    back: [...window.back, window.address],
    forward,
  };
}

/**
 * kill-buffer, and also what happens when an agent closes: the buffer leaves
 * every window's history, and each window that shows it shows its previous
 * buffer, or `fallback`, the overview by default, when it has none. The tab
 * forgets the buffer through forgetBuffer.
 */
export function killBuffer<W extends History>(
  windows: readonly W[],
  buffer: string,
  fallback = "/",
): W[] {
  return windows.map((window) => {
    const back = without(window.back, buffer);
    const forward = without(window.forward, buffer);
    if (bufferOf(window.address) !== buffer)
      return { ...window, back, forward };
    const address = back.at(-1) ?? fallback;
    return {
      ...window,
      address,
      back: back.slice(0, -1),
      forward: without(forward, bufferOf(address)),
    };
  });
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Whether the buffer menu lists an agent that closed at `closedAt`: in the
 * last 7 days. Both times are in milliseconds.
 */
export const closedRecently = (closedAt: number, now: number) =>
  now - closedAt <= 7 * DAY;

/** What the buffer menu's order comes from. */
export interface MenuBuffers {
  /** The tab's recent order (TabBuffers.recent). */
  recent: readonly string[];
  /** The addresses that a window shows now. */
  shown: ReadonlySet<string>;
  /** The open agents' addresses, in the overview's order. */
  open: readonly string[];
  /** The addresses of the agents that closedRecently lists, newest first. */
  closed: readonly string[];
}

/**
 * The addresses of the buffer menu's entries, whose kind bufferKind tells.
 * The menu lists the overview, the pages, the open agents,
 * the recently closed agents, each subagent that the recent order holds
 * while its agent is open, and each routine editor that it holds, which may
 * keep a draft. The buffers shown before come first, the most
 * recent first, and then the others in the order of that list. The buffers
 * that a window shows go last, as in helm-buffers-list.
 */
export function rankBuffers({
  recent,
  shown,
  open,
  closed,
}: MenuBuffers): string[] {
  const listed = new Set([
    "/",
    "/closed",
    "/stats",
    "/quota",
    "/routines",
    "/routines/timeline",
    "/search",
    "/notes",
    "/status",
    ...open,
    ...closed,
  ]);
  const isListed = (address: string) =>
    listed.has(address) ||
    bufferKind(address) === "status-log" ||
    bufferKind(address) === "routine-new" ||
    bufferKind(address) === "routine-edit" ||
    (bufferKind(address) === "subagent" &&
      open.includes(address.slice(0, address.indexOf("/subagents/"))));
  const order = [...new Set([...recent.filter(isListed), ...listed])];
  return [
    ...order.filter((address) => !shown.has(address)),
    ...order.filter((address) => shown.has(address)),
  ];
}

/** The tab's copy of the store's machines and their agents (store.ts). */
type StoreTargets = ReadonlyMap<
  string,
  { info: TargetInfo; agents: ReadonlyMap<string, AgentView> }
>;

/**
 * The buffers of the agents that a change of the store takes away because
 * they closed, by their addresses, given the store before the change. The
 * store also takes away the sub-agents that "Show sub-agents" hides, which
 * still run, so those stay. A full state, as after the stream was down,
 * takes away the agents that closed meanwhile. Only a machine that is
 * online lists all its agents: one that still connects, as after a restart
 * of the server, or that is offline lists none, and closed none of them.
 * lessismore: an agent that closed before the tab loaded stays in the lists
 * that sessionStorage kept, and so does one whose remove comes while its
 * machine is not online. Revisit when such a buffer gets in the way.
 */
export function closedBuffers(
  targets: StoreTargets,
  showSubAgents: boolean,
  change: Change,
): string[] {
  let gone: [string, AgentView][] = [];
  if (change.type === "agents") {
    const target = targets.get(change.target);
    if (target?.info.status !== "online") return [];
    gone = change.remove.flatMap((id): [string, AgentView][] => {
      const agent = target.agents.get(id);
      return agent ? [[change.target, agent]] : [];
    });
  } else if (change.type === "state") {
    showSubAgents = change.state.showSubAgents;
    const online = new Map(
      change.state.targets
        .filter((t) => t.status === "online")
        .map((t) => [t.id, new Set(t.agents.map((a) => a.record.id))]),
    );
    gone = [...targets].flatMap(([target, { agents }]) => {
      const listed = online.get(target);
      if (!listed) return [];
      return [...agents.values()]
        .filter((a) => !listed.has(a.record.id))
        .map((a): [string, AgentView] => [target, a]);
    });
  }
  return gone
    .filter(([, agent]) => showSubAgents || agent.record.runner.parent === null)
    .map(([target, agent]) =>
      conversationAddress(
        targets.get(target)?.info.label ?? target,
        agent.record.id,
      ),
    );
}

/**
 * Counts the distinct unread, blocked, and working open agents that a tab's
 * windows show, reading status and unread from the store as the overview
 * does (BRIEF.org, "Tabs and the strip"). A conversation window shows its
 * agent, and a subagent window its parent agent. An overview window shows
 * the agents that `listed` gives for its address, those that pass its
 * filters, of which only the unread and blocked ones count: its working
 * agents would mark nearly every tab. Workers hidden while "Show sub-agents"
 * is off are absent from the store, as on the overview.
 */
export function tabMarks(
  addresses: readonly string[],
  targets: StoreTargets,
  listed: (address: string) => readonly Pick<Row, "target" | "agent">[],
): TabMarks {
  const infos = [...targets.values()].map((t) => t.info);
  const unread = new Set<string>();
  const blocked = new Set<string>();
  const working = new Set<string>();
  const mark = (target: string, agent: AgentView, countWorking: boolean) => {
    const key = `${target}\0${agent.record.id}`;
    if (isUnread(agent)) unread.add(key);
    const status = statusOf(agent);
    if (status === "blocked") blocked.add(key);
    if (countWorking && status === "working") working.add(key);
  };
  for (const address of addresses) {
    if (bufferKind(bufferOf(address)) === "overview") {
      for (const row of listed(address)) mark(row.target.id, row.agent, false);
      continue;
    }
    const ref = conversationAgent(address);
    if (!ref) continue;
    const machine = findMachine(infos, ref.machine);
    if (!machine) continue;
    const agent = targets.get(machine.id)?.agents.get(ref.id);
    if (agent) mark(machine.id, agent, true);
  }
  return {
    unread: unread.size,
    blocked: blocked.size,
    working: working.size,
  };
}
