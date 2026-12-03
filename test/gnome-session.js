// Private headless GNOME session helper run by gjs inside `dbus-run-session`,
// with a HOME and XDG folders of its own (test/gnome-session.ts). It starts a
// headless gnome-shell on Wayland without Xwayland on a virtual monitor, and
// drives Mutter's RemoteDesktop API on the private bus so keys pass through
// the compositor's keymap, focus, and IBus without reaching Robert's session.
// gnome-shell runs with --unsafe-mode, so its Eval reads Mutter's window
// frames and drives a virtual pointer through Clutter.
//
// AMA_MONITOR sets the virtual monitor's size, and AMA_DCONF holds more dconf
// keys as a JSON list of [key, value] pairs.
//
// Reads one JSON command per line on stdin and answers with one JSON line on
// stdout, {id, ok, result} or {id, ok: false, error}:
//   {cmd: "spawn", argv, env}           starts a client on the display
//   {cmd: "keys", steps: [[code, down, ms], ...]}
//                                       presses/releases evdev key codes
//   {cmd: "windows"}                    the windows' titles and focus
//   {cmd: "screenshot", path}           writes a PNG of the screen
//   {cmd: "processes"}                  names gnome-shell's child processes
//   {cmd: "alive", pid}                 whether a spawned client still runs
//   {cmd: "kill", pid}                  stops a spawned client
//   {cmd: "windowFrames"}               the windows' frames and shadows
//   {cmd: "movePointer", x, y}          moves the pointer
//   {cmd: "doubleClick", x, y}          double-clicks the left button
//   {cmd: "drag", fromX, fromY, toX, toY, steps}
//                                       drags with the left button
// Prints {ready, display} once the shell runs. On EOF on stdin, stops clients
// and the shell, waits for them to exit, and quits.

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
  out.write_all(`${JSON.stringify(value)}\n`, null);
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
      `/org/gnome/Shell/${part}`,
      `org.gnome.Shell.${part}`,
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
  throw new Error(`timed out waiting for ${what}`);
}

/** Runs `code` in gnome-shell, which returns JSON text, and parses it. */
function shellEval(code) {
  const [ok, result] = bus
    .call_sync(
      "org.gnome.Shell",
      "/org/gnome/Shell",
      "org.gnome.Shell",
      "Eval",
      new GLib.Variant("(s)", [code]),
      null,
      0,
      5_000,
      null,
    )
    .deep_unpack();
  if (!ok) throw new Error(`gnome-shell Eval failed: ${result}`);
  return JSON.parse(JSON.parse(result));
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
  ...JSON.parse(GLib.getenv("AMA_DCONF") ?? "[]"),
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
  "--unsafe-mode",
  "--wayland-display",
  DISPLAY,
  "--virtual-monitor",
  GLib.getenv("AMA_MONITOR") ?? "1280x800",
]);
const socket = `${GLib.get_user_runtime_dir()}/${DISPLAY}`;

let session = "";
const SESSION = `${RD}.Session`;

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
  await sleep(250);
  // Hide the headless startup cover, so pointer events reach the clients,
  // and make the virtual pointer.
  shellEval(`JSON.stringify((() => {
    const Clutter = imports.gi.Clutter;
    const ui = global.stage.get_children().find((c) => c.name === "uiGroup");
    for (const c of ui?.get_children() ?? []) {
      if (c.constructor?.name === "Clutter_Actor" && c.visible && c.reactive && c.x === 0 && c.y === 0) {
        c.hide();
      }
    }
    global._amaPtr = Clutter.get_default_backend().get_default_seat().create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    global._amaPtr.notify_absolute_motion(imports.gi.GLib.get_monotonic_time(), 10, 10);
    return true;
  })())`);
  print({ ready: true, display: DISPLAY });
}

async function movePointer(x, y) {
  shellEval(
    `JSON.stringify((() => { global._amaPtr.notify_absolute_motion(imports.gi.GLib.get_monotonic_time(), ${Number(x)}, ${Number(y)}); return true; })())`,
  );
  await sleep(40);
}

async function pressPointer(down) {
  const state = down ? "PRESSED" : "RELEASED";
  shellEval(
    `JSON.stringify((() => { global._amaPtr.notify_button(imports.gi.GLib.get_monotonic_time(), 1, imports.gi.Clutter.ButtonState.${state}); return true; })())`,
  );
  await sleep(35);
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
    case "windowFrames":
      return shellEval(`JSON.stringify(global.get_window_actors().map((a) => {
        const w = a.meta_window;
        const fr = w.get_frame_rect();
        const br = w.get_buffer_rect();
        return {
          title: w.get_title(),
          allowsResize: w.allows_resize(),
          canMaximize: w.can_maximize(),
          maximizedH: Boolean(w.maximized_horizontally),
          maximizedV: Boolean(w.maximized_vertically),
          frameRect: { x: fr.x, y: fr.y, w: fr.width, h: fr.height },
          shadow: {
            left: fr.x - br.x,
            top: fr.y - br.y,
            right: (br.x + br.width) - (fr.x + fr.width),
            bottom: (br.y + br.height) - (fr.y + fr.height),
          },
        };
      }))`);
    case "movePointer":
      await movePointer(command.x, command.y);
      return null;
    case "doubleClick":
      await movePointer(command.x, command.y);
      await pressPointer(true);
      await pressPointer(false);
      await sleep(40);
      await pressPointer(true);
      await pressPointer(false);
      return null;
    case "drag": {
      const steps = Math.max(1, command.steps ?? 5);
      await movePointer(command.fromX, command.fromY);
      await sleep(80);
      await pressPointer(true);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        await movePointer(
          command.fromX + (command.toX - command.fromX) * t,
          command.fromY + (command.toY - command.fromY) * t,
        );
      }
      await pressPointer(false);
      return null;
    }
    case "processes": {
      const [, stdout] = GLib.spawn_command_line_sync(
        `ps -o args= --ppid ${shell}`,
      );
      return new TextDecoder().decode(stdout);
    }
    default:
      throw new Error(`no command ${command.cmd}`);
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
      print({ ok: false, error: `bad command: ${err}` });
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
