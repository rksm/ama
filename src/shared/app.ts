// What the three sides of Ama, the desktop app, share (BRIEF.org, "Design of the desktop app"):
// the app's main process (src/app/), the dashboard's pages (src/page/), and
// the server (src/server/app.ts). The pages reach the app through the
// bridge, window.amaApp, which the app's preload gives the dashboard's top
// frame only. The server serves the app's logic and its stream.
//
// This module uses no Bun, Node, DOM, or Electron API, so every side can
// import it.

/** The commands that a page or the strip sends the app, with their arguments. */
export interface AppCommands {
  /** Opens a tab after the selected one with `address`, or the overview, and selects it. */
  "new-tab": { address?: string };
  /** Closes the tab that sends it. */
  "close-tab": Record<string, never>;
  /** Selects the tab `step` places away, round the strip, or the tab `id`. */
  "select-tab": { step: number } | { id: string };
  /** Moves the selected tab `step` places, stopping at either end. */
  "move-tab": { step: number };
  /** Opens the newest closed tab again, next to the selected one. */
  "reopen-tab": Record<string, never>;
  /** Closes every tab but the one that sends it. */
  "close-other-tabs": Record<string, never>;
  /** Answers the tabs, in the strip's order. */
  tabs: Record<string, never>;
  /** The tab's state changed: the app saves the session soon. */
  saved: Record<string, never>;
  /** The tab's status mark: its windows' unread and blocked agents. */
  marks: TabMarks;
  /** Answers the addresses that wait for the tab's active window (the event `visit`), and forgets them. */
  visits: Record<string, never>;
  /**
   * Writes `text` into a Markdown file and puts the file on the clipboard, so
   * that a paste in another app attaches it. Answers the file's name.
   */
  "copy-markdown-file": { text: string };
}

export type AppCommand = keyof AppCommands;

/** What each command answers. Commands that are not listed answer nothing. */
export interface AppAnswers {
  tabs: TabInfo[];
  visits: string[];
  "copy-markdown-file": string;
}

/** One tab, as the command `tabs` answers it. */
export interface TabInfo {
  id: string;
  title: string;
  selected: boolean;
}

/** A tab's status mark: counts of the agents among its windows' buffers. */
export interface TabMarks {
  unread: number;
  blocked: number;
  working: number;
}

/**
 * The events that the app sends a page. `snapshot`: write the reload
 * snapshot into sessionStorage now, since the app quits or closes the tab.
 * `rename`: run rename-tab, as the strip's tab menu asks. `visit`: show the
 * addresses of the command `visits` in the active window. An event carries
 * no data, so the page fetches them.
 */
export type AppEvent = "snapshot" | "rename" | "visit";

/**
 * The query parameter that marks a dashboard URL for the active window:
 * `ama open` adds it to the URL that it hands the app (src/cli.ts). The app
 * takes it off, and the selected tab's active window shows the address, where
 * a URL without it opens a tab (BRIEF.org, A8). Only a URL passes from a
 * second `ama app` to the one that runs, so the mark is a part of the URL.
 */
export const VISIT_PARAM = "ama-visit";

/** The bridge, as the preload gives it the dashboard's top frame. */
export interface AppBridge {
  call<C extends AppCommand>(
    command: C,
    args: AppCommands[C],
  ): Promise<C extends keyof AppAnswers ? AppAnswers[C] : undefined>;
  /** Calls `listener` on each `event`, until the returned function runs. */
  on(event: AppEvent, listener: () => void | Promise<void>): () => void;
}

/** The IPC channels between the preload and the main process. */
export const IPC = {
  /** ipcRenderer.invoke(CALL, command, args): a command of AppCommands. */
  call: "ama:call",
  /** ipcRenderer.sendSync(SEED): the tab's saved sessionStorage, or null. */
  seed: "ama:seed",
  /**
   * webContents.send(EVENT, event, ack): an AppEvent. Once the page's
   * listeners of the event settled, the preload answers
   * ipcRenderer.send(EVENT, ack), so the app knows when a snapshot is
   * written. A page without a listener of the event does not answer.
   */
  event: "ama:event",
} as const;

/**
 * The sessionStorage key that a restored or reopened tab's seed sets. The
 * frame checks its windows' agents once, and then removes it (BRIEF.org,
 * "App sessions").
 */
export const RESTORED_KEY = "ama-restored";

/** A tab's saved sessionStorage, as pairs of key and value. */
export type SavedStorage = [string, string][];

/** The settings that `ama app --settings` prints, from config.yaml's section app. */
export interface AppSettings {
  /** The backend's address, or null for http://127.0.0.1:4781. */
  url: string | null;
  /** The spellchecker's languages, such as en-US and de-DE. */
  spellcheck: string[];
}

/** The backend's address when config.yaml names none. */
export const DEFAULT_BACKEND = "http://127.0.0.1:4781";

/** The routes that the server serves the app. */
export const APP_ROUTES = {
  /**
   * GET: the logic's bundle, an ES module for Node, with electron left
   * external. Answers with the headers `X-Ama-Needs` (the logic's `NEEDS`
   * version) and `X-Ama-Hash` (the bundle's SHA-256 hex), so the bootstrap can
   * check the version before importing a bundle. With ?hash=H it answers only
   * that bundle, and 404 for another.
   */
  logic: "/api/app/logic",
  /**
   * GET: the app's stream (Server-Sent Events), with the query app-id,
   * code (the hash of the logic that runs), and bootstrap (the bootstrap's
   * version). It starts with a retry time and the event "code" (AppCode),
   * and carries the event "eval" with a token, as a page's stream does.
   */
  events: "/api/app/events",
} as const;

/** The event "code" of the app's stream: the logic that the server serves. */
export interface AppCode {
  /** The SHA-256 of the bundle's bytes, in hex. */
  hash: string;
  /** The bootstrap version that the logic needs (NEEDS in src/app/logic.ts). */
  needs: number;
}
