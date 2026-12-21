// The page side of Ama, the desktop app (BRIEF.org, "The bridge and the preload").
// Electron's preload gives window.amaApp to the dashboard's top frame only;
// in a browser, or in an artifact's frame, it is absent and appBridge()
// returns null.

import type { AppBridge } from "../shared/app.ts";

declare global {
  interface Window {
    amaApp?: AppBridge;
  }
}

/** The Ama app's bridge, or null in a browser. */
export function appBridge(): AppBridge | null {
  return typeof window !== "undefined" ? (window.amaApp ?? null) : null;
}
