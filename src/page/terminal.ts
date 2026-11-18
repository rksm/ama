// The terminal block on the conversation page: the pane's text with its
// colors. For an agent without a transcript to show, it holds the pane's
// recent lines. For the others, the "Show terminal" switch shows the pane's
// visible text. A runner's agent has no pane, so the block stays empty.
//
// The block reads the pane again after each change of Herdr's state, and
// polls while the agent works. Reads go one at a time, and none go while the
// page is hidden. When the agent is gone, or a read fails, the block keeps
// its last text.

import { renderAnsi } from "./ansi.ts";

export type Source = "visible" | "recent";

/** What the block needs to know about the page and the agent. */
export interface TerminalState {
  /** False when the page has no transcript to show. Undefined before the first page. */
  transcript: boolean | undefined;
  /** Herdr's agent_status. Null before the agent is known, and when it is gone. */
  status: string | null;
  /** The agent's machine is reached over SSH, so it polls less often. */
  remote: boolean;
  /** The agent has a pane to read. A runner's agent has none. */
  pane: boolean;
}

/** The switch's state, the same for all conversation pages. */
const STORAGE_KEY = "herdr-dashboard-show-terminal";

/**
 * Sets up the block and the switch. `read` returns the pane's text with ANSI
 * colors, or throws. The page calls `update` on each change of its state.
 */
export function terminalBlock(
  block: HTMLElement,
  toggle: HTMLInputElement,
  read: (source: Source) => Promise<string>,
): { update: (state: TerminalState) => void } {
  try {
    toggle.checked = localStorage.getItem(STORAGE_KEY) === "on";
  } catch {
    // Storage is unavailable: the switch starts off.
  }

  let state: TerminalState = {
    transcript: undefined,
    status: null,
    remote: false,
    pane: true,
  };
  /** What the block shows, or null when it shows nothing. */
  let source: Source | null = null;
  /** The text that the block shows, so an unchanged screen keeps its nodes and a selection in it. */
  let shown = "";
  let reading = false;
  /** Something changed during a read: read again when it ends. */
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function update(next: TerminalState): void {
    const before = { source, status: state.status };
    state = next;
    source = !state.pane
      ? null
      : state.transcript === false
        ? "recent"
        : state.transcript && toggle.checked
          ? "visible"
          : null;
    if (source !== before.source) {
      // The old text belongs to the other source. CSS hides an empty block.
      block.replaceChildren();
      shown = "";
    }
    if (source !== before.source || state.status !== before.status) load();
  }

  async function load(): Promise<void> {
    clearTimeout(timer);
    if (reading) {
      again = true;
      return;
    }
    if (!source || !state.status || document.visibilityState === "hidden") {
      return;
    }
    reading = true;
    const wanted = source;
    let text: string | undefined;
    try {
      text = await read(wanted);
    } catch (err) {
      // A failed read keeps the last screen, such as when the pane closed
      // during the read. Only an empty block shows the error.
      if (!shown) {
        text = `Could not read the pane: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    reading = false;
    // An answer for the other source comes too late.
    if (text !== undefined && wanted === source && text !== shown) {
      renderAnsi(block, text);
      shown = text;
    }
    if (again) {
      again = false;
      load();
    } else if (state.status === "working") {
      timer = setTimeout(load, state.remote ? 10_000 : 2_000);
    }
  }

  toggle.addEventListener("change", () => {
    try {
      localStorage.setItem(STORAGE_KEY, toggle.checked ? "on" : "off");
    } catch {
      // Storage is unavailable: the switch lasts until the page reloads.
    }
    update(state);
  });
  // Hiding the page stops the polls. Showing it reads the pane again.
  document.addEventListener("visibilitychange", load);

  return { update };
}
