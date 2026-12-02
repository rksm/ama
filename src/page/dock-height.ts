// Vertical height budget and manual resizing for the conversation page's
// bottom dock (BRIEF.org, "Agent conversation page" and "Pins"). Keeps the
// conversation readable above #dock when the pin box, side chat, question
// form, completion list, or a growing prompt box are open together, splits
// the dock's room among them so every open box stays on screen and scrolls
// inside itself, and lets horizontal drag handles resize the prompt box, side
// chat, and pin box while keeping the conversation visible.

/** The three boxes in #dock that have a horizontal drag handle above them. */
export type ResizablePane = "pin" | "side" | "prompt";

/** User-dragged heights for the dock's resizable boxes, in pixels. */
export interface DockManual {
  pin?: number;
  side?: number;
  prompt?: number;
}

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

/** Prompt box height override applied to AgentPanel.setDockHeight. */
export type PromptDockLimit = { max: number } | { fixed: number };

/** The dock's allocated height limits for one layout pass. */
export interface DockPlan {
  /** Maximum height of #dock itself, in pixels. */
  dockMax: number;
  /** Height limit for OverType's prompt box, or null when no prompt box shows. */
  promptLimit: PromptDockLimit | null;
  /** Per-pane max-height caps for automatic panes that must shrink below their natural height. */
  paneCaps: Map<string, number>;
  /** Explicit border-box heights for manually resized non-prompt panes (pin, side). */
  paneHeights: Map<string, number>;
}

/**
 * Tallest #dock may grow automatically without hiding the conversation between
 * the sticky header (`headHeight`) and the dock inside a window of
 * `windowHeight` pixels. Leaves at least 25% of the area below the header
 * (at least 100 px on shorter windows, capped at 35% on very short windows so
 * the dock keeps room for the prompt box).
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
 * Hard upper bound on #dock even when the user drags a resize handle up:
 * still leaves at least 96 px (capped at 35% on short windows) so the
 * conversation above #dock is never hidden.
 */
export function hardDockMaxHeight(
  windowHeight: number,
  headHeight: number,
): number {
  const belowHead = Math.max(0, windowHeight - headHeight);
  const reserve = Math.round(Math.min(belowHead * 0.35, 96));
  return Math.max(dockMaxHeight(windowHeight, headHeight), belowHead - reserve);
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

/** Manual height for pane `id`, if it is a resizable pane with a user height. */
function manualOf(
  manual: DockManual | undefined,
  id: string,
): number | undefined {
  if (!manual) return undefined;
  if (id === "pin" || id === "side" || id === "prompt") return manual[id];
  return undefined;
}

/**
 * Computes the dock's height plan for the current frame.
 *
 * Without manual overrides, the prompt box's ceiling (`{ max }`) depends only
 * on the window, chrome, and other open panes, so OverType grows and shrinks
 * as the user types without re-initializing on every keystroke. When the user
 * drags a handle, manually sized panes keep their chosen heights (up to
 * `hardDockMaxHeight`), shrinking proportionally only if the window becomes
 * too short to fit them all.
 */
export function planDock(input: {
  windowHeight: number;
  headHeight: number;
  chromeHeight: number;
  prompt?: { current: number; min: number; cap: number; floor?: number };
  panes: readonly DockPane[];
  transient?: readonly DockPane[];
  manual?: DockManual;
}): DockPlan {
  const chrome = Math.max(0, input.chromeHeight);
  const autoDockMax = dockMaxHeight(input.windowHeight, input.headHeight);
  const hardDockMax = hardDockMaxHeight(input.windowHeight, input.headHeight);
  const autoBudget = Math.max(0, autoDockMax - chrome);
  const hardBudget = Math.max(0, hardDockMax - chrome);
  const manual = input.manual;

  const effectivePanes = input.panes.map((p) => {
    const m = manualOf(manual, p.id);
    if (m === undefined) return p;
    const h = Math.max(p.min, m);
    return { id: p.id, natural: h, cap: h, min: p.min };
  });

  const promptManual = input.prompt ? manual?.prompt : undefined;
  const promptFloor = input.prompt
    ? (input.prompt.floor ?? input.prompt.min)
    : 0;
  let hasManual = promptManual !== undefined;
  let manualDemand =
    promptManual !== undefined
      ? Math.max(promptFloor, promptManual)
      : (input.prompt?.min ?? 0);
  for (const p of input.panes) {
    const m = manualOf(manual, p.id);
    if (m !== undefined) {
      hasManual = true;
      manualDemand += Math.max(p.min, m);
    } else {
      manualDemand += Math.min(p.min, Math.min(p.natural, p.cap));
    }
  }

  const budget = hasManual
    ? Math.min(hardBudget, Math.max(autoBudget, manualDemand))
    : autoBudget;
  const dockMax = hasManual
    ? Math.min(hardDockMax, Math.max(autoDockMax, budget + chrome))
    : autoDockMax;

  // Manually resized panes take priority over automatic panes so dragging a
  // handle tracks the pointer 1:1 instead of splitting space back with an
  // automatic sibling. Automatic panes keep at least their floors and share
  // whatever room remains.
  const manualPanes: DockPane[] = [];
  const autoPanes: DockPane[] = [];
  for (const p of effectivePanes) {
    if (manualOf(manual, p.id) !== undefined) manualPanes.push(p);
    else autoPanes.push(p);
  }
  const autoFloors =
    autoPanes.reduce(
      (sum, p) => sum + Math.min(p.min, Math.min(p.natural, p.cap)),
      0,
    ) + (input.prompt && promptManual === undefined ? input.prompt.min : 0);

  let promptLimit: PromptDockLimit | null = null;
  const paneCaps = new Map<string, number>();
  const paneHeights = new Map<string, number>();

  if (input.prompt && promptManual !== undefined) {
    const target = Math.max(promptFloor, promptManual);
    const promptPane: DockPane = {
      id: "prompt",
      natural: target,
      cap: target,
      min: promptFloor,
    };
    const manualAlloc = allocatePanes(
      [...manualPanes, promptPane],
      Math.max(0, budget - autoFloors),
    );
    const fixed = manualAlloc.get("prompt") ?? Math.floor(promptFloor);
    promptLimit = { fixed };
    let manualUsed = fixed;
    for (const p of manualPanes) {
      const h = manualAlloc.get(p.id) ?? Math.floor(p.min);
      paneHeights.set(p.id, h);
      manualUsed += h;
    }
    const autoOthers = [...autoPanes, ...(input.transient ?? [])];
    const autoAlloc = allocatePanes(
      autoOthers,
      Math.max(0, budget - manualUsed),
    );
    for (const p of autoOthers) {
      const h = autoAlloc.get(p.id);
      if (h !== undefined && h < Math.min(p.natural, p.cap)) {
        paneCaps.set(p.id, h);
      }
    }
  } else {
    const manualAlloc = allocatePanes(
      manualPanes,
      Math.max(0, budget - autoFloors),
    );
    let manualUsed = 0;
    for (const p of manualPanes) {
      const h = manualAlloc.get(p.id) ?? Math.floor(p.min);
      paneHeights.set(p.id, h);
      manualUsed += h;
    }
    let autoBudgetLeft = Math.max(0, budget - manualUsed);
    if (input.prompt) {
      const promptPane: DockPane = {
        id: "prompt",
        natural: input.prompt.cap,
        cap: input.prompt.cap,
        min: input.prompt.min,
      };
      const withPrompt = allocatePanes(
        [...autoPanes, promptPane],
        autoBudgetLeft,
      );
      const max = withPrompt.get("prompt") ?? Math.floor(input.prompt.min);
      promptLimit = { max };
      const promptUsed = Math.min(input.prompt.current, max);
      autoBudgetLeft = Math.max(0, autoBudgetLeft - promptUsed);
    }
    const autoOthers = [...autoPanes, ...(input.transient ?? [])];
    const autoAlloc = allocatePanes(autoOthers, autoBudgetLeft);
    for (const p of autoOthers) {
      const h = autoAlloc.get(p.id);
      if (h !== undefined && h < Math.min(p.natural, p.cap)) {
        paneCaps.set(p.id, h);
      }
    }
  }
  return { dockMax, promptLimit, paneCaps, paneHeights };
}

/** Snapshot of one active resizable pane taken at the start of a drag. */
export interface DragPaneState {
  id: ResizablePane;
  /** Rendered border-box height at pointerdown. */
  height: number;
  /** Minimum height this pane can shrink to. */
  floor: number;
  /** Whether this pane is currently overflowing / clamped (so a budget change would shift it). */
  clamped: boolean;
}

/**
 * Computes the next `DockManual` while dragging the handle above `target` by
 * `dy` pixels (`dy < 0` drags up to grow `target`; `dy > 0` drags down to
 * shrink `target`). `active` lists all currently open resizable panes in
 * top-to-bottom order (`pin`, `side`, `prompt`).
 *
 * Because #dock is anchored to the bottom of the window, keeping panes below
 * `target` steady makes the dragged handle track the pointer 1:1. Panes above
 * `target` yield toward their floors if growing `target` hits `hardBudget`.
 */
export function dragDockPane(input: {
  target: ResizablePane;
  dy: number;
  startManual: DockManual;
  /** Active resizable panes in top-to-bottom order at pointerdown. */
  active: readonly DragPaneState[];
  hardBudget: number;
}): DockManual {
  const index = input.active.findIndex((p) => p.id === input.target);
  if (index === -1) return { ...input.startManual };
  const targetPane = input.active[index] as DragPaneState;
  const above = input.active.slice(0, index);
  const below = input.active.slice(index + 1);

  const belowHeight = below.reduce((sum, p) => sum + p.height, 0);
  const aboveFloors = above.reduce((sum, p) => sum + p.floor, 0);
  const maxTarget = Math.max(
    targetPane.floor,
    Math.floor(input.hardBudget - belowHeight - aboveFloors),
  );
  const nextHeight = Math.round(
    Math.max(
      targetPane.floor,
      Math.min(maxTarget, targetPane.height - input.dy),
    ),
  );

  const next: DockManual = { ...input.startManual, [input.target]: nextHeight };

  // Lock any clamped pane below `target` at its starting height so moving this
  // handle neither grows nor shrinks panes underneath the cursor.
  for (const p of below) {
    if (next[p.id] === undefined && p.clamped) {
      next[p.id] = Math.round(p.height);
    }
  }

  // If manually sized panes above `target` would push past hardBudget, trim
  // them from closest to farthest so the handle being dragged wins 1:1.
  let used = nextHeight + belowHeight;
  for (const p of above) {
    used += next[p.id] !== undefined ? (next[p.id] as number) : p.floor;
  }
  let excess = used - input.hardBudget;
  for (let i = above.length - 1; i >= 0 && excess > 0; i--) {
    const p = above[i] as DragPaneState;
    const m = next[p.id];
    if (m === undefined) continue;
    const cut = Math.min(excess, Math.max(0, m - p.floor));
    next[p.id] = Math.round(m - cut);
    excess -= cut;
  }

  return next;
}
