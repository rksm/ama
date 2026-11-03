// What every page does first: it refuses to run in a frame, and it shows the
// theme that the overview saved. The overview and the closed page also share
// config.yaml's width.

/**
 * Stops the page's script when the page runs inside a frame. Another site
 * could load a page in an invisible frame and trick Robert into clicking its
 * buttons; the framed page's requests would pass the server's Origin check.
 * Every action needs the page's script, and a sandboxed frame sends
 * `Origin: null`, which the server refuses.
 */
export function refuseFrame(): void {
  if (window.top === window.self) return;
  document.body.textContent = `This page does not run inside a frame. Open ${location.href} directly.`;
  throw new Error("the page refuses to run inside a frame");
}

/** The localStorage key of the overview's saved view, which holds the theme. */
export const SAVED_VIEW = "herdr-dashboard-view";

/** Shows the theme "light" or "dark". Anything else follows the system's theme. */
export function showTheme(theme: unknown): void {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

export function showSavedTheme(): void {
  showTheme(savedView().theme);
}

/** Sets config.yaml's max-width in pixels. Anything else uses the full window. */
export function showMaxWidth(maxWidth: unknown): void {
  const main = document.querySelector("main");
  if (main)
    main.style.maxWidth =
      typeof maxWidth === "number" ? `${maxWidth}px` : "none";
}

/** The closed page does not follow config.yaml live. It takes the width that the overview saw last. */
export function showSavedMaxWidth(): void {
  showMaxWidth(savedView().maxWidth);
}

function savedView(): { theme?: unknown; maxWidth?: unknown } {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "{}") ?? {};
  } catch {
    // Storage is unavailable: the page uses its defaults.
    return {};
  }
}
