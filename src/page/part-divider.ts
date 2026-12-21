// The divider between the two parts of a page in one window, as the
// Routines page's Ledger and log book (routines-log.ts) and a conversation
// and its log of branches (log.ts) have. It looks as the frame's divider
// between windows (style.css).

/** The least width or height, in pixels, that a drag leaves a part, as the frame's divider does. */
const MIN_PART = 120;

type Shares = { beside?: number; stacked?: number };

/** What a page's parts share: where the shares live, and their defaults. */
export interface DividerRules {
  /** The localStorage key of the first part's share, per layout, which every window of the page shares. */
  key: string;
  /** The first part's share by default. */
  share: number;
  /** The least width that a drag leaves the first part side by side, which the page's CSS also keeps. */
  minFirst: number;
}

function readShares(key: string): Shares {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    const share = (n: unknown) =>
      typeof n === "number" && n > 0 && n < 1 ? n : undefined;
    return { beside: share(saved?.beside), stacked: share(saved?.stacked) };
  } catch {
    // A broken entry or no storage: the default shares.
    return {};
  }
}

function saveShares(key: string, shares: Shares): void {
  try {
    localStorage.setItem(key, JSON.stringify(shares));
  } catch {
    // No storage: the shares last until the view ends.
  }
}

/**
 * Lays out the parts `first` and `second` of the page `root` by their
 * shares, with `divider` between them: a drag moves it, also by touch, and
 * a double click puts it back at the default share. Each layout, side by
 * side and stacked (the root's flex-direction column), has its own share.
 * The divider takes no focus, so the part that has the keys keeps them.
 * The returned function adds a step to the first share for keyboard resizing.
 * lessismore: another window shows a drag's share only at its next resize
 * or mount. Revisit when two windows of one page side by side need it at once.
 */
export function dragDivider(
  root: HTMLElement,
  [first, divider, second]: [HTMLElement, HTMLElement, HTMLElement],
  signal: AbortSignal,
  rules: DividerRules,
): (step: number) => void {
  const layout = () =>
    getComputedStyle(root).flexDirection === "column" ? "stacked" : "beside";
  function show(shares: Shares): void {
    const stacked = layout() === "stacked";
    const share = shares[layout()] ?? rules.share;
    // Grows in hundredths, not fractions: a part alone, when the page hides
    // the other, fills its box only with a grow of 1 or more.
    first.style.flexGrow = String(share * 100);
    second.style.flexGrow = String((1 - share) * 100);
    divider.className = `part-divider ${stacked ? "column" : "row"}`;
    divider.setAttribute(
      "aria-orientation",
      stacked ? "horizontal" : "vertical",
    );
    divider.setAttribute("aria-valuenow", String(Math.round(share * 100)));
  }
  // The frame mounts the view in its window, so the layout is known now,
  // before a part restores its scroll.
  show(readShares(rules.key));
  const observer = new ResizeObserver(() => show(readShares(rules.key)));
  observer.observe(root);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });

  const bound = (share: number, size: number) => {
    const low = (layout() === "stacked" ? MIN_PART : rules.minFirst) / size;
    const high = Math.max(low, 1 - MIN_PART / size);
    return Math.min(Math.max(share, low), high);
  };
  divider.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const which = layout();
      const box = root.getBoundingClientRect();
      const [from, size] =
        which === "stacked" ? [box.top, box.height] : [box.left, box.width];
      const shares = readShares(rules.key);
      const move = (m: PointerEvent) => {
        const at =
          ((which === "stacked" ? m.clientY : m.clientX) - from) / size;
        shares[which] = bound(at, size);
        show(shares);
      };
      divider.setPointerCapture(e.pointerId);
      divider.addEventListener("pointermove", move);
      divider.addEventListener(
        "lostpointercapture",
        () => {
          divider.removeEventListener("pointermove", move);
          saveShares(rules.key, shares);
        },
        { once: true },
      );
    },
    { signal },
  );
  divider.addEventListener(
    "dblclick",
    () => {
      const shares = readShares(rules.key);
      delete shares[layout()];
      saveShares(rules.key, shares);
      show(shares);
    },
    { signal },
  );
  // A keyboard step changes the same share as a drag.
  return (step) => {
    const which = layout();
    const size = which === "stacked" ? root.clientHeight : root.clientWidth;
    if (!size) return;
    const shares = readShares(rules.key);
    shares[which] = bound((shares[which] ?? rules.share) + step, size);
    saveShares(rules.key, shares);
    show(shares);
  };
}
