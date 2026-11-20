// The side panel: one agent's conversation page, docked at the right of
// every page of the dashboard, such as a meta agent's while Robert looks at
// the app that it changes. side-panel-agent picks the agent from all agents,
// and the overview's palette offers the selected one. The flap
// at the panel's edge opens and closes it on a click and resizes it on a
// drag, and the command side-panel opens and focuses it, or closes it from
// inside. focus-side-panel and focus-main-window move the focus between the
// panel and the page around it, as between two windows, and keep the panel
// open. localStorage carries the panel from page to page.
//
// The panel frames the conversation page, which works there as on its own
// (refuseFrame in start.ts lets it run). A closed panel holds no page, so
// that its agent counts as read only while Robert sees it.

import { type AgentsJson, ALL_STATUSES, STATUS } from "../view/view.ts";
import { openPalette } from "./palette.ts";
import { watchInput } from "./reload.ts";

const SAVED = "ama-side-panel";

interface SidePanel {
  /** The conversation page's path, such as /agents/storm/abc. */
  url: string;
  title: string;
  open: boolean;
  width: number;
}

/** Whether this page runs inside the side panel of another page. */
export const inSidePanel = window.top !== window.self;

let state: SidePanel | null = null;
let flap: HTMLButtonElement | null = null;
let frame: HTMLIFrameElement | null = null;
/**
 * What had the focus on the page around the panel when the panel took it,
 * such as the prompt box, which focus-main-window gives it back to. The
 * panel's own page keeps its focus by itself.
 */
let mainFocus: HTMLElement | null = null;

/** The saved panel, or null for one that is missing or names no conversation page. */
function readSaved(): SidePanel | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED) ?? "null");
    // Only a path on this server: the frame runs with the page's rights.
    if (typeof saved?.url !== "string" || !isConversation(saved.url))
      return null;
    return saved as SidePanel;
  } catch {
    return null;
  }
}

const isConversation = (path: string) =>
  path.startsWith("/agents/") || path.startsWith("/closed/");

function save(): void {
  localStorage.setItem(SAVED, JSON.stringify(state));
}

/** Shows the saved panel's flap, and the panel when it is open. Call it once per page. */
export function startSidePanel(): void {
  if (inSidePanel) return;
  state = readSaved();
  render();
  window.addEventListener("resize", render);
  window.addEventListener("message", (e) => {
    if (e.source !== frame?.contentWindow) return;
    if (e.data === "close-side-panel") setOpen(false);
    else if (e.data === "focus-main-window") takeFocusBack();
    else if (typeof e.data?.title === "string" && state) {
      state.title = e.data.title;
      save();
      render();
    }
  });
  document.addEventListener("focusout", (e) => {
    if (e.relatedTarget === frame && e.target instanceof HTMLElement)
      mainFocus = e.target;
  });
}

/** Opens an agent's conversation page in the panel, and focuses it. */
export function showInSidePanel(url: string, title: string): void {
  if (inSidePanel) {
    // The panel's page goes there itself, and keeps the focus. The page
    // around it notes the new page's address when it loads.
    window.parent.postMessage({ title }, location.origin);
    location.assign(url);
    return;
  }
  if (state?.url !== url) {
    frame?.remove();
    frame = null;
  }
  state = { width: 560, ...state, url, title, open: true };
  save();
  render();
  focusAfterKey();
}

/**
 * The command side-panel-agent: lists every agent in the palette, and shows
 * the picked one in the panel. Returns why it lists none.
 */
export async function pickSidePanelAgent(): Promise<string | null> {
  const all = new URLSearchParams({
    status: ALL_STATUSES.join(","),
    stale: "show",
  });
  const res = await fetch(`/api/agents?${all}`);
  if (!res.ok) return `Could not list the agents: ${await res.text()}`;
  const { groups } = (await res.json()) as AgentsJson;
  const agents = groups.flatMap((group) => group.agents);
  if (!agents.length) return "No agents";
  const entries = agents.map((agent) => {
    const title = `${agent.workspaceLabel} · ${agent.tabLabel || agent.pane}`;
    const url = `/agents/${encodeURIComponent(agent.machine)}/${encodeURIComponent(agent.pane)}`;
    return {
      label: title,
      detail: [STATUS[agent.status].label, agent.machine, agent.work]
        .filter(Boolean)
        .join(" · "),
      run: () => showInSidePanel(url, title),
    };
  });
  openPalette(entries, "Show an agent in the side panel");
  return null;
}

/**
 * The command side-panel: opens the panel and focuses it, or closes it when
 * it has the focus. Returns false when no agent has been picked.
 */
export function toggleSidePanel(): boolean {
  if (inSidePanel) {
    leaveSidePanel();
    return true;
  }
  if (state?.open && document.activeElement === frame) {
    setOpen(false);
    return true;
  }
  return focusSidePanel();
}

/**
 * The command focus-side-panel: opens the panel when it is closed, and
 * focuses it. Returns false when no agent has been picked.
 */
export function focusSidePanel(): boolean {
  if (inSidePanel) return true;
  if (!state) return false;
  setOpen(true);
  focusAfterKey();
  return true;
}

/** The command focus-main-window: gives the focus to the page around the panel. */
export function focusMainWindow(): void {
  if (inSidePanel)
    window.parent.postMessage("focus-main-window", location.origin);
}

/** Takes the focus from the panel, back to what had it before, if anything. */
function takeFocusBack(): void {
  mainFocus?.focus();
  mainFocus = null;
  // What had the focus may take it no more, as the field of the palette that
  // picked the panel's agent. Chrome leaves the focus in the frame on
  // frame.blur() and on window.focus(), so the flap takes it and lets it go:
  // then this page has the focus, and nothing in it.
  if (document.activeElement === frame) {
    flap?.focus();
    flap?.blur();
  }
}

/**
 * Focuses the frame once the key that asked for it is up. A frame that
 * takes the focus during the keydown gets the key's character, such as the
 * s of C-x w s, in its prompt box.
 */
function focusAfterKey(): void {
  addEventListener("keyup", () => frame?.focus(), {
    once: true,
    capture: true,
  });
}

/** Asks the page around the panel to close it. */
function leaveSidePanel(): void {
  window.parent.postMessage("close-side-panel", location.origin);
}

/**
 * Goes to another page, as a conversation page's back does. Inside the
 * panel, a page other than a conversation closes the panel instead, so the
 * panel never holds the overview.
 */
export function goTo(url: string, replace = false): void {
  if (inSidePanel && !isConversation(new URL(url, location.href).pathname))
    leaveSidePanel();
  else if (replace) location.replace(url);
  else location.assign(url);
}

function setOpen(open: boolean): void {
  if (!state) return;
  state.open = open;
  save();
  render();
}

/** Makes the flap and the frame match the state. */
function render(): void {
  if (!state) return;
  if (!flap) {
    flap = document.createElement("button");
    flap.type = "button";
    flap.className = "side-flap";
    document.body.append(flap);
    wireFlap(flap);
  }
  state.width = Math.max(280, Math.min(state.width, innerWidth - 160));
  const width = state.open ? state.width : 0;
  document.documentElement.style.setProperty("--side-panel", `${width}px`);
  flap.textContent = `${state.open ? "›" : "‹"} ${state.title}`;
  flap.title = `${state.open ? "Close" : "Open"} the side panel; drag to resize it`;
  if (!state.open) {
    frame?.remove();
    frame = null;
    return;
  }
  if (!frame) {
    frame = document.createElement("iframe");
    // The ID lets a reload of the page give the focus back to the panel.
    frame.id = "side-panel";
    frame.className = "side-panel";
    frame.src = state.url;
    // The panel follows a link to another conversation, such as a subagent's.
    frame.addEventListener("load", () => {
      if (frame?.contentWindow) watchInput(frame.contentWindow);
      const path = frame?.contentWindow?.location.pathname ?? "";
      if (state && isConversation(path)) {
        state.url = path + (frame?.contentWindow?.location.search ?? "");
        save();
      }
    });
    document.body.append(frame);
  }
  frame.title = state.title;
}

/** A click opens or closes the panel; a drag of the open panel's flap resizes it. */
function wireFlap(flap: HTMLButtonElement): void {
  let dragged = false;
  flap.addEventListener("pointerdown", (down) => {
    if (!state?.open) return;
    down.preventDefault();
    flap.setPointerCapture(down.pointerId);
    dragged = false;
    // The frame takes no pointer events meanwhile, so it does not catch the drag.
    document.documentElement.classList.add("side-panel-drag");
    const move = (e: PointerEvent) => {
      if (!state || Math.abs(e.clientX - down.clientX) < 4) return;
      dragged = true;
      state.width = innerWidth - e.clientX;
      render();
    };
    const up = () => {
      flap.removeEventListener("pointermove", move);
      document.documentElement.classList.remove("side-panel-drag");
      if (dragged) save();
    };
    flap.addEventListener("pointermove", move);
    flap.addEventListener("pointerup", up, { once: true });
    flap.addEventListener("pointercancel", up, { once: true });
  });
  flap.addEventListener("click", () => {
    if (dragged) {
      dragged = false;
    } else if (state) {
      setOpen(!state.open);
      if (state.open) frame?.focus();
    }
  });
}
