// The page timers that the key checks shorten, so that a check need not wait
// seconds for them. A check puts shorter lengths into localStorage under
// TIMERS (load in test/browser.ts). Robert's browser has none there, and
// each timer keeps its own length.

export const TIMERS = "ama-check-timers";

export type TimerName =
  | "reloadPause"
  | "streamDown"
  | "notice"
  | "openFocus"
  | "resend"
  | "avy";

/** The length of the timer `name`: `ms`, unless a check set it shorter. */
export function timerMs(name: TimerName, ms: number): number {
  try {
    const set = JSON.parse(localStorage.getItem(TIMERS) ?? "{}");
    return typeof set[name] === "number" ? set[name] : ms;
  } catch {
    return ms;
  }
}
