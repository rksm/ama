// Vertical height budget for the conversation page's bottom dock (BRIEF.org,
// "Agent conversation page"). Keeps the conversation readable above #dock when
// the pin box, side chat, question form, completion list, or a growing prompt
// box are open together, and splits the dock's room among them so every open
// box stays on screen and scrolls inside itself.

/** One scrollable pane inside the conversation page's dock. */
export interface DockPane {
  id: string;
  /** Uncapped border-box height the pane's content wants, in pixels. */
  natural: number;
  /** Individual max-height of the pane, in pixels (e.g. 42% for pin, 38% for side). */
  cap: number;
  /** Minimum usable height of the pane in a tight window, in pixels. */
  min: number;
}

/** The dock's allocated height limits for one layout pass. */
export interface DockPlan {
  /** Maximum height of #dock itself, in pixels. */
  dockMax: number;
  /** Upper height limit for OverType's prompt box, or null when no prompt box shows. */
  promptMax: number | null;
  /** Per-pane max-height caps for panes that must shrink below their natural height. */
  paneCaps: Map<string, number>;
}

/**
 * Tallest #dock may grow without hiding the conversation between the sticky
 * header (`headHeight`) and the dock inside a window of `windowHeight` pixels.
 * Leaves at least 25% of the area below the header (at least 100 px on
 * shorter windows, capped at 35% on very short windows so the dock keeps room
 * for the prompt box).
 */
export function dockMaxHeight(
  windowHeight: number,
  headHeight: number,
): number {
  const belowHead = Math.max(0, windowHeight - headHeight);
  const reserve = Math.round(
    Math.min(belowHead * 0.35, Math.max(100, belowHead * 0.25)),
  );
  return Math.max(0, belowHead - reserve);
}

/**
 * Splits `budget` pixels among `panes`, respecting each pane's `[floor, ceil]`
 * bounds (where `ceil = min(natural, cap)` and `floor = min(min, ceil)`).
 * Panes that need less than their weighted share keep only what they need so
 * taller panes can use the slack; remaining budget splits in proportion to
 * each pane's `cap`.
 */
export function allocatePanes(
  panes: readonly DockPane[],
  budget: number,
): Map<string, number> {
  const result = new Map<string, number>();
  if (panes.length === 0) return result;
  const items = panes.map((p) => {
    const cap = Math.max(0, p.cap);
    const ceil = Math.max(0, Math.min(p.natural, cap));
    const floor = Math.max(0, Math.min(p.min, ceil));
    return {
      id: p.id,
      ceil,
      floor,
      need: ceil - floor,
      weight: Math.max(1, cap),
    };
  });
  const totalCeil = items.reduce((sum, p) => sum + p.ceil, 0);
  if (totalCeil <= budget) {
    for (const p of items) result.set(p.id, Math.floor(p.ceil));
    return result;
  }
  const totalFloor = items.reduce((sum, p) => sum + p.floor, 0);
  if (totalFloor >= budget) {
    for (const p of items) result.set(p.id, Math.floor(p.floor));
    return result;
  }
  let extra = budget - totalFloor;
  let active = items.filter((p) => p.need > 0);
  for (const p of items) {
    if (p.need === 0) result.set(p.id, Math.floor(p.floor));
  }
  while (active.length > 0) {
    const totalWeight = active.reduce((sum, p) => sum + p.weight, 0);
    let locked = false;
    const next: typeof active = [];
    for (const p of active) {
      const share = (extra * p.weight) / totalWeight;
      if (share >= p.need) {
        result.set(p.id, Math.floor(p.ceil));
        extra -= p.need;
        locked = true;
      } else {
        next.push(p);
      }
    }
    if (!locked) {
      let used = 0;
      for (let i = 0; i < next.length; i++) {
        const p = next[i] as (typeof next)[number];
        const add =
          i === next.length - 1
            ? Math.max(0, Math.min(p.need, Math.floor(extra - used)))
            : Math.floor((extra * p.weight) / totalWeight);
        result.set(p.id, Math.floor(p.floor + add));
        used += add;
      }
      break;
    }
    active = next;
  }
  return result;
}

/**
 * Computes the dock's height plan for the current frame.
 *
 * The prompt box's ceiling (`promptMax`) is its fair share assuming it grows
 * to its configured `cap`, which depends only on the window, chrome, and the
 * other open panes — so OverType can grow and shrink as the user types without
 * re-initializing on every keystroke. The other open panes (`pin`, `side`,
 * `question`, and any transient `completion` list) share whatever room remains
 * after the prompt box's current rendered height.
 */
export function planDock(input: {
  windowHeight: number;
  headHeight: number;
  chromeHeight: number;
  prompt?: { current: number; min: number; cap: number };
  panes: readonly DockPane[];
  transient?: readonly DockPane[];
}): DockPlan {
  const dockMax = dockMaxHeight(input.windowHeight, input.headHeight);
  const budget = Math.max(0, dockMax - Math.max(0, input.chromeHeight));
  let promptMax: number | null = null;
  let otherBudget = budget;

  if (input.prompt) {
    const promptPane: DockPane = {
      id: "prompt",
      natural: input.prompt.cap,
      cap: input.prompt.cap,
      min: input.prompt.min,
    };
    const withPrompt = allocatePanes([...input.panes, promptPane], budget);
    promptMax = withPrompt.get("prompt") ?? Math.floor(input.prompt.min);
    const promptUsed = Math.min(input.prompt.current, promptMax);
    otherBudget = Math.max(0, budget - promptUsed);
  }

  const others = [...input.panes, ...(input.transient ?? [])];
  const allocated = allocatePanes(others, otherBudget);
  const paneCaps = new Map<string, number>();
  for (const pane of others) {
    const h = allocated.get(pane.id);
    if (h !== undefined && h < Math.min(pane.natural, pane.cap)) {
      paneCaps.set(pane.id, h);
    }
  }
  return { dockMax, promptMax, paneCaps };
}
