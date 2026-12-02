// A private headless GNOME session on Wayland with IBus, for the desktop
// app's checks on Linux (`just app`). It runs test/gnome-session.js in gjs
// inside `dbus-run-session`, with HOME, XDG_RUNTIME_DIR, and the other XDG
// folders in `dir`, and talks to it in JSON lines. A client spawned inside
// it gets those folders and `XDG_SESSION_TYPE=wayland` (never the outer
// DISPLAY or WAYLAND_DISPLAY), so nothing reaches Robert's session.
//
// press() and type() send keys in Emacs notation through Mutter's
// RemoteDesktop API, so they pass through the compositor's keymap, focus,
// and IBus. The keymap is US.

import { chmodSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PageStreams } from "../src/server/page-streams.ts";

/**
 * Evdev key codes of the US layout, by character or name. The letter and
 * digit codes run along each row of the keyboard.
 */
const CODES: Record<string, number> = {
  ESC: 1,
  Backspace: 14,
  TAB: 15,
  RET: 28,
  SPC: 57,
  " ": 57,
  F5: 63,
  Home: 102,
  "↑": 103,
  PgUp: 104,
  "←": 105,
  "→": 106,
  End: 107,
  "↓": 108,
  PgDn: 109,
};
for (const [row, first] of [
  ["1234567890-=", 2],
  ["qwertyuiop[]", 16],
  ["asdfghjkl;'`", 30],
  ["\\zxcvbnm,./", 43],
] as const) {
  [...row].forEach((char, i) => {
    CODES[char] = first + i;
  });
}

/** Characters that the US layout types with Shift, by their base key. */
const SHIFTED: Record<string, string> = {
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  _: "-",
  "+": "=",
  "{": "[",
  "}": "]",
  ":": ";",
  '"': "'",
  "~": "`",
  "|": "\\",
  "<": ",",
  ">": ".",
  "?": "/",
};

const MODIFIERS: Record<string, number> = { C: 29, S: 42, M: 56, s: 125 };

/** The evdev key code of a name, and whether it needs Shift. */
function keyOf(name: string): [number, boolean] {
  const shifted =
    SHIFTED[name] ?? (/^[A-Z]$/.test(name) ? name.toLowerCase() : undefined);
  const code = CODES[shifted ?? name];
  if (code === undefined) throw new Error(`no key "${name}"`);
  return [code, shifted !== undefined];
}

export type KeyStep = [code: number, down: boolean, ms: number];

/** The steps of one chord such as "C-x", "M-<", "C--", or "C-S-TAB": hold, press, release. */
function chordSteps(chord: string, hold: number): KeyStep[] {
  let parts: string[];
  let name: string;
  if (chord.length === 1) {
    parts = [];
    name = chord;
  } else if (chord.endsWith("--")) {
    parts = chord.slice(0, -2).split("-");
    name = "-";
  } else {
    parts = chord.split("-");
    name = parts.pop() ?? "";
  }
  const [code, shift] = keyOf(name);
  const mods = parts.map((m) => {
    const mod = MODIFIERS[m];
    if (mod === undefined) throw new Error(`no modifier "${m}" in "${chord}"`);
    return mod;
  });
  const shiftCode = MODIFIERS.S as number;
  if (shift && !mods.includes(shiftCode)) mods.push(shiftCode);
  return [
    ...mods.map((m): KeyStep => [m, true, 5]),
    [code, true, hold],
    [code, false, 5],
    ...mods.reverse().map((m): KeyStep => [m, false, 5]),
  ];
}

/** Runs each cleanup step, even if an earlier one throws, then throws any failures. */
export async function cleanUp(...steps: (() => unknown)[]) {
  const failures: unknown[] = [];
  for (const step of steps) {
    await Promise.resolve()
      .then(step)
      .catch((err) => failures.push(err));
  }
  if (failures.length) throw new AggregateError(failures, "cleanup failed");
}

/**
 * A program from a nixpkgs package at the version pinned by this repo's
 * flake.lock, so every machine runs the same one.
 */
export async function tool(pkg: string, bin: string): Promise<string> {
  const repo = join(import.meta.dir, "..");
  const out =
    await Bun.$`nix build --inputs-from ${repo} nixpkgs#${pkg} --no-link --print-out-paths`.text();
  return `${out.trim().split("\n")[0]}/bin/${bin}`;
}

/**
 * Builds Ama's bootstrap.js, preload.cjs, and packaged logic.js with `bun build`
 * into `dir/app` and returns `[electron_45, appDir]`, or `[AMA_APP]` when set.
 */
export async function buildApp(dir: string): Promise<string[]> {
  if (process.env.AMA_APP) return [process.env.AMA_APP];
  const appDir = join(dir, "app");
  mkdirSync(appDir, { recursive: true });
  await Bun.write(
    join(appDir, "package.json"),
    JSON.stringify({ name: "Ama", type: "module", main: "bootstrap.js" }),
  );
  const root = join(import.meta.dir, "..");
  for (const [entry, out, format] of [
    ["src/app/bootstrap.ts", "bootstrap.js", "esm"],
    ["src/app/preload.ts", "preload.cjs", "cjs"],
    ["src/app/logic.ts", "logic.js", "esm"],
  ] as const) {
    const res = Bun.spawnSync(
      [
        process.execPath,
        "build",
        join(root, entry),
        "--target=node",
        `--format=${format}`,
        "--external=electron",
        `--outfile=${join(appDir, out)}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (res.exitCode !== 0) {
      throw new Error(`bun build ${entry}: ${res.stderr.toString().trim()}`);
    }
  }
  const electron =
    process.env.AMA_ELECTRON || (await tool("electron_45", "electron"));
  return [electron, appDir];
}

/**
 * Writes a stand-in `ama` script in `dir` that answers `ama app --settings`
 * with `url` and default spellcheck languages, so checks never read Robert's
 * config.yaml.
 */
export async function writeFakeAma(dir: string, url: string): Promise<string> {
  const path = join(dir, "fake-ama");
  const settings = JSON.stringify({ url, spellcheck: ["en-US", "de-DE"] });
  await Bun.write(
    path,
    `#!/bin/sh\nif [ "$1" = "app" ] && [ "$2" = "--settings" ]; then\n  printf '%s\\n' '${settings}'\n  exit 0\nfi\nexit 1\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** Waits until `read` gives `expected`, and else names what it gave last. */
export async function untilIs<T>(
  what: string,
  read: () => Promise<T>,
  expected: T,
  ms = 10_000,
): Promise<void> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) {
    last = await read().catch((err) => `(${err})`);
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
  }
  throw new Error(
    `timed out waiting for ${what}: ${JSON.stringify(last)}, not ${JSON.stringify(expected)}`,
  );
}

/** Creates `userDataDir` and builds Electron's launch argv for a headless check. */
export function appArgs(
  cmd: string[],
  userDataDir: string,
  platform: "wayland" | "x11",
  urls: string[] = [],
): string[] {
  mkdirSync(userDataDir, { recursive: true });
  return [
    ...cmd,
    `--ozone-platform=${platform}`,
    "--password-store=basic",
    `--user-data-dir=${userDataDir}`,
    "--no-sandbox",
    "--disable-gpu",
    ...urls,
  ];
}

/** Lists open frame pages on a test dashboard (excluding `app/<id>` streams). */
export function framePages(pages: PageStreams | undefined) {
  return (pages?.list().open ?? []).filter((p) => p.page === "frame");
}

/** Evaluates a JS expression in an open dashboard frame page and returns its value. */
export async function evalInPage<T>(
  pages: PageStreams | undefined,
  page: string,
  expression: string,
): Promise<T> {
  if (!pages) throw new Error("dashboard not started");
  const answer = await pages.evaluate(
    page,
    `export default async () => (${expression});`,
  );
  if (!answer.ok) throw new Error(`in page ${page}: ${answer.error}`);
  return answer.result as T;
}

/** Stops a child process with SIGTERM, falling back to SIGKILL after `ms`. */
export async function killProcess(
  proc: Bun.Subprocess | undefined,
  ms = 5_000,
): Promise<void> {
  if (!proc) return;
  proc.kill("SIGTERM");
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(ms).then(() => false),
  ]);
  if (!exited) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

/**
 * Starts a private headless GNOME session on Wayland with its HOME and XDG
 * folders under `dir`. `monitor` is the virtual monitor size, e.g. "1280x800".
 */
export async function startGnome(dir: string, { monitor = "1280x800" } = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  for (const folder of Object.values(env).slice(2)) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  const [gjs, wlCopy] = await Promise.all([
    tool("gjs", "gjs"),
    tool("wl-clipboard", "wl-copy"),
  ]);

  // dbus-run-session, gnome-shell, and dconf come from the system on
  // purpose: the check runs the GNOME that Robert runs.
  const child = Bun.spawn(
    [
      "env",
      `AMA_MONITOR=${monitor}`,
      "dbus-run-session",
      "--",
      gjs,
      "-m",
      join(import.meta.dir, "gnome-session.js"),
    ],
    {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: Bun.file(join(dir, "gnome.log")),
    },
  );

  const waiting = new Map<
    number,
    (answer: { ok: boolean; result?: unknown; error?: string }) => void
  >();
  const ready = Promise.withResolvers<void>();
  let ended: string | null = null;

  void (async () => {
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        const answer = JSON.parse(line);
        if ("ready" in answer) {
          answer.ready
            ? ready.resolve()
            : ready.reject(new Error(answer.error));
        } else {
          waiting.get(answer.id)?.(answer);
        }
      }
    }
    ended = `the GNOME session ended; see ${join(dir, "gnome.log")}`;
    ready.reject(new Error(ended));
    for (const answer of waiting.values()) answer({ ok: false, error: ended });
  })();

  const stop = async () => {
    child.stdin.end();
    const exited = await Promise.race([
      child.exited,
      Bun.sleep(15_000).then(() => null),
    ]);
    // lessismore: a hung gjs leaves its children and dbus-daemon behind.
    // Revisit when a run leaves a gnome-shell of a check behind.
    if (exited === null) child.kill("SIGKILL");
    // xdg-document-portal and gvfs mount FUSE directories under
    // XDG_RUNTIME_DIR and unmount them briefly after dbus-run-session exits.
    // Wait for them to clear so the caller's rmSync(dir) does not fail.
    const runtimeDir = realpathSync(env.XDG_RUNTIME_DIR as string)
      .replace(/\\/g, "\\134")
      .replace(/ /g, "\\040");
    for (const end = Date.now() + 3_000; Date.now() < end; ) {
      try {
        if (!readFileSync("/proc/self/mountinfo", "utf8").includes(runtimeDir))
          break;
      } catch {
        break;
      }
      await Bun.sleep(50);
    }
  };

  await ready.promise.catch(async (err) => {
    await stop();
    throw err;
  });

  let lastId = 0;
  async function send<T = unknown>(
    command: Record<string, unknown>,
  ): Promise<T> {
    if (ended) throw new Error(`${command.cmd}: ${ended}`);
    const id = ++lastId;
    const { promise, resolve } = Promise.withResolvers<{
      ok: boolean;
      result?: unknown;
      error?: string;
    }>();
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    child.stdin.flush();
    const answer = await promise;
    waiting.delete(id);
    if (!answer.ok) throw new Error(`${command.cmd}: ${answer.error}`);
    return answer.result as T;
  }

  /** Environment for clients on the session's Wayland display. */
  const clientEnv = {
    ...env,
    GDK_BACKEND: "wayland",
    // Electron/Chromium auto-selects Ozone Wayland from XDG_SESSION_TYPE.
    XDG_SESSION_TYPE: "wayland",
  };

  return {
    /** Starts a client on the session's display, with the session's folders. */
    spawn: (argv: string[], more: Record<string, string> = {}) =>
      send<number>({
        cmd: "spawn",
        argv,
        env: { ...clientEnv, ...more },
      }),

    /** Presses keys in Emacs notation, such as "C-x C-f" or "M-x", `gap` ms apart. */
    press: (keys: string, gap = 60, hold = 20) =>
      send({
        cmd: "keys",
        steps: keys.split(" ").flatMap((chord) => {
          const steps = chordSteps(chord, hold);
          (steps.at(-1) as KeyStep)[2] = gap;
          return steps;
        }),
      }),

    /** Types text, one key per character, `gap` ms from one key's press to the next. */
    type: (text: string, gap = 60) =>
      send({
        cmd: "keys",
        steps: [...text].flatMap((char) => {
          const steps = chordSteps(char === " " ? "SPC" : char, 15);
          const used =
            steps.reduce((sum, [, , ms]) => sum + ms, 0) -
            (steps.at(-1) as KeyStep)[2];
          (steps.at(-1) as KeyStep)[2] = Math.max(gap - used, 0);
          return steps;
        }),
      }),

    /** Raw key steps, for exact timing: [code, down, ms after]. */
    keys: (steps: KeyStep[]) => send({ cmd: "keys", steps }),

    /** Evdev key code for a key name or character. */
    code: (name: string) => keyOf(name)[0],

    /**
     * Puts a file on the clipboard as `type`, as another app's copy does:
     * wl-copy owns the selection until something else takes it.
     */
    copy: async (path: string, type: string) => {
      await send({
        cmd: "spawn",
        argv: [
          "sh",
          "-c",
          'exec "$0" --foreground --type "$1" <"$2"',
          wlCopy,
          type,
          path,
        ],
        env: clientEnv,
      });
      // Give wl-copy a moment to take ownership of the Wayland selection.
      await Bun.sleep(500);
    },

    windows: () =>
      send<{ title: string | null; focus: boolean }[]>({ cmd: "windows" }),
    screenshot: (path: string) => send({ cmd: "screenshot", path }),
    processes: () => send<string>({ cmd: "processes" }),
    alive: (pid: number) => send<boolean>({ cmd: "alive", pid }),
    kill: (pid: number) => send({ cmd: "kill", pid }),
    /** Ends the session: gjs stops its children and waits up to 10 s for them. */
    stop,
  };
}

export type Gnome = Awaited<ReturnType<typeof startGnome>>;

/** Geometry and capabilities of one Wayland window, read from Mutter. */
export interface GnomeWindowFrame {
  title: string | null;
  allowsResize: boolean;
  allowsMove: boolean;
  canMaximize: boolean;
  maximizedH: boolean;
  maximizedV: boolean;
  frameRect: { x: number; y: number; w: number; h: number };
  bufferRect: { x: number; y: number; w: number; h: number };
  shadow: { left: number; top: number; right: number; bottom: number };
}

/**
 * Starts a private headless GNOME Wayland session with `--unsafe-mode` so a
 * check can inspect Mutter window frames/shadows, set dconf preferences or
 * fractional scaling, and drive real Wayland pointer events (clicks, double
 * clicks, and edge drags) via Clutter's virtual pointer device.
 */
export async function startGnomeDesktop(
  dir: string,
  {
    monitor = "1280x800",
    dconf = {},
    scale,
  }: {
    monitor?: string;
    dconf?: Record<string, string>;
    scale?: number;
  } = {},
) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  for (const folder of Object.values(env).slice(2)) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  const gjs = await tool("gjs", "gjs");
  const extraDconf: Record<string, string> = { ...dconf };
  if (scale !== undefined && scale !== 1) {
    extraDconf["/org/gnome/mutter/experimental-features"] =
      extraDconf["/org/gnome/mutter/experimental-features"] ??
      "['scale-monitor-framebuffer']";
  }

  const scriptPath = join(dir, "gnome-desktop.js");
  await Bun.write(
    scriptPath,
    `
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";

const DISPLAY = "wayland-ama-desktop";
const RD = "org.gnome.Mutter.RemoteDesktop";
const SESSION = RD + ".Session";
const KEY_ESC = 1;
const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const loop = GLib.MainLoop.new(null, false);
const children = [];
const out = GioUnix.OutputStream.new(1, false);

function print(value) {
  out.write_all(JSON.stringify(value) + "\\n", null);
}
function callRd(path, iface, method, params = null) {
  return bus.call_sync(RD, path, iface, method, params, null, 0, 5_000, null).deep_unpack();
}
function shellCall(part, method, params) {
  return bus.call_sync(
    "org.gnome.Shell",
    "/org/gnome/Shell/" + part,
    "org.gnome.Shell." + part,
    method,
    params,
    null,
    0,
    10_000,
    null,
  ).recursiveUnpack();
}
function shellEval(code) {
  const [ok, res] = bus.call_sync(
    "org.gnome.Shell",
    "/org/gnome/Shell",
    "org.gnome.Shell",
    "Eval",
    new GLib.Variant("(s)", [code]),
    null,
    0,
    5_000,
    null,
  ).deep_unpack();
  if (!ok) throw new Error("gnome-shell Eval failed: " + res);
  return JSON.parse(JSON.parse(res));
}
function spawn(argv, extraEnv = {}) {
  const launcher = new Gio.SubprocessLauncher({ flags: 0 });
  launcher.set_stdin_file_path("/dev/null");
  for (const [k, v] of Object.entries(extraEnv)) launcher.setenv(k, v, true);
  const child = launcher.spawnv(["sh", "-c", 'exec "$@" 1>&2', "sh", ...argv]);
  children.push(child);
  child.wait_async(null, () => {
    const idx = children.indexOf(child);
    if (idx >= 0) children.splice(idx, 1);
  });
  return Number(child.get_identifier());
}
const sleep = (ms) => new Promise((done) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
  done();
  return GLib.SOURCE_REMOVE;
}));
async function until(check, what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    if (check()) return;
  }
  throw new Error("timed out waiting for " + what);
}
const hasName = (name) => bus.call_sync(
  "org.freedesktop.DBus",
  "/org/freedesktop/DBus",
  "org.freedesktop.DBus",
  "NameHasOwner",
  new GLib.Variant("(s)", [name]),
  null,
  0,
  1_000,
  null,
).deep_unpack()[0];

const dconfEntries = ${JSON.stringify([
      ["/org/gnome/shell/welcome-dialog-last-shown-version", "'999'"],
      ["/org/gnome/desktop/interface/enable-animations", "false"],
      ["/org/gnome/mutter/keybindings/switch-monitor", "@as []"],
      ["/org/gnome/shell/keybindings/focus-active-notification", "['']"],
      ["/org/gnome/mutter/overlay-key", "''"],
      ...Object.entries(extraDconf),
    ])};
for (const [k, v] of dconfEntries) {
  GLib.spawn_sync(null, ["dconf", "write", k, v], null, GLib.SpawnFlags.SEARCH_PATH, null);
}

Gio.bus_own_name_on_connection(bus, "org.freedesktop.impl.portal.desktop.gnome", 0, null, null);

spawn([
  "gnome-shell",
  "--headless",
  "--wayland",
  "--no-x11",
  "--unsafe-mode",
  "--wayland-display",
  DISPLAY,
  "--virtual-monitor",
  ${JSON.stringify(monitor)},
]);
const socket = GLib.get_user_runtime_dir() + "/" + DISPLAY;
const targetScale = ${JSON.stringify(scale ?? null)};

async function applyScale(scale) {
  const DC = "org.gnome.Mutter.DisplayConfig";
  const state = bus.call_sync(DC, "/org/gnome/Mutter/DisplayConfig", DC, "GetCurrentState", null, null, 0, 5_000, null).deep_unpack();
  const [serial, monitors] = state;
  if (!monitors || monitors.length === 0) return;
  const mon = monitors[0];
  const connector = mon[0][0];
  const modes = mon[1];
  const currentMode = modes.find((m) => m[6] && m[6]["is-current"] && m[6]["is-current"].deep_unpack()) ?? modes[0];
  const modeId = currentMode[0];
  const logical = new GLib.Variant("(uua(iiduba(ssa{sv}))a{sv})", [
    serial,
    1,
    [[0, 0, scale, 0, true, [[connector, modeId, {}]]]],
    {},
  ]);
  bus.call_sync(DC, "/org/gnome/Mutter/DisplayConfig", DC, "ApplyMonitorsConfig", logical, null, 0, 5_000, null);
  await sleep(300);
}

async function movePointer(x, y) {
  shellEval("JSON.stringify((() => { global._amaPtr.notify_absolute_motion(imports.gi.GLib.get_monotonic_time(), " + Number(x) + ", " + Number(y) + "); return true; })())");
  await sleep(40);
}
async function pressPointer(down, button = 1) {
  const state = down ? "imports.gi.Clutter.ButtonState.PRESSED" : "imports.gi.Clutter.ButtonState.RELEASED";
  shellEval("JSON.stringify((() => { global._amaPtr.notify_button(imports.gi.GLib.get_monotonic_time(), " + Number(button) + ", " + state + "); return true; })())");
  await sleep(35);
}

async function start() {
  await until(() => hasName(RD), "Mutter RemoteDesktop");
  await until(() => GLib.file_test(socket, GLib.FileTest.EXISTS), socket);
  const [rdSession] = callRd("/org/gnome/Mutter/RemoteDesktop", RD, "CreateSession");
  callRd(rdSession, SESSION, "Start");
  for (const down of [true, false]) {
    callRd(rdSession, SESSION, "NotifyKeyboardKeycode", new GLib.Variant("(ub)", [KEY_ESC, down]));
  }
  await sleep(250);
  if (targetScale !== null && targetScale !== 1) {
    await applyScale(targetScale);
  }
  // Hide the headless startup cover actor so virtual pointer events reach Wayland clients.
  shellEval(\`JSON.stringify((() => {
    const Clutter = imports.gi.Clutter;
    const ui = global.stage.get_children().find((c) => c.name === "uiGroup");
    if (ui) {
      for (const c of ui.get_children()) {
        if (c.constructor?.name === "Clutter_Actor" && c.visible && c.reactive && c.x === 0 && c.y === 0) {
          c.hide();
        }
      }
    }
    global._amaPtr = Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    global._amaPtr.notify_absolute_motion(imports.gi.GLib.get_monotonic_time(), 10, 10);
    return true;
  })())\`);
  print({ ready: true, display: DISPLAY });
}

async function run(command) {
  switch (command.cmd) {
    case "spawn":
      return spawn(command.argv, { WAYLAND_DISPLAY: DISPLAY, ...command.env });
    case "windowFrames":
      return shellEval(\`JSON.stringify(global.get_window_actors().map((a) => {
        const w = a.meta_window;
        const fr = w.get_frame_rect();
        const br = w.get_buffer_rect();
        return {
          title: w.get_title(),
          allowsResize: w.allows_resize(),
          allowsMove: w.allows_move(),
          canMaximize: w.can_maximize(),
          maximizedH: Boolean(w.maximized_horizontally),
          maximizedV: Boolean(w.maximized_vertically),
          frameRect: { x: fr.x, y: fr.y, w: fr.width, h: fr.height },
          bufferRect: { x: br.x, y: br.y, w: br.width, h: br.height },
          shadow: {
            left: fr.x - br.x,
            top: fr.y - br.y,
            right: (br.x + br.width) - (fr.x + fr.width),
            bottom: (br.y + br.height) - (fr.y + fr.height),
          },
        };
      }))\`);
    case "movePointer":
      await movePointer(command.x, command.y);
      return null;
    case "click":
      await movePointer(command.x, command.y);
      await pressPointer(true, command.button ?? 1);
      await pressPointer(false, command.button ?? 1);
      return null;
    case "doubleClick":
      await movePointer(command.x, command.y);
      await pressPointer(true, 1);
      await pressPointer(false, 1);
      await sleep(40);
      await pressPointer(true, 1);
      await pressPointer(false, 1);
      return null;
    case "drag": {
      const steps = Math.max(1, command.steps ?? 5);
      await movePointer(command.fromX, command.fromY);
      await sleep(80);
      await pressPointer(true, 1);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        await movePointer(
          command.fromX + (command.toX - command.fromX) * t,
          command.fromY + (command.toY - command.fromY) * t,
        );
      }
      await pressPointer(false, 1);
      return null;
    }
    case "screenshot":
      return shellCall("Screenshot", "Screenshot", new GLib.Variant("(bbs)", [false, false, command.path]));
    case "alive":
      return children.some((c) => Number(c.get_identifier()) === command.pid);
    case "kill":
      for (const child of children) {
        if (Number(child.get_identifier()) === command.pid) child.send_signal(15);
      }
      return null;
    default:
      throw new Error("no command " + command.cmd);
  }
}

async function stop() {
  for (const child of [...children].reverse()) child.send_signal(15);
  await until(() => children.length === 0, "the children's end", 10_000).catch(() => {
    for (const child of children) child.force_exit();
  });
  loop.quit();
}

const input = new Gio.DataInputStream({
  base_stream: GioUnix.InputStream.new(0, false),
});
function readCommand() {
  input.read_line_async(GLib.PRIORITY_DEFAULT, null, (_s, result) => {
    const [line] = input.read_line_finish_utf8(result);
    if (line === null) return void stop();
    let command;
    try {
      command = JSON.parse(line);
    } catch (err) {
      print({ ok: false, error: "bad command: " + err });
      return readCommand();
    }
    run(command).then(
      (result) => print({ id: command.id, ok: true, result }),
      (err) => print({ id: command.id, ok: false, error: String(err) }),
    );
    readCommand();
  });
}

start().then(readCommand, (err) => {
  print({ ready: false, error: String(err) });
  void stop();
});
loop.run();
`,
  );

  const child = Bun.spawn(["dbus-run-session", "--", gjs, "-m", scriptPath], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: Bun.file(join(dir, "gnome-desktop.log")),
  });

  const waiting = new Map<
    number,
    (answer: { ok: boolean; result?: unknown; error?: string }) => void
  >();
  const ready = Promise.withResolvers<void>();
  let ended: string | null = null;

  void (async () => {
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        const answer = JSON.parse(line);
        if ("ready" in answer) {
          answer.ready
            ? ready.resolve()
            : ready.reject(new Error(answer.error));
        } else {
          waiting.get(answer.id)?.(answer);
        }
      }
    }
    ended = `the GNOME desktop session ended; see ${join(dir, "gnome-desktop.log")}`;
    ready.reject(new Error(ended));
    for (const answer of waiting.values()) answer({ ok: false, error: ended });
  })();

  const stop = async () => {
    child.stdin.end();
    const exited = await Promise.race([
      child.exited,
      Bun.sleep(15_000).then(() => null),
    ]);
    if (exited === null) child.kill("SIGKILL");
    const runtimeDir = realpathSync(env.XDG_RUNTIME_DIR as string)
      .replace(/\\/g, "\\134")
      .replace(/ /g, "\\040");
    for (const end = Date.now() + 3_000; Date.now() < end; ) {
      try {
        if (!readFileSync("/proc/self/mountinfo", "utf8").includes(runtimeDir))
          break;
      } catch {
        break;
      }
      await Bun.sleep(50);
    }
  };

  await ready.promise.catch(async (err) => {
    await stop();
    throw err;
  });

  let lastId = 0;
  async function send<T = unknown>(
    command: Record<string, unknown>,
  ): Promise<T> {
    if (ended) throw new Error(`${command.cmd}: ${ended}`);
    const id = ++lastId;
    const { promise, resolve } = Promise.withResolvers<{
      ok: boolean;
      result?: unknown;
      error?: string;
    }>();
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    child.stdin.flush();
    const answer = await promise;
    waiting.delete(id);
    if (!answer.ok) throw new Error(`${command.cmd}: ${answer.error}`);
    return answer.result as T;
  }

  const clientEnv = {
    ...env,
    GDK_BACKEND: "wayland",
    XDG_SESSION_TYPE: "wayland",
  };

  return {
    spawn: (argv: string[], more: Record<string, string> = {}) =>
      send<number>({ cmd: "spawn", argv, env: { ...clientEnv, ...more } }),
    windowFrames: () => send<GnomeWindowFrame[]>({ cmd: "windowFrames" }),
    movePointer: (x: number, y: number) => send({ cmd: "movePointer", x, y }),
    click: (x: number, y: number, button = 1) =>
      send({ cmd: "click", x, y, button }),
    doubleClick: (x: number, y: number) => send({ cmd: "doubleClick", x, y }),
    drag: (fromX: number, fromY: number, toX: number, toY: number, steps = 5) =>
      send({ cmd: "drag", fromX, fromY, toX, toY, steps }),
    screenshot: (path: string) => send({ cmd: "screenshot", path }),
    alive: (pid: number) => send<boolean>({ cmd: "alive", pid }),
    kill: (pid: number) => send({ cmd: "kill", pid }),
    stop,
  };
}

export type GnomeDesktop = Awaited<ReturnType<typeof startGnomeDesktop>>;
