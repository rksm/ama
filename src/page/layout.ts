// The window layout of a browser tab (BRIEF.org, "Frame and buffers"): a tree whose
// inner nodes split their box in one direction and whose leaves are windows.
// All functions here are pure: they take a layout and return a new one.
//
// Invariants, which every function keeps and parseLayout checks:
// - a split has two or more children, and their shares are positive and sum to 1
// - a split's child that is a split runs the other way, so a split inside a
//   split of the same direction adds a sibling, as in Emacs
// - window IDs are unique decimal counters: "1", "2", …

import { bufferOf, type History, type Place, readPlace } from "./buffers.ts";

/**
 * A window: the address of the buffer that it shows, its history, and where
 * its focus was when it last stopped being the active window: in its page's
 * prompt box or in its list. A window that never was left, or whose buffer
 * changed since, has none. `memory` holds, by the buffer's name, what the
 * window keeps of a buffer whose state each window keeps for itself, such
 * as the overview's filters (frame.ts, remember).
 */
export interface Window extends History {
  id: string;
  focus?: "prompt" | "list";
  memory?: Record<string, WindowMemory>;
}

/**
 * What a window keeps of a buffer: the state that the buffer's view
 * remembered, and the view's place while the window shows another buffer.
 */
export interface WindowMemory {
  state?: unknown;
  place?: Place;
}

/** "row" lays its children out side by side, "column" one above the other. */
export interface Split {
  split: "row" | "column";
  children: { share: number; node: Layout }[];
}

export type Layout = Window | Split;

/** A window's place in the unit square, from the top left corner. */
export interface Box {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A new tab's layout: one window. */
export function oneWindow(address: string): Layout {
  return { id: "1", address, back: [], forward: [] };
}

/** The windows from left to right and top to bottom, the order of C-x o. */
export function windows(layout: Layout): Window[] {
  if (!("split" in layout)) return [layout];
  return layout.children.flatMap((child) => windows(child.node));
}

/** The layout with the window `id` replaced by what `change` makes of it. */
export function replaceWindow(
  layout: Layout,
  id: string,
  change: (window: Window) => Layout,
): Layout {
  if (!("split" in layout)) return layout.id === id ? change(layout) : layout;
  return {
    split: layout.split,
    children: layout.children.map((child) => ({
      share: child.share,
      node: replaceWindow(child.node, id, change),
    })),
  };
}

/**
 * Split the window `id` in half, side by side for "row" and one above the
 * other for "column". The new window comes after the old one and shows the
 * same buffer, with a copy of its history and its memory.
 */
export function splitWindow(
  layout: Layout,
  id: string,
  direction: Split["split"],
): Layout {
  const next = Math.max(...windows(layout).map((window) => Number(window.id)));
  return tidy(
    replaceWindow(layout, id, (window) => ({
      split: direction,
      children: [
        { share: 0.5, node: window },
        {
          share: 0.5,
          node: {
            id: String(next + 1),
            address: window.address,
            back: [...window.back],
            forward: [...window.forward],
            ...(window.memory && { memory: structuredClone(window.memory) }),
          },
        },
      ],
    })),
  );
}

/**
 * Split the window `id` side by side, with a new window before it, on the
 * left, which takes `share` of its width and shows `address` with empty
 * lists, as the log's window beside a conversation does (log.ts).
 */
export function splitBefore(
  layout: Layout,
  id: string,
  address: string,
  share: number,
): Layout {
  const next = Math.max(...windows(layout).map((window) => Number(window.id)));
  return tidy(
    replaceWindow(layout, id, (window) => ({
      split: "row",
      children: [
        {
          share,
          node: { id: String(next + 1), address, back: [], forward: [] },
        },
        { share: 1 - share, node: window },
      ],
    })),
  );
}

/**
 * Close the window `id`. Its siblings share its space in proportion to their
 * shares. With `heir`, the sibling right after it takes all of its space,
 * when that sibling is or holds the window `heir`: so a window that was
 * split off another one gives its space back to that one, as the log's
 * window does (splitBefore). Returns undefined for the last window, which
 * stays.
 */
export function deleteWindow(
  layout: Layout,
  id: string,
  heir?: string,
): Layout | undefined {
  if (!("split" in layout)) return undefined;
  return tidy(without(layout, id, heir));
}

function without(layout: Split, id: string, heir?: string): Split {
  const at = layout.children.findIndex(
    (child) => "id" in child.node && child.node.id === id,
  );
  const gone = layout.children[at];
  const after = layout.children[at + 1];
  const taker =
    gone &&
    after &&
    heir !== undefined &&
    windows(after.node).some((window) => window.id === heir)
      ? after
      : undefined;
  const children = layout.children
    .filter((child) => child !== gone)
    .map((child) => ({
      share: child === taker && gone ? child.share + gone.share : child.share,
      node: "split" in child.node ? without(child.node, id, heir) : child.node,
    }));
  const total = children.reduce((sum, child) => sum + child.share, 0);
  return {
    split: layout.split,
    children: children.map((child) => ({
      share: child.share / total,
      node: child.node,
    })),
  };
}

/** Keep only the window `id`. */
export function deleteOtherWindows(layout: Layout, id: string): Layout {
  return windows(layout).find((window) => window.id === id) ?? layout;
}

// Restore the invariants after a change: a split with one child becomes that
// child, and a child split of the same direction gives its children to its
// parent, each with its part of the parent's share.
function tidy(layout: Layout): Layout {
  if (!("split" in layout)) return layout;
  const children = layout.children.flatMap((child) => {
    const node = tidy(child.node);
    if ("split" in node && node.split === layout.split)
      return node.children.map((grandchild) => ({
        share: child.share * grandchild.share,
        node: grandchild.node,
      }));
    return [{ share: child.share, node }];
  });
  if (children.length === 1 && children[0]) return children[0].node;
  return { split: layout.split, children };
}

/**
 * Give each window an equal share along each direction, as Emacs's
 * balance-windows: a child's share in a split is in proportion to how many
 * windows it holds along the split's direction.
 */
export function balanceWindows(layout: Layout): Layout {
  if (!("split" in layout)) return layout;
  const counts = layout.children.map((child) =>
    count(child.node, layout.split),
  );
  const total = counts.reduce((sum, n) => sum + n, 0);
  return {
    split: layout.split,
    children: layout.children.map((child, i) => ({
      share: (counts[i] ?? 0) / total,
      node: balanceWindows(child.node),
    })),
  };
}

// How many windows a node holds side by side along `direction`.
function count(layout: Layout, direction: Split["split"]): number {
  if (!("split" in layout)) return 1;
  const counts = layout.children.map((child) => count(child.node, direction));
  return layout.split === direction
    ? counts.reduce((sum, n) => sum + n, 0)
    : Math.max(...counts);
}

/**
 * Move the divider that follows the node at the path `before`, a list of
 * child indices from the root, by `delta`. Only the two nodes on either side
 * of the divider change. `delta` and `min` are fractions of the split's
 * size; each window of the two keeps at least `min` along the split's
 * direction, or what it has if that is less.
 */
export function resize(
  layout: Layout,
  before: number[],
  delta: number,
  min: number,
): Layout {
  const [index, ...rest] = before;
  if (!("split" in layout) || index === undefined) return layout;
  if (rest.length > 0)
    return {
      split: layout.split,
      children: layout.children.map((child, i) => ({
        share: child.share,
        node: i === index ? resize(child.node, rest, delta, min) : child.node,
      })),
    };
  const first = layout.children[index];
  const second = layout.children[index + 1];
  if (!first || !second) return layout;
  const [a, b] = [first.share, second.share];
  // Each side's minimum, so that its narrowest window keeps `min`.
  const minA = min / narrowest(first.node, layout.split);
  const minB = min / narrowest(second.node, layout.split);
  const share = Math.min(
    Math.max(a + delta, Math.min(a, minA)),
    a + b - Math.min(b, minB),
  );
  return {
    split: layout.split,
    children: layout.children.map((child, i) => ({
      share:
        i === index ? share : i === index + 1 ? a + b - share : child.share,
      node: child.node,
    })),
  };
}

// The smallest part of the node's size along `direction` that one of its
// windows takes.
function narrowest(layout: Layout, direction: Split["split"]): number {
  if (!("split" in layout)) return 1;
  return Math.min(
    ...layout.children.map(
      (child) =>
        (layout.split === direction ? child.share : 1) *
        narrowest(child.node, direction),
    ),
  );
}

/**
 * Each window's box in the order of `windows`: in the unit square, or in
 * `box` when the caller passes the frame's box.
 */
export function boxes(
  layout: Layout,
  box: Omit<Box, "id"> = { x: 0, y: 0, width: 1, height: 1 },
): Box[] {
  if (!("split" in layout)) return [{ id: layout.id, ...box }];
  return parts(layout, box).flatMap((part) => boxes(part.node, part.box));
}

// Each child of a split whose box is `box`, with its own box.
function parts(
  layout: Split,
  box: Omit<Box, "id">,
): { node: Layout; box: Omit<Box, "id"> }[] {
  let offset = 0;
  return layout.children.map((child) => {
    const part =
      layout.split === "row"
        ? {
            ...box,
            x: box.x + offset * box.width,
            width: child.share * box.width,
          }
        : {
            ...box,
            y: box.y + offset * box.height,
            height: child.share * box.height,
          };
    offset += child.share;
    return { node: child.node, box: part };
  });
}

/**
 * A divider between two neighbors of a split, which a drag moves: `before`
 * is the path that resize takes, `split` the split's direction, and the
 * box is the split's, in the unit square. The divider sits at `at` along
 * the split's direction: a vertical line for "row", a horizontal one for
 * "column".
 */
export interface Divider {
  before: number[];
  split: Split["split"];
  box: Omit<Box, "id">;
  at: number;
}

/** Every split's dividers, outer splits first. */
export function dividers(
  layout: Layout,
  box: Omit<Box, "id"> = { x: 0, y: 0, width: 1, height: 1 },
  path: number[] = [],
): Divider[] {
  if (!("split" in layout)) return [];
  const children = parts(layout, box);
  const own = children.slice(0, -1).map(({ box: part }, i) => ({
    before: [...path, i],
    split: layout.split,
    box,
    at: layout.split === "row" ? part.x + part.width : part.y + part.height,
  }));
  const inner = children.flatMap((child, i) =>
    dividers(child.node, child.box, [...path, i]),
  );
  return [...own, ...inner];
}

// Shares like 1/3 add up with rounding errors, far below this.
const EPSILON = 1e-9;

/**
 * The window that windmove goes to from the window `id`: the one just past
 * the middle of its edge in that direction. When the middle meets two
 * windows, the first of them in the order of `windows`. Undefined at the
 * frame's edge.
 *
 * Since the windows tile the frame, some window holds that point unless the
 * edge is the frame's, so the plan's fallback, the touching window with the
 * largest overlap, never comes into play.
 */
export function windmove(
  layout: Layout,
  id: string,
  direction: "left" | "right" | "up" | "down",
): string | undefined {
  const all = boxes(layout);
  const from = all.find((box) => box.id === id);
  if (!from) return undefined;
  const middle = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const point = {
    left: { x: from.x - EPSILON, y: middle.y },
    right: { x: from.x + from.width + EPSILON, y: middle.y },
    up: { x: middle.x, y: from.y - EPSILON },
    down: { x: middle.x, y: from.y + from.height + EPSILON },
  }[direction];
  return all.find(
    (box) =>
      box.x <= point.x &&
      point.x <= box.x + box.width &&
      box.y <= point.y &&
      point.y <= box.y + box.height,
  )?.id;
}

/** The window after `id` in the order of `windows`, back to the first after the last. */
export function otherWindow(layout: Layout, id: string): string {
  const all = windows(layout);
  const index = all.findIndex((window) => window.id === id);
  return all[(index + 1) % all.length]?.id ?? id;
}

/**
 * The window configuration of a layout, as winner compares it (frame.ts):
 * its splits with their shares, and each window's ID and buffer. As in
 * Emacs, a buffer's arguments, its place, and a window's lists and focus
 * do not count.
 */
export function configuration(layout: Layout): string {
  const shape = (node: Layout): unknown =>
    "split" in node
      ? [node.split, node.children.map((c) => [c.share, shape(c.node)])]
      : [node.id, bufferOf(node.address)];
  return JSON.stringify(shape(layout));
}

/**
 * Read a layout from its JSON, as sessionStorage keeps it. Returns undefined
 * for text that is no layout or breaks an invariant, since the storage is
 * untrusted. It does not check the addresses: the frame knows its buffers.
 */
export function parseLayout(text: string | null): Layout | undefined {
  try {
    return readLayout(JSON.parse(text ?? ""));
  } catch {
    return undefined;
  }
}

/** A layout from parsed JSON, as parseLayout reads it. */
export function readLayout(data: unknown): Layout | undefined {
  const layout = readNode(data, undefined);
  if (!layout) return undefined;
  const ids = windows(layout).map((window) => window.id);
  return new Set(ids).size === ids.length ? layout : undefined;
}

// A copy of the node with only its known fields, or undefined.
function readNode(
  data: unknown,
  parent: Split["split"] | undefined,
): Layout | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const node = data as Record<string, unknown>;
  if ("split" in node) {
    const { split, children } = node;
    if (split !== "row" && split !== "column") return undefined;
    if (split === parent || !Array.isArray(children) || children.length < 2)
      return undefined;
    const read: Split["children"] = [];
    for (const child of children as unknown[]) {
      if (typeof child !== "object" || child === null) return undefined;
      const { share, node: childData } = child as Record<string, unknown>;
      if (typeof share !== "number" || !(share > 0)) return undefined;
      const childNode = readNode(childData, split);
      if (!childNode) return undefined;
      read.push({ share, node: childNode });
    }
    const total = read.reduce((sum, child) => sum + child.share, 0);
    if (Math.abs(total - 1) > 1e-6) return undefined;
    return { split, children: read };
  }
  const { id, address, back, forward, focus, memory } = node;
  if (typeof id !== "string" || !/^[1-9][0-9]*$/.test(id)) return undefined;
  if (typeof address !== "string" || !isStrings(back) || !isStrings(forward))
    return undefined;
  const window: Window = {
    id,
    address,
    back: [...back],
    forward: [...forward],
  };
  if (focus === "prompt" || focus === "list") window.focus = focus;
  if (memory !== undefined) {
    const read = readMemory(memory);
    if (!read) return undefined;
    window.memory = read;
  }
  return window;
}

// A window's memory, with each place checked, or undefined.
function readMemory(data: unknown): Window["memory"] {
  if (typeof data !== "object" || data === null || Array.isArray(data))
    return undefined;
  const read: Record<string, WindowMemory> = {};
  for (const [name, value] of Object.entries(data)) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return undefined;
    const { state, place } = value as Record<string, unknown>;
    const kept: WindowMemory = {};
    if (state !== undefined) kept.state = state;
    if (place !== undefined) {
      const checked = readPlace(place);
      if (!checked) return undefined;
      kept.place = checked;
    }
    read[name] = kept;
  }
  return read;
}

function isStrings(data: unknown): data is string[] {
  return Array.isArray(data) && data.every((item) => typeof item === "string");
}
