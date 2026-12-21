// Scroll-direction helper for following the bottom of a conversation page
// (conversation.ts). An upward wheel, touch swipe, or scrollbar drag can leave
// scrollTop inside atBottom()'s 40 px margin — either on a small gesture or on
// the first animation frames of Chromium's smooth wheel scroll — so the scroll
// listener re-pins only when the scroll actually moved down toward the bottom.

/** Distance from the bottom that still counts as the bottom, in pixels. */
export const BOTTOM_MARGIN = 40;

/** The scroller's vertical position and maximum scrollTop, in pixels. */
export interface ScrollPlace {
  top: number;
  max: number;
}

/** Reads the scroller's current position and scrollable range. */
export function scrollPlace(
  el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
): ScrollPlace {
  return {
    top: el.scrollTop,
    max: Math.max(0, el.scrollHeight - el.clientHeight),
  };
}

/** Whether `place` is within `BOTTOM_MARGIN` of the bottom. */
export function isAtBottom(place: ScrollPlace): boolean {
  return place.max - place.top <= BOTTOM_MARGIN;
}

/**
 * Whether a scroll from `before` to `now` moved down toward the bottom.
 * Upward scrolls and browser clamps when content shrinks have `now.top <=
 * before.top`. CSS scroll anchoring (when an off-screen `content-visibility`
 * block above expands) and older-page prepends raise `top` and `max` together,
 * keeping `max - top` unchanged (within 1 px of sub-pixel rounding).
 */
export function scrolledDown(before: ScrollPlace, now: ScrollPlace): boolean {
  if (now.top <= before.top) return false;
  if (now.max === before.max) return true;
  const beforeGap = Math.max(0, before.max - before.top);
  const nowGap = Math.max(0, now.max - now.top);
  return nowGap < beforeGap - 1;
}
