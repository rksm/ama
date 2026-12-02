// The app's native application menu (BRIEF.org, "Decisions" and "App keys").
//
// On macOS, Electron needs an Edit menu for Cmd-C, Cmd-V, Cmd-X, Cmd-A,
// Cmd-Z, and Shift-Cmd-Z to work in Chromium views, plus an application menu
// for Hide and Quit (Cmd-H, Cmd-Q). On Linux, the app keeps no menu bar so
// Ctrl-W, Ctrl-N, Ctrl-T, and every other key reach the page directly.
//
// Precedence expectation for phase 7 hand checks on macOS:
// Chromium sends Cmd keys to the focused page first. A menu item acts only
// when the page leaves the key unhandled, so a page command that calls
// preventDefault() — such as `s-z` for `undo` (src/page/keys.ts) — wins over
// the Edit menu's undo role, while unbound keys (Cmd-C, Cmd-V, Cmd-X, Cmd-A,
// Cmd-H, Cmd-Q) run the native menu roles. Because there is no File or Window
// menu, Cmd-T (`s-t`), Cmd-Shift-T (`s-T`), Cmd-W (`s-w`), and Option keys are not
// claimed by the menu.
//
// How to change it after hand checks:
// If a menu role unexpectedly claims a key that should reach the page, drop
// that role from the Edit submenu below (or replace it with a `click` item
// without an accelerator). If a page binding beats a native Edit role that
// should win instead, change the binding in src/page/keys.ts or config.yaml.
// Because this module is bundled into the live logic (src/app/logic.ts), menu
// edits here take effect through `ama live apply` without rebuilding Ama.app.

import { Menu } from "electron";

/** Installs the platform application menu: minimal Mac menu on darwin, none elsewhere. */
export function installMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "Ama",
        submenu: [
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
    ]),
  );
}
