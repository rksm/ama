// The tab's buffers, as plain data and functions without DOM code
// (WINDOWS.org, "Decisions"). A buffer is named by its address, the path
// alone. The tab keeps the order in which its windows showed buffers and the
// place of each buffer that no window shows. Each window keeps the buffers
// that it showed before and after its own. The frame stores this data and
// calls these functions. Each function returns new data and changes none.

/** What a buffer shows, read from its address. */
export type BufferKind =
  | "overview"
  | "recently-closed"
  | "agent"
  | "subagent"
  | "closed-agent";

const KINDS: [RegExp, BufferKind][] = [
  [/^\/$/, "overview"],
  [/^\/closed$/, "recently-closed"],
  [/^\/agents\/[^/]+\/[^/]+$/, "agent"],
  [/^\/agents\/[^/]+\/[^/]+\/subagents\/[^/]+$/, "subagent"],
  [/^\/closed\/[^/]+$/, "closed-agent"],
];

/** The kind of the buffer at `address`, or undefined when it names none. */
export function bufferKind(address: string): BufferKind | undefined {
  return KINDS.find(([pattern]) => pattern.test(address))?.[1];
}

/**
 * A buffer's selected item and the scroll position of its root, as
 * keyboard.ts keeps them.
 */
export interface Place {
  selected: string | undefined;
  scrollY: number;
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
  for (const [address, place] of Object.entries(places)) {
    const { selected, scrollY } = (place ?? {}) as Record<string, unknown>;
    if (
      !isAddress(address) ||
      !(selected === undefined || typeof selected === "string") ||
      typeof scrollY !== "number" ||
      !Number.isFinite(scrollY)
    ) {
      return NO_BUFFERS;
    }
    checked[address] = { selected, scrollY };
  }
  return { recent, places: checked };
}

/**
 * A window's buffer and the buffers that it showed before and after it, as
 * the window tree keeps them. In order, the window's history reads
 * `[...back, address, ...forward]`, and it holds each address once, as
 * Emacs's list of a window's previous buffers does.
 */
export interface History {
  address: string;
  /** The buffers that the window showed before, the oldest first. */
  back: string[];
  /** The buffers that previous-buffer left, the nearest first. */
  forward: string[];
}

/**
 * Shows `address` in the window: the window's buffer goes to the end of its
 * back list, and the forward list empties.
 */
export function showBuffer<W extends History>(window: W, address: string): W {
  if (address === window.address) return window;
  const back = [...window.back, window.address].filter((a) => a !== address);
  return { ...window, address, back, forward: [] };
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
 * buffer, or the overview when it has none. The tab forgets the buffer
 * through forgetBuffer.
 */
export function killBuffer<W extends History>(
  windows: readonly W[],
  address: string,
): W[] {
  return windows.map((window) => {
    const back = window.back.filter((a) => a !== address);
    const forward = window.forward.filter((a) => a !== address);
    if (window.address !== address) return { ...window, back, forward };
    const shown = back.at(-1) ?? "/";
    return {
      ...window,
      address: shown,
      back: back.slice(0, -1),
      forward: forward.filter((a) => a !== shown),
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
 * The menu lists the overview, the Recently closed page, the open agents,
 * the recently closed agents, and each subagent that the recent order holds
 * while its agent is open. The buffers shown before come first, the most
 * recent first, and then the others in the order of that list. The buffers
 * that a window shows go last, as in helm-buffers-list.
 */
export function rankBuffers({
  recent,
  shown,
  open,
  closed,
}: MenuBuffers): string[] {
  const listed = new Set(["/", "/closed", ...open, ...closed]);
  const isListed = (address: string) =>
    listed.has(address) ||
    (bufferKind(address) === "subagent" &&
      open.includes(address.slice(0, address.indexOf("/subagents/"))));
  const order = [...new Set([...recent.filter(isListed), ...listed])];
  return [
    ...order.filter((address) => !shown.has(address)),
    ...order.filter((address) => shown.has(address)),
  ];
}
