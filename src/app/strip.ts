// Plain local HTML pages owned by the logic (APP.org, "Tabs and the strip"
// and "Links, navigation, and permissions"):
// 1. The plain tab strip (titles, close buttons, a new-tab button, and an
//    optional bootstrap notice; phase 3 replaces it with Robert's picked mockup).
// 2. The local page shown when a tab's load fails while the backend is down.

import type { AppNotice } from "./host.ts";

/** Height of the tab strip row in pixels. */
export const STRIP_HEIGHT = 36;

/** Extra height added to the strip view when a bootstrap notice is shown. */
export const NOTICE_HEIGHT = 28;

/** Snapshot pushed from logic.ts to the strip view over STRIP_IPC. */
export interface StripState {
  tabs: { id: string; title: string; selected: boolean }[];
  notice: AppNotice | null;
}

/** Encodes an HTML string as a data: URL for a local WebContentsView. */
export function htmlDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** The plain tab strip document (phase 1; replaced in phase 3). */
export function stripPageUrl(): string {
  return htmlDataUrl(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #1c1c1a;
    color: #e6e4de;
    font: 13px/1 system-ui, -apple-system, sans-serif;
    user-select: none;
  }
  .root {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
  }
  .bar {
    display: flex;
    align-items: stretch;
    height: ${STRIP_HEIGHT}px;
    padding: 4px 6px 0;
    gap: 4px;
    border-bottom: 1px solid #32322e;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .bar::-webkit-scrollbar { display: none; }
  .tabs {
    display: flex;
    align-items: stretch;
    gap: 4px;
    min-width: 0;
  }
  .strip-tab {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 220px;
    min-width: 80px;
    padding: 0 8px 0 10px;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: 6px 6px 0 0;
    background: #272724;
    color: #b7b4ac;
    cursor: pointer;
    flex-shrink: 1;
  }
  .strip-tab:hover { background: #30302c; color: #eceae4; }
  .strip-tab[data-selected="true"] {
    background: #141413;
    border-color: #3a3a35;
    color: #ffffff;
  }
  .strip-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 auto;
    min-width: 0;
  }
  .strip-close, .strip-new, .strip-dismiss {
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 14px;
    line-height: 1;
  }
  .strip-close {
    width: 18px;
    height: 18px;
    opacity: 0.7;
    flex-shrink: 0;
  }
  .strip-close:hover { background: #44443e; opacity: 1; }
  .strip-new {
    width: 26px;
    height: 26px;
    align-self: center;
    color: #b7b4ac;
    flex-shrink: 0;
  }
  .strip-new:hover { background: #30302c; color: #ffffff; }
  .strip-notice {
    display: none;
    align-items: center;
    justify-content: space-between;
    height: ${NOTICE_HEIGHT}px;
    padding: 0 10px;
    font-size: 12px;
    gap: 8px;
    border-bottom: 1px solid #32322e;
  }
  .strip-notice[data-kind="error"] { display: flex; background: #4a1e1e; color: #ffd7d7; }
  .strip-notice[data-kind="update"] { display: flex; background: #473714; color: #ffe7a8; }
  .strip-notice-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 auto;
  }
  .strip-dismiss { width: 20px; height: 20px; flex-shrink: 0; }
  .strip-dismiss:hover { background: rgba(255, 255, 255, 0.14); }
</style>
</head>
<body>
<div class="root">
  <div class="bar">
    <div class="tabs" id="tabs"></div>
    <button class="strip-new" id="new-tab" type="button" title="New tab">+</button>
  </div>
  <div class="strip-notice" id="notice">
    <span class="strip-notice-text" id="notice-text"></span>
    <button class="strip-dismiss" id="notice-dismiss" type="button" title="Dismiss">&times;</button>
  </div>
</div>
<script>
(() => {
  const bridge = window.amaStrip;
  if (!bridge) return;
  const tabsEl = document.getElementById("tabs");
  const newBtn = document.getElementById("new-tab");
  const noticeEl = document.getElementById("notice");
  const noticeText = document.getElementById("notice-text");
  const dismissBtn = document.getElementById("notice-dismiss");

  function render(state) {
    if (!state) return;
    tabsEl.textContent = "";
    for (const tab of state.tabs || []) {
      const el = document.createElement("div");
      el.className = "strip-tab";
      el.dataset.tabId = tab.id;
      el.dataset.selected = String(Boolean(tab.selected));

      const title = document.createElement("span");
      title.className = "strip-title";
      title.textContent = tab.title || "Ama";
      el.appendChild(title);

      const close = document.createElement("button");
      close.className = "strip-close";
      close.type = "button";
      close.title = "Close tab";
      close.textContent = "\\u00d7";
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        void bridge.call("close-tab", { id: tab.id });
      });
      el.appendChild(close);

      el.addEventListener("click", () => {
        void bridge.call("select-tab", { id: tab.id });
      });
      el.addEventListener("mousedown", (e) => {
        if (e.button === 1) e.preventDefault();
      });
      el.addEventListener("auxclick", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void bridge.call("close-tab", { id: tab.id });
        }
      });
      tabsEl.appendChild(el);
    }

    if (state.notice) {
      noticeEl.dataset.kind = state.notice.kind;
      noticeText.textContent = state.notice.text;
    } else {
      delete noticeEl.dataset.kind;
      noticeText.textContent = "";
    }
  }

  newBtn.addEventListener("click", () => {
    void bridge.call("new-tab", {});
  });
  dismissBtn.addEventListener("click", () => {
    void bridge.call("dismiss-notice", {});
  });
  document.addEventListener("mouseup", (e) => {
    if (
      e.button === 0 &&
      !e.target.closest(".strip-tab, .strip-new, .strip-dismiss")
    ) {
      void bridge.call("focus-tab", {});
    }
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
  html, body {
    height: 100%;
    margin: 0;
    background: #141413;
    color: #e6e4de;
    font: 14px/1.5 system-ui, -apple-system, sans-serif;
    display: grid;
    place-items: center;
  }
  main {
    max-width: 480px;
    padding: 24px 28px;
    background: #1f1f1c;
    border: 1px solid #32322e;
    border-radius: 10px;
  }
  h1 { font-size: 17px; margin: 0 0 8px; }
  p { margin: 6px 0; color: #b7b4ac; }
  code { color: #f2a93b; word-break: break-all; }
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
