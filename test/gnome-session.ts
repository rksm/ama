// A private headless GNOME session on Wayland with IBus, for the desktop
// app's checks on Linux (`just app`). It runs an embedded GJS helper inside
// `dbus-run-session`, with HOME, XDG_RUNTIME_DIR, and the other XDG folders
// in `dir`, and talks to it in JSON lines. A client spawned inside it gets
// those folders and `XDG_SESSION_TYPE=wayland` (never the outer DISPLAY or
// WAYLAND_DISPLAY), so nothing reaches Robert's session.
//
// press() and type() send keys in Emacs notation through Mutter's
// RemoteDesktop API, so they pass through the compositor's keymap, focus,
// and IBus. The keymap is US.

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
 * The GJS helper run inside `dbus-run-session`. It starts a headless
 * gnome-shell on Wayland without Xwayland, drives Mutter's RemoteDesktop
 * API for keyboard input, and answers JSON-line commands on stdin/stdout.
 */
const HELPER_SCRIPT = `
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";

const DISPLAY = "wayland-ama";
const RD = "org.gnome.Mutter.RemoteDesktop";
const KEY_ESC = 1;

const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const loop = GLib.MainLoop.new(null, false);
const children = [];
const out = GioUnix.OutputStream.new(1, false);

function print(value) {
  out.write_all(\`\${JSON.stringify(value)}\\n\`, null);
}

function call(path, iface, method, params = null) {
  return bus
    .call_sync(RD, path, iface, method, params, null, 0, 5_000, null)
    .deep_unpack();
}

function shellCall(part, method, params) {
  return bus
    .call_sync(
      "org.gnome.Shell",
      \`/org/gnome/Shell/\${part}\`,
      \`org.gnome.Shell.\${part}\`,
      method,
      params,
      null,
      0,
      10_000,
      null,
    )
    .recursiveUnpack();
}

function spawn(argv, env = {}) {
  const launcher = new Gio.SubprocessLauncher({ flags: 0 });
  // stdin carries commands, which no child may read.
  launcher.set_stdin_file_path("/dev/null");
  for (const [key, value] of Object.entries(env))
    launcher.setenv(key, value, true);
  // stdout carries answers, so children write their output to stderr.
  const child = launcher.spawnv(["sh", "-c", 'exec "$@" 1>&2', "sh", ...argv]);
  children.push(child);
  child.wait_async(null, () => {
    const idx = children.indexOf(child);
    if (idx >= 0) children.splice(idx, 1);
  });
  return Number(child.get_identifier());
}

const sleep = (ms) =>
  new Promise((done) =>
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      done();
      return GLib.SOURCE_REMOVE;
    }),
  );

async function until(check, what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100))
    if (check()) return;
  throw new Error(\`timed out waiting for \${what}\`);
}

const hasName = (name) =>
  bus
    .call_sync(
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      new GLib.Variant("(s)", [name]),
      null,
      0,
      1_000,
      null,
    )
    .deep_unpack()[0];

// Private dconf settings: no welcome tour to steal focus, no animations,
// and Super+p / Super+n stay with the client, as on storm.
for (const [key, value] of [
  ["/org/gnome/shell/welcome-dialog-last-shown-version", "'999'"],
  ["/org/gnome/desktop/interface/enable-animations", "false"],
  ["/org/gnome/mutter/keybindings/switch-monitor", "@as []"],
  ["/org/gnome/shell/keybindings/focus-active-notification", "['']"],
  ["/org/gnome/mutter/overlay-key", "''"],
])
  GLib.spawn_sync(
    null,
    ["dconf", "write", key, value],
    null,
    GLib.SpawnFlags.SEARCH_PATH,
    null,
  );

// gnome-shell lets only a few well-known names read windows and take
// screenshots; the GNOME portal name is free on the private bus.
Gio.bus_own_name_on_connection(
  bus,
  "org.freedesktop.impl.portal.desktop.gnome",
  0,
  null,
  null,
);

const shell = spawn([
  "gnome-shell",
  "--headless",
  "--wayland",
  "--no-x11",
  "--wayland-display",
  DISPLAY,
  "--virtual-monitor",
  GLib.getenv("AMA_MONITOR") ?? "1280x800",
]);
const socket = \`\${GLib.get_user_runtime_dir()}/\${DISPLAY}\`;

let session = "";
const SESSION = \`\${RD}.Session\`;

async function start() {
  await until(() => hasName(RD), "Mutter's RemoteDesktop on the bus");
  await until(() => GLib.file_test(socket, GLib.FileTest.EXISTS), socket);
  [session] = call("/org/gnome/Mutter/RemoteDesktop", RD, "CreateSession");
  call(session, SESSION, "Start");
  // Leave the overview that gnome-shell starts in, so it does not eat keys.
  for (const down of [true, false])
    call(
      session,
      SESSION,
      "NotifyKeyboardKeycode",
      new GLib.Variant("(ub)", [KEY_ESC, down]),
    );
  print({ ready: true, display: DISPLAY });
}

async function run(command) {
  switch (command.cmd) {
    case "spawn":
      return spawn(command.argv, { WAYLAND_DISPLAY: DISPLAY, ...command.env });
    case "keys":
      for (const [code, down, ms] of command.steps) {
        call(
          session,
          SESSION,
          "NotifyKeyboardKeycode",
          new GLib.Variant("(ub)", [code, down]),
        );
        if (ms > 0) await sleep(ms);
      }
      return null;
    case "windows": {
      const [windows] = shellCall("Introspect", "GetWindows", null);
      return Object.values(windows).map((w) => ({
        title: w.title ?? null,
        focus: w["has-focus"],
      }));
    }
    case "screenshot":
      return shellCall(
        "Screenshot",
        "Screenshot",
        new GLib.Variant("(bbs)", [false, false, command.path]),
      );
    case "alive":
      return children.some((c) => Number(c.get_identifier()) === command.pid);
    case "kill":
      for (const child of children)
        if (Number(child.get_identifier()) === command.pid)
          child.send_signal(15);
      return null;
    case "processes": {
      const [, stdout] = GLib.spawn_command_line_sync(
        \`ps -o args= --ppid \${shell}\`,
      );
      return new TextDecoder().decode(stdout);
    }
    default:
      throw new Error(\`no command \${command.cmd}\`);
  }
}

async function stop() {
  for (const child of [...children].reverse()) child.send_signal(15);
  await until(() => children.length === 0, "the children's end", 10_000).catch(
    () => {
      for (const child of children) child.force_exit();
    },
  );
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
      print({ ok: false, error: \`bad command: \${err}\` });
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
`;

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
  const helperPath = join(dir, "session.mjs");
  writeFileSync(helperPath, HELPER_SCRIPT);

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
      helperPath,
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
    const runtimeDir = realpathSync(env.XDG_RUNTIME_DIR as string);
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
