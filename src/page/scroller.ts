// The element that a page's content scrolls in: the page's root, inside
// its window (style.css). The document itself does not scroll, so a page
// measures its scroll position, its view, and its scroll padding against
// this element (WINDOWS.org, "Scrolling").

export const scroller = (): HTMLElement =>
  document.querySelector(".buffer") as HTMLElement;
