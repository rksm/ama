// The host that the bootstrap creates once and passes to each attached logic
// (APP.org, "The bootstrap"). All long-lived objects and plain tab state live
// here so they survive a hot swap of the logic.

import type { EventEmitter } from "node:events";
import type { BaseWindow, IpcMainInvokeEvent, WebContentsView } from "electron";
import type { AppSettings } from "../shared/app.ts";
import type { TabsState } from "./tabs.ts";

/** The persistent Chromium session partition shared by all dashboard tabs. */
export const PARTITION = "persist:ama";

/** The IPC channel used strictly between the strip view and the logic. */
export const STRIP_IPC = "ama:strip";

/** A notice shown in the strip by the bootstrap (e.g. attach failure or outdated bootstrap). */
export interface AppNotice {
  kind: "error" | "update";
  text: string;
}

/** The host passed to the logic's `attach(host, signal)`. */
export interface AppHost {
  /** The single application window. */
  readonly window: BaseWindow;
  /** The local tab strip view across the top of the window. */
  readonly strip: WebContentsView;
  /** Live tab views, keyed by tab ID. */
  readonly views: Map<string, WebContentsView>;
  /** All tab state as plain data, preserved across logic swaps. */
  tabs: TabsState;
  /** Settings read from `ama app --settings` at launch. */
  readonly settings: AppSettings;
  /** The backend's origin URL (e.g. `http://127.0.0.1:4781`). */
  readonly backend: URL;
  /** The app's data folder (`app.getPath("userData")`). */
  readonly dataDir: string;
  /** Absolute path to the compiled preload script (`preload.cjs`). */
  readonly preload: string;
  /** Persistent Chromium partition name (`persist:ama`). */
  readonly partition: string;
  /** URLs queued from launch arguments or a second instance, drained by logic. */
  readonly pendingUrls: string[];
  /** Current bootstrap notice shown in the strip, or null. */
  notice: AppNotice | null;
  /** Serializes session file writes across logic swaps. */
  sessionWrite: Promise<void>;
  /**
   * Internal emitter for bootstrap-to-logic notifications:
   * - `"notice"`: `host.notice` changed
   * - `"open-urls"`: new URLs were pushed to `host.pendingUrls`
   */
  readonly events: EventEmitter;
  /** Shows or clears a notice in the strip. */
  showNotice(notice: AppNotice | null): void;
  /**
   * Adds `listener` to `emitter` for `event`, and removes it automatically
   * when the current logic's signal aborts. Returns a cleanup function to
   * detach earlier (for example, when a tab closes).
   */
  on<Args extends unknown[]>(
    emitter: {
      on(event: never, listener: (...args: Args) => void): unknown;
      removeListener(event: never, listener: (...args: Args) => void): unknown;
    },
    event: string,
    listener: (...args: Args) => void,
  ): () => void;
  /**
   * Answers `ipcMain.handle(channel, handler)`, and removes the handler
   * automatically when the current logic's signal aborts.
   */
  handle(
    channel: string,
    handler: (
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ) => unknown | Promise<unknown>,
  ): void;
}
