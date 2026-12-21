// Sandboxed preload script (BRIEF.org, "The bridge and the preload"). Built as
// CommonJS by the package and changed only with the bootstrap, so it holds no
// logic of its own:
// - For the backend's top frame only: seeds sessionStorage synchronously from
//   IPC.seed before page scripts run, and exposes window.amaApp (AppBridge).
// - For the strip view's top frame only: exposes window.amaStrip on STRIP_IPC.

import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import { type AppBridge, type AppEvent, IPC } from "../shared/app.ts";
import { STRIP_IPC } from "./host.ts";

const BACKEND_PREFIX = "--ama-backend=";

if (window === window.top) {
  if (process.argv.includes("--ama-strip")) {
    contextBridge.exposeInMainWorld("amaStrip", {
      call: (action: string, args?: unknown): Promise<unknown> =>
        ipcRenderer.invoke(STRIP_IPC, action, args),
      on: (listener: (message: unknown) => void): (() => void) => {
        const wrapped = (_ev: IpcRendererEvent, message: unknown) => {
          listener(message);
        };
        ipcRenderer.on(STRIP_IPC, wrapped);
        return () => {
          ipcRenderer.removeListener(STRIP_IPC, wrapped);
        };
      },
    });
  } else {
    const arg = process.argv.find((a) => a.startsWith(BACKEND_PREFIX));
    const backendOrigin = arg ? arg.slice(BACKEND_PREFIX.length) : null;
    const path = window.location.pathname;
    if (
      backendOrigin &&
      window.location.origin === backendOrigin &&
      path !== "/api" &&
      !path.startsWith("/api/")
    ) {
      try {
        const seed: unknown = ipcRenderer.sendSync(IPC.seed);
        if (Array.isArray(seed)) {
          window.sessionStorage.clear();
          for (const entry of seed) {
            if (
              Array.isArray(entry) &&
              entry.length === 2 &&
              typeof entry[0] === "string" &&
              typeof entry[1] === "string"
            ) {
              window.sessionStorage.setItem(entry[0], entry[1]);
            }
          }
        }
      } catch {
        // Keep the bridge available even if sessionStorage is unavailable.
      }

      const listeners = new Map<AppEvent, Set<() => void | Promise<void>>>();
      ipcRenderer.on(
        IPC.event,
        async (
          _ev: IpcRendererEvent,
          received: unknown,
          ackToken?: unknown,
        ) => {
          const set =
            typeof received === "string"
              ? listeners.get(received as AppEvent)
              : undefined;
          if (!set || set.size === 0) return;
          await Promise.allSettled(
            [...set].map((fn) => Promise.resolve().then(() => fn())),
          );
          if (typeof ackToken === "string") {
            ipcRenderer.send(IPC.event, ackToken);
          }
        },
      );

      const bridge: AppBridge = {
        call: (command, args) => ipcRenderer.invoke(IPC.call, command, args),
        on: (event: AppEvent, listener: () => void | Promise<void>) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(listener);
          return () => {
            set.delete(listener);
          };
        },
      };
      contextBridge.exposeInMainWorld("amaApp", bridge);
    }
  }
}
