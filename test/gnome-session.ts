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
