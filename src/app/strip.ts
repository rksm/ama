// Local HTML pages owned by the logic (BRIEF.org, "Tabs and the strip" and
// "Links, navigation, permissions, and Chrome features"):
// 1. The Emacs tab-bar-mode strip (mockup 2): 30 px flat Iosevka segments on
//    --hdr, 1 px dividers, selected tab in --ml with a 2 px --focus top bar,
//    blocked/working/unread marks with counts, muted unloaded tabs without marks,
//    a + segment, and flat right-aligned notice segments.
// 2. The local page shown when a tab fails to load while the backend is down.

import type { TabMarks } from "../shared/app.ts";
import { iosevkaFontFaces } from "./fonts.ts" with { type: "macro" };
import {
  type AppNotice,
  STRIP_HEIGHT,
  TITLEBAR_OVERLAY_COLORS,
} from "./host.ts";

/** One tab's data as rendered in the strip. */
export interface StripTab {
  id: string;
  title: string;
  selected: boolean;
  loaded: boolean;
  marks: TabMarks | null;
}

/** Snapshot pushed from logic.ts to the strip view over STRIP_IPC. */
export interface StripState {
  tabs: StripTab[];
  notice: AppNotice | null;
  backendDown: boolean;
  theme: "light" | "dark" | null;
  /** Extra left padding in pixels (e.g. for macOS traffic lights when not fullscreen). */
  leftInset: number;
}

const IOSEVKA_CSS = iosevkaFontFaces();

/** Encodes an HTML string as a base64 data: URL for a local WebContentsView. */
export function htmlDataUrl(html: string): string {
  return `data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`;
}

/** The Emacs tab-bar-mode strip document (mockup 2). */
export function stripPageUrl(): string {
  return htmlDataUrl(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
${IOSEVKA_CSS}
:root {
  color-scheme: light dark;
  --bg: light-dark(#f7f8fa, #1f2329);
  --text: light-dark(${TITLEBAR_OVERLAY_COLORS.light.symbolColor}, ${TITLEBAR_OVERLAY_COLORS.dark.symbolColor});
  --dim: light-dark(#5f6874, #868f9b);
  --dim-raised: light-dark(#5f6874, #959eaa);
  --ml: light-dark(#a6bcd5, #2e4057);
  --ml-text: light-dark(#0f1a26, #e8eef5);
  --ml-dim: light-dark(#27384b, #b4c1d0);
  --ml-sep: light-dark(#859fbe, #46607f);
  --ml-hover: light-dark(#b6c8dd, #37506d);
  --hdr: light-dark(${TITLEBAR_OVERLAY_COLORS.light.color}, ${TITLEBAR_OVERLAY_COLORS.dark.color});
  --hdr-sep: light-dark(#cdd4dd, #3a424c);
  --sel: light-dark(#e1e8f1, #2a3441);
  --focus: light-dark(#14202e, #e8eef5);
  --blocked: light-dark(#b3352a, #f2777a);
  --needs: light-dark(#8f5200, #f0b35c);
  --unread: light-dark(#0a6cff, #4c9dff);
  --working: light-dark(#1a65a8, #6cb6ff);
  --mono: "Iosevka", ui-monospace, monospace;
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }

* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--hdr);
  color: var(--text);
  font: 400 13.5px / 1 var(--mono);
  user-select: none;
}

.strip {
  height: ${STRIP_HEIGHT}px;
  width: 100%;
  background: var(--hdr);
  border-bottom: 1px solid var(--hdr-sep);
  display: flex;
  align-items: stretch;
  position: relative;
  -webkit-app-region: drag;
  padding-left: max(var(--left-inset, 0px), env(titlebar-area-x, 0px));
  padding-right: max(
    0px,
    calc(100% - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100%))
  );
}
.strip button {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 0;
  margin: 0;
  cursor: pointer;
}
.tabs {
  display: flex;
  align-items: stretch;
  min-width: 0;
  flex: 0 1 auto;
  overflow: clip visible;
}
.strip.has-left-inset .tab:first-child {
  border-left: 1px solid var(--hdr-sep);
}
.tab {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 6px 0 11px;
  border-right: 1px solid var(--hdr-sep);
  color: var(--text);
  min-width: 0;
  max-width: 240px;
  flex: 0 1 auto;
  overflow: hidden;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.strip.many .tab {
  flex: 1 1 170px;
  min-width: 0;
  max-width: 170px;
  padding: 0 4px 0 7px;
  gap: 4px;
}
.tab:hover:not(.selected) {
  background: var(--sel);
}
.strip.is-dragging,
.strip.is-dragging .tab {
  cursor: grabbing;
}
.strip.is-dragging .tab-close {
  pointer-events: none;
}
.tab.dragging {
  opacity: 0.72;
}
.tab.selected {
  background: var(--ml);
  color: var(--ml-text);
  font-weight: 600;
  border-right-color: var(--ml-sep);
  box-shadow: inset 0 2px 0 var(--focus);
  margin-bottom: -1px;
  padding-bottom: 1px;
  z-index: 2;
}
.tab.selected .tab-close {
  color: var(--ml-dim);
}
.tab.selected .tab-close:hover {
  color: var(--ml-text);
  background: var(--ml-hover);
}
.tab.has-unread:not(.selected) {
  font-weight: 500;
}
.tab.has-blocked:not(.selected) {
  background: color-mix(in srgb, var(--blocked) 9%, var(--hdr));
  box-shadow: inset 0 2px 0 var(--blocked);
  font-weight: 500;
}
.tab.has-blocked:not(.selected):hover {
  background: color-mix(in srgb, var(--blocked) 14%, var(--sel));
}
.tab.unloaded {
  color: var(--dim-raised);
}
.tab.unloaded .tab-title {
  opacity: 0.72;
}

.marks {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.mark-unread {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--unread);
  flex: none;
}
.mark-blocked {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 1px;
  background: var(--blocked);
  flex: none;
}
.mark-working {
  display: inline-block;
  width: 7px;
  height: 8px;
  clip-path: polygon(0 0, 100% 50%, 0 100%);
  background: var(--working);
  flex: none;
}
.mark-count {
  font: 600 11px / 1 var(--mono);
  margin-left: -1px;
}
.mark-count.blocked { color: var(--blocked); }
.mark-count.unread { color: var(--unread); }
.mark-count.working { color: var(--working); }

.tab-title {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* The tab's place, which M-1 to M-9 go to (select-tab-N). */
.tab-title[data-number]::before {
  content: attr(data-number) ": ";
}

.icon-svg {
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.tab-close {
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dim-raised);
}
.strip.many .tab-close {
  width: 16px;
  height: 16px;
}
.tab-close:hover {
  color: var(--text);
  background: light-dark(rgb(28 34 42 / 0.08), rgb(213 219 226 / 0.1));
}
.tab-close .icon-svg {
  width: 11px;
  height: 11px;
}

.new-tab {
  flex: none;
  width: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dim-raised);
  border-right: 1px solid var(--hdr-sep);
  -webkit-app-region: no-drag;
}
.new-tab:hover {
  color: var(--text);
  background: var(--sel);
}
.new-tab .icon-svg {
  width: 14px;
  height: 14px;
}

.strip-spacer {
  flex: 1 0 48px;
  min-width: 48px;
}

.strip-notice {
  flex: none;
  display: none;
  align-items: center;
  gap: 0.7ch;
  padding: 0 1.4ch;
  border-left: 1px solid var(--hdr-sep);
  border-right: 1px solid var(--hdr-sep);
  font: 600 13px / 1 var(--mono);
  white-space: nowrap;
  max-width: 45%;
  -webkit-app-region: no-drag;
}
.strip-notice[data-kind="down"],
.strip-notice[data-kind="error"] {
  display: inline-flex;
  background: var(--blocked);
  color: var(--bg);
  border-left-color: var(--blocked);
}
.strip-notice[data-kind="update"] {
  display: inline-flex;
  background: color-mix(in srgb, var(--needs) 20%, var(--hdr));
  color: var(--needs);
  box-shadow: inset 0 2px 0 var(--needs);
}
.strip-notice-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.strip-dismiss {
  flex: none;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0.85;
}
.strip-dismiss:hover { opacity: 1; }
.strip-dismiss .icon-svg { width: 11px; height: 11px; }
.strip-dismiss[hidden] { display: none; }
</style>
</head>
<body>
<div class="strip" id="strip" role="tablist">
  <div class="tabs" id="tabs"></div>
  <button type="button" class="new-tab strip-new" id="new-tab" aria-label="New tab" title="New tab (C-x t 2)">
    <svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
  </button>
  <div class="strip-spacer" id="strip-spacer" aria-hidden="true"></div>
  <div class="strip-notice" id="notice" role="status">
    <span class="strip-notice-text" id="notice-text"></span>
    <button type="button" class="strip-dismiss" id="notice-dismiss" aria-label="Dismiss notice" title="Dismiss" hidden>
      <svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>
  </div>
</div>
<script>
(() => {
  const bridge = window.amaStrip;
  if (!bridge) return;
  const stripEl = document.getElementById("strip");
  const tabsEl = document.getElementById("tabs");
  const newBtn = document.getElementById("new-tab");
  const noticeEl = document.getElementById("notice");
  const noticeText = document.getElementById("notice-text");
  const dismissBtn = document.getElementById("notice-dismiss");
  const CLOSE_SVG = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  const DRAG_THRESHOLD = 5;
  let drag = null;
  let suppressClick = false;
  let lastLeftInset = 0;

  function applyTheme(theme) {
    if (theme === "light" || theme === "dark") {
      document.documentElement.dataset.theme = theme;
    } else {
      delete document.documentElement.dataset.theme;
    }
  }

  function applyInsets(leftInset) {
    const px = Number.isFinite(leftInset) && leftInset > 0 ? Math.round(leftInset) : 0;
    lastLeftInset = px;
    stripEl.style.setProperty("--left-inset", px + "px");
    const wco = navigator.windowControlsOverlay;
    const wcoLeft = wco && wco.visible ? wco.getTitlebarAreaRect().x : 0;
    stripEl.classList.toggle("has-left-inset", px > 0 || wcoLeft > 0);
  }

  if (navigator.windowControlsOverlay) {
    navigator.windowControlsOverlay.addEventListener("geometrychange", () => {
      applyInsets(lastLeftInset);
    });
  }

  function appendMarks(parent, tab, many) {
    if (!tab.loaded || !tab.marks) return;
    // A logic before the working mark kept marks without it.
    const { blocked = 0, working = 0, unread = 0 } = tab.marks;
    if (!blocked && !working && !unread) return;
    const wrap = document.createElement("span");
    wrap.className = "marks";
    wrap.setAttribute("aria-hidden", "true");
    // A mark shows its count when it counts more than one agent, or when
    // another mark follows it.
    function add(kind, n, showCount) {
      if (n === 0) return;
      const mark = document.createElement("span");
      mark.className = "mark-" + kind;
      mark.title = n + " " + kind;
      wrap.appendChild(mark);
      if (!many && showCount) {
        const count = document.createElement("span");
        count.className = "mark-count " + kind;
        count.textContent = String(n);
        wrap.appendChild(count);
      }
    }
    add("blocked", blocked, blocked > 1 || working > 0 || unread > 0);
    add("working", working, working > 1 || unread > 0);
    add("unread", unread, unread > 1);
    parent.appendChild(wrap);
  }

  function render(state) {
    if (!state) return;
    applyTheme(state.theme);
    applyInsets(state.leftInset || 0);
    const tabs = state.tabs || [];
    const many = tabs.length >= 8;
    stripEl.classList.toggle("many", many);

    tabsEl.textContent = "";
    for (let index = 0; index < tabs.length; index++) {
      const tab = tabs[index];
      const unloaded = !tab.loaded;
      const blocked = !unloaded && tab.marks ? tab.marks.blocked : 0;
      const unread = !unloaded && tab.marks ? tab.marks.unread : 0;

      const el = document.createElement("div");
      el.className = "tab strip-tab";
      if (tab.selected) el.classList.add("selected");
      if (unloaded) el.classList.add("unloaded");
      if (blocked > 0) el.classList.add("has-blocked");
      if (unread > 0) el.classList.add("has-unread");
      if (drag && drag.moved && drag.id === tab.id) {
        el.classList.add("dragging");
      }
      el.setAttribute("role", "tab");
      el.setAttribute("aria-selected", tab.selected ? "true" : "false");
      el.dataset.tabId = tab.id;
      el.dataset.selected = String(Boolean(tab.selected));
      el.title = unloaded
        ? (tab.title || "Ama") + " (restored, not yet loaded)"
        : tab.title || "Ama";

      appendMarks(el, tab, many);

      const title = document.createElement("span");
      title.className = "tab-title strip-title";
      title.textContent = tab.title || "Ama";
      if (index < 9) title.dataset.number = String(index + 1);
      el.appendChild(title);

      const close = document.createElement("button");
      close.className = "tab-close strip-close";
      close.type = "button";
      close.title = "Close tab";
      close.setAttribute("aria-label", "Close " + (tab.title || "Ama"));
      close.innerHTML = CLOSE_SVG;
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        if (suppressClick) return;
        void bridge.call("close-tab", { id: tab.id });
      });
      el.appendChild(close);

      el.addEventListener("click", () => {
        if (suppressClick) return;
        void bridge.call("select-tab", { id: tab.id });
      });
      el.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          return;
        }
        if (e.button === 0 && !e.target.closest(".tab-close")) {
          drag = {
            id: tab.id,
            startX: e.clientX,
            moved: false,
            currentIndex: index,
          };
        }
      });
      el.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void bridge.call("close-tab", { id: tab.id });
        }
      });
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        void bridge.call("tab-menu", {
          id: tab.id,
          x: Math.round(e.clientX),
          y: Math.round(e.clientY),
        });
      });
      tabsEl.appendChild(el);
    }

    if (state.notice) {
      noticeEl.dataset.kind = state.notice.kind;
      noticeText.textContent = state.notice.text;
      dismissBtn.hidden = false;
    } else if (state.backendDown) {
      noticeEl.dataset.kind = "down";
      noticeText.textContent = "backend down \\u00b7 reconnecting\\u2026";
      dismissBtn.hidden = true;
    } else {
      delete noticeEl.dataset.kind;
      noticeText.textContent = "";
      dismissBtn.hidden = true;
    }
  }

  newBtn.addEventListener("click", () => {
    void bridge.call("new-tab", {});
  });
  dismissBtn.addEventListener("click", () => {
    void bridge.call("dismiss-notice", {});
  });
  function endDrag(refocus) {
    if (!drag) return false;
    const wasDrag = drag.moved;
    drag = null;
    stripEl.classList.remove("is-dragging");
    for (const el of tabsEl.querySelectorAll(".tab.dragging")) {
      el.classList.remove("dragging");
    }
    if (wasDrag) {
      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 0);
      if (refocus) void bridge.call("focus-tab", {});
    }
    return wasDrag;
  }

  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    if ((e.buttons & 1) === 0) {
      endDrag(true);
      return;
    }
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.startX) < DRAG_THRESHOLD) return;
      drag.moved = true;
      stripEl.classList.add("is-dragging");
      const active = tabsEl.querySelector(
        '.tab[data-tab-id="' + CSS.escape(drag.id) + '"]',
      );
      if (active) active.classList.add("dragging");
    }
    // Count only the OTHER tabs whose midpoint lies left of the pointer so
    // moveTabTo (which removes the dragged tab before reinserting) lands cleanly.
    const others = [...tabsEl.querySelectorAll(".tab")].filter(
      (el) => el.dataset.tabId !== drag.id,
    );
    if (others.length === 0) return;
    let target = 0;
    for (const el of others) {
      const rect = el.getBoundingClientRect();
      if (e.clientX > rect.left + rect.width / 2) {
        target++;
      }
    }
    if (target !== drag.currentIndex) {
      drag.currentIndex = target;
      void bridge.call("move-tab-to", { id: drag.id, toIndex: target });
    }
  });

  window.addEventListener("mouseup", (e) => {
    if (drag) {
      if (endDrag(true)) return;
    }
    if (
      e.button === 0 &&
      !e.target.closest(".tab, .new-tab, .strip-dismiss")
    ) {
      void bridge.call("focus-tab", {});
    }
  });

  window.addEventListener("blur", () => {
    endDrag(false);
  });

  bridge.on(render);
  void bridge.call("ready", {}).then(render);
})();
</script>
</body>
</html>`);
}

/** Escapes HTML text so untrusted URLs or error descriptions never inject markup. */
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Local page shown when a tab fails to load from the backend. */
export function offlinePageUrl(targetUrl: string, reason: string): string {
  return htmlDataUrl(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Backend unavailable — Ama</title>
<style>
${IOSEVKA_CSS}
:root {
  color-scheme: light dark;
  --bg: light-dark(#f7f8fa, #1f2329);
  --text: light-dark(#1c222a, #d5dbe2);
  --dim: light-dark(#5f6874, #868f9b);
  --hdr: light-dark(#e8ecf1, #272c33);
  --hdr-sep: light-dark(#cdd4dd, #3a424c);
  --needs: light-dark(#8f5200, #f0b35c);
  --mono: "Iosevka", ui-monospace, monospace;
}
html, body {
  height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 14px / 1.5 var(--mono);
  display: grid;
  place-items: center;
}
main {
  max-width: 520px;
  padding: 20px 24px;
  background: var(--hdr);
  border: 1px solid var(--hdr-sep);
}
h1 { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
p { margin: 6px 0; color: var(--dim); }
code { color: var(--needs); word-break: break-all; }
</style>
</head>
<body>
<main>
  <h1>The backend is down</h1>
  <p>Could not load <code>${escapeHtml(targetUrl)}</code> (${escapeHtml(reason)}).</p>
  <p>Retrying every 2 seconds. Press Ctrl+R or F5 to try now.</p>
</main>
</body>
</html>`);
}
