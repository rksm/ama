// The app's native application menu (APP.org, confirmed default 4).
//
// On macOS, Electron needs an Edit menu for Cmd-C, Cmd-V, Cmd-X, Cmd-A,
// Cmd-Z, and Shift-Cmd-Z to work in Chromium views, plus an application menu
// for Hide and Quit (Cmd-H, Cmd-Q). On Linux (and other platforms), the app
// keeps no menu bar (`null`) so Ctrl-W, Ctrl-N, Ctrl-T, and every other key
// reach the page directly.
//
// Precedence expectation for phase 7 hand checks on macOS:
// AppKit matches native menu accelerators (`performKeyEquivalent:`) before
// Chromium sends a `keydown` event to the page. While the Edit menu holds
// `undo` and `redo`, Cmd-Z and Shift-Cmd-Z trigger Chromium's native undo/redo
// rather than the page's own `s-z` undo command (`src/page/keys.ts`, which
// also handles multiple cursors in the prompt box). Likewise, Cmd-X, Cmd-C,
// Cmd-V, and Cmd-A run the native Edit roles, and Cmd-H / Cmd-Q hide or quit
// the app. Because there is no File or Window menu, Cmd-T (`s-t`,
// `switch-to-buffer`), Cmd-Shift-T (`s-T`, `new-tab`), Cmd-W, and Option keys
// are not claimed by the menu and reach the page.
//
// How to change it after hand checks:
// If any Edit menu key should reach the page's own `keydown` handler instead
// (for example, Cmd-Z for `s-z`), remove that role from the Edit submenu below,
// or keep it clickable without claiming the key by replacing `{ role }` with
// `{ role, registerAccelerator: false }`. Because this module is bundled into
// the live logic (`src/app/logic.ts`), changes here reach a running Ama app
// through `ama live apply` without rebuilding `Ama.app`.

import { Menu, type MenuItemConstructorOptions } from "electron";

/** Returns the application menu template for `platform`, or `null` for no menu. */
export function menuTemplate(
  platform: NodeJS.Platform,
): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null;
  return [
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
  ];
}

/** Installs the platform application menu: minimal Mac menu on darwin, none elsewhere. */
export function installMenu(
  platform: NodeJS.Platform = process.platform,
): void {
  const template = menuTemplate(platform);
  Menu.setApplicationMenu(template ? Menu.buildFromTemplate(template) : null);
}
