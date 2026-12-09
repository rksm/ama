// Headless Chrome for the key checks, test/keys*.ts, which `just keys` runs.
//
// A check starts its session of fake agents (test/fake-session.ts), the dashboard
// (startTestDashboard), and Chrome (startChrome). Then it loads a page with
// load(), presses keys in Emacs notation over the DevTools protocol, and
// reads the DOM with js(). Every POST /api/refresh stops in the browser,
// which records its body in `refreshes` and answers as the server does, so
// no Codex run starts.
//
// The keys go straight to the page and skip the browser's own shortcuts, so
// a check cannot show which keys a real browser keeps (see docs/keys.org).
// Bun runs the check files one after another, so they share this module's
// one Chrome in turn: each file starts it and stops it.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TIMERS, type TimerName } from "../src/page/timers.ts";
import { testMcpBackend } from "../src/server/fixtures/mcp.ts";
import {
  cannedCalls,
  cannedProxy,
  cannedUsage,
} from "../src/server/fixtures/quota.ts";
import type { Target } from "../src/server/machine.ts";
import { type DashboardOptions, startDashboard } from "../src/server/server.ts";
import type { FakeSession } from "./fake-session.ts";
import { waitFor } from "./fake-session.ts";

/** The dashboard for a check, on a free port unless it names one, with its state in the session's temp dir. */
export function startTestDashboard(
  session: Pick<FakeSession, "target" | "dir">,
  port = 0,
  extraTargets: Target[] = [],
  /** Stand-ins that one check needs, such as searchSessions. */
  more: Partial<DashboardOptions> = {},
) {
  return startDashboard({
    targets: [session.target, ...extraTargets],
    port,
    concurrency: 1,
    stateDir: join(session.dir, "state"),
    // The defaults, unless a check writes this file.
    configFile: join(session.dir, "config.yaml"),
    pollMs: 100,
    // A stand-in, so that no check opens Robert's editor.
    editor: "sed -i s/draft/edited/",
    // A stand-in, so that no check reads or writes Robert's MCP configs.
    mcp: testMcpBackend(join(session.dir, "mcp-home")),
    // A stand-in, so that no check opens a browser. It writes down each URL.
    opener: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >>"$0"',
      join(session.dir, "opened"),
    ],
    // A stand-in for the default browser, which writes down each URL or file.
    browser: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >>"$0"',
      join(session.dir, "browsed"),
    ],
    // A stand-in, so that no check reaches the network for the stats page's
    // prices: OpenRouter's answer, with a price for Claude's fixture model.
    fetchPrices: async () => ({
      data: [
        {
          id: "anthropic/claude-opus-5.5",
          pricing: {
            prompt: "0.000004",
            completion: "0.00002",
            input_cache_read: "0.0000002",
            input_cache_write: "0.000005",
          },
        },
      ],
    }),
    // A stand-in, so that no check reaches CLIProxyAPI: the proxy's
    // answers of 2026-11-28, moved to now. It reads no key, so a check that
    // shows the quota sets quota.key-file to any path.
    askQuota: cannedProxy(),
    // A stand-in for the proxy's usage stream, which names no session
    // unless a check passes its own.
    watchUsage: cannedUsage(),
    // A stand-in, so that no check reads Robert's transcripts for the
    // quota's seed: a Claude Code call every 15 minutes for 8 days.
    readCalls: cannedCalls(),
    // A stand-in, so that no check runs Claude. It names what it got.
    writeReply: async ({ text, draft }) =>
      `reply(${text ? "transcript" : "none"}: ${draft})`,
    // A stand-in, so that no check runs Copilot. It says whether it got the
    // conversation, and gives a second text when asked for more.
    askCopilot: async ({ before, more }) => {
      const first = ` one two\nthree ${before.includes("## The agent's reply") ? "seen" : "blind"}`;
      return more ? [first, " uno dos"] : [first];
    },
    // A stand-in, so that no check runs Codex. It lists two sessions.
    listSessions: async () => [
      {
        id: "0a8c41da-08fe-4b45-84db-9002dcb22abc",
        title: "Fix the login page",
        prompt: "Please fix the login page",
        updatedAt: Date.now() - 2 * 3_600_000,
      },
      {
        id: "2871addb-7e5a-406f-ba66-466cdae8c770",
        title: null,
        prompt: "Write the tests\nfor the parser",
        updatedAt: Date.now() - 5 * 60_000,
      },
    ],
    // A stand-in, so that no check runs an agent's program.
    askProgram: async () => ({
      models: [
        {
          id: "opus",
          model: "claude-opus-5-5",
          efforts: ["low", "high"],
          defaultEffort: "high",
        },
        {
          id: "haiku",
          model: "claude-haiku-5-5",
          efforts: [],
          defaultEffort: null,
        },
      ],
      commands: [
        { name: "/compact", description: "Compact the conversation" },
        { name: "/autocompact", description: "Set when to compact" },
        { name: "$handoff", description: "Hand the work off" },
      ],
    }),
    ...more,
  });
}

// ---------------------------------------------------------------------------
// Chrome and the DevTools protocol, over Bun's WebSocket

let chrome: Bun.Subprocess | undefined;
/** Chrome's profile and temp folder, which stopChrome removes. */
let chromeDir: string | undefined;
let socket: WebSocket | undefined;
let lastId = 0;
const replies = new Map<
  number,
  (reply: { result?: unknown; error?: { message: string } }) => void
>();
/** The page's DevTools session. Once it is set, every command goes to the page. */
let page: string | undefined;
/** The bodies of the POST /api/refresh requests that the page sent. */
export const refreshes: unknown[] = [];

/**
 * Starts headless Chrome with its profile and its temp folder in `dir`, and
 * opens one page, which may use the clipboard on `origin`. Chrome leaves
 * folders of 150 to 600 MB in its temp folder when it is killed, so it gets
 * one of its own, which stopChrome removes with the profile.
 */
export async function startChrome(dir: string, origin: string): Promise<void> {
  // Bun's dev server bundles a page at its first request, and then reloads
  // the pages that are open. So the frame, the one page that every route
  // serves, is bundled before Chrome opens it.
  await fetch(new URL("/", origin));
  chromeDir = dir;
  const temp = join(dir, "tmp");
  mkdirSync(temp, { recursive: true });
  // With port 0, Chrome picks a free port and writes it to this file.
  // The back-forward cache would keep each page of an earlier test with its
  // SSE stream open, and the seventh page would wait for a free connection.
  chrome = Bun.spawn(
    [
      "google-chrome",
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "--disable-features=BackForwardCache",
      "about:blank",
    ],
    {
      env: { ...process.env, TMPDIR: temp },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  const portFile = Bun.file(join(dir, "DevToolsActivePort"));
  await waitFor(
    async () => (await portFile.text()).includes("/devtools/browser/"),
    "Chrome",
  );
  const [port, path] = (await portFile.text()).split("\n");
  await connect(`ws://127.0.0.1:${port}${path}`);
  await cdp("Browser.grantPermissions", {
    origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  const { targetId } = await cdp<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
  });
  ({ sessionId: page } = await cdp<{ sessionId: string }>(
    "Target.attachToTarget",
    { targetId, flatten: true },
  ));
  // A headless page has no focus, and the clipboard works only with it.
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  // Refresh all sends the filters as a query, so the pattern ends in "*".
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/refresh*" }] });
}

export async function stopChrome(): Promise<void> {
  socket?.close();
  chrome?.kill();
  await chrome?.exited;
  if (chromeDir) rmSync(chromeDir, { recursive: true, force: true });
  chrome = undefined;
  chromeDir = undefined;
  socket = undefined;
  page = undefined;
  replies.clear();
  refreshes.length = 0;
}

async function connect(url: string) {
  const ws = new WebSocket(url);
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      replies.get(message.id)?.(message);
      replies.delete(message.id);
    } else if (message.method === "Fetch.requestPaused") {
      // A refresh stops here: record its body and answer as the server does.
      const { requestId, request } = message.params;
      refreshes.push(JSON.parse(request.postData));
      cdp("Fetch.fulfillRequest", {
        requestId,
        responseCode: 202,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: btoa("{}"),
      });
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  socket = ws;
}

/** Sends a command to the page, or to the tab of `session` (openTab). */
export function cdp<T = unknown>(
  method: string,
  params: object = {},
  session = page,
): Promise<T> {
  if (!socket) throw new Error("Chrome is not connected");
  const id = ++lastId;
  socket.send(JSON.stringify({ id, method, params, sessionId: session }));
  return new Promise((resolve, reject) => {
    replies.set(id, ({ result, error }) =>
      error
        ? reject(new Error(`${method}: ${error.message}`))
        : resolve(result as T),
    );
  });
}

/**
 * Evaluates an expression in the page, or in the tab of `session` (openTab),
 * and returns its value. It awaits a promise.
 */
export async function js<T>(expression: string, session = page): Promise<T> {
  const { result, exceptionDetails } = await cdp<{
    result: { value: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    session,
  );
  if (exceptionDetails) {
    throw new Error(
      exceptionDetails.exception?.description ?? exceptionDetails.text,
    );
  }
  return result.value;
}

/**
 * The element that the view in `buffer` scrolls in, as a JS expression: the
 * buffer's root, or on a conversation's page its conversation part, which
 * shares the root with the log of its branches (src/page/log.ts).
 */
const scrollerOf = (buffer: string) =>
  `((b) => b?.querySelector(":scope > .part.conversation") ?? b)(${buffer})`;

/** The element that the page scrolls in, in the first window, in place of the document (src/page/frame.ts). */
export const SCROLLER = scrollerOf(`document.querySelector(".buffer")`);

/** The element that the view in the window `id` scrolls in (src/page/frame.ts), as a JS expression. */
export const rootIn = (id: string) =>
  scrollerOf(
    `document.querySelector('.window[data-window="${id}"] > .buffer')`,
  );

/**
 * Splits the active window with C-x 3, or with `below` with C-x 2, and
 * returns the new window's ID once its view's root shows. The old window
 * stays active.
 */
export async function splitWindow(below = false): Promise<string> {
  const ids = () =>
    js<string[]>(
      `[...document.querySelectorAll(".windows > .window")].map((w) => w.dataset.window)`,
    );
  const before = await ids();
  await press(below ? "C-x 2" : "C-x 3");
  let added: string | undefined;
  await waitFor(async () => {
    added = (await ids()).find((id) => !before.includes(id));
    return !!added && (await js<boolean>(`!!${rootIn(added)}`));
  }, "the new window");
  return added ?? "";
}

/** Whether the page fits its window's width, and the document does not scroll at all. */
export const FITS = `(() => {
  const view = ${SCROLLER};
  const doc = document.documentElement;
  return view.scrollWidth <= view.clientWidth && doc.scrollWidth <= doc.clientWidth && doc.scrollHeight <= doc.clientHeight;
})()`;

/**
 * Counts, before the page's own scripts run, the event streams that are open
 * (window.streams), and the listeners on the window, the document, and the
 * visual viewport that no abort or removal ended (window.listeners()).
 */
export const TRACK = `
  window.streams = new Set();
  window.EventSource = class extends EventSource {
    constructor(url, options) {
      super(url, options);
      streams.add(this);
    }
    close() {
      streams.delete(this);
      super.close();
    }
  };
  const active = new Set();
  window.listeners = () => active.size;
  const capture = (options) =>
    typeof options === "object" ? !!options?.capture : !!options;
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    const signal = typeof options === "object" ? options?.signal : undefined;
    if ([window, document, visualViewport].includes(this) && !signal?.aborted) {
      const entry = { target: this, type, listener, capture: capture(options) };
      active.add(entry);
      signal?.addEventListener("abort", () => active.delete(entry));
    }
    return add.call(this, type, listener, options);
  };
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    for (const entry of active)
      if (entry.target === this && entry.type === type && entry.listener === listener && entry.capture === capture(options))
        active.delete(entry);
    return remove.call(this, type, listener, options);
  };`;
export const openStreams = () =>
  js<number>(
    "[...window.streams].filter((s) => s.readyState !== EventSource.CLOSED).length",
  );

/**
 * Opens `url` in a second tab of the browser, with the page's storage, and
 * returns its session for `js`, and its close.
 */
export async function openTab(url: string) {
  const { targetId } = await cdp<{ targetId: string }>("Target.createTarget", {
    url,
  });
  const { sessionId } = await cdp<{ sessionId: string }>(
    "Target.attachToTarget",
    { targetId, flatten: true },
  );
  return {
    session: sessionId,
    close: () => cdp("Target.closeTarget", { targetId }),
  };
}

/** Waits until an expression in the page is true. */
export const until = (expression: string) =>
  waitFor(() => js<boolean>(expression), expression, 3_000);

/** The page timers that the checks shorten (src/page/timers.ts), in ms. */
export const PAGE_TIMERS: Record<TimerName, number> = {
  // Well over the pauses of 250 ms between the keys of keys-live.ts.
  reloadPause: 1_000,
  streamDown: 1_000,
  notice: 2_000,
  openFocus: 1_000,
  // Longer than a restart of keys-live.ts's server.
  resend: 3_000,
  // Longer than the pause between two keys of a check.
  avy: 400,
};

/**
 * Loads a URL as a fresh page: without the origin's localStorage and
 * IndexedDB and the tab's sessionStorage, so the page starts with its
 * default settings, no selection, and no drafts, but with the checks' page
 * timers. The detour goes through the
 * server's 404 page, which has the origin's storage but none of the pages'
 * script, and makes sure the checks read the new page.
 */
export async function load(url: string): Promise<void> {
  const detour = new URL("/not-a-page", url).href;
  await cdp("Page.navigate", { url: detour });
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`localStorage.clear();
    localStorage.setItem(${JSON.stringify(TIMERS)}, ${JSON.stringify(JSON.stringify(PAGE_TIMERS))});
    sessionStorage.clear();
    new Promise((done) => {
      const remove = indexedDB.deleteDatabase("herdr-dashboard");
      remove.onsuccess = remove.onerror = done;
    })`);
  await cdp("Page.navigate", { url });
}

// ---------------------------------------------------------------------------
// Keys

const MODIFIER = { M: 1, C: 2, s: 4, S: 8 }; // Alt, Ctrl, Super, Shift

/** Keys besides letters and digits, as [key, code, keyCode]. */
const KEYS: Record<string, [string, string, number]> = {
  RET: ["Enter", "Enter", 13],
  TAB: ["Tab", "Tab", 9],
  ESC: ["Escape", "Escape", 27],
  "<down>": ["ArrowDown", "ArrowDown", 40],
  "<up>": ["ArrowUp", "ArrowUp", 38],
  "<right>": ["ArrowRight", "ArrowRight", 39],
  "<left>": ["ArrowLeft", "ArrowLeft", 37],
  PgDn: ["PageDown", "PageDown", 34],
  PgUp: ["PageUp", "PageUp", 33],
  Home: ["Home", "Home", 36],
  End: ["End", "End", 35],
  Backspace: ["Backspace", "Backspace", 8],
  " ": [" ", "Space", 32],
  SPC: [" ", "Space", 32],
  "-": ["-", "Minus", 189],
  "/": ["/", "Slash", 191],
  "?": ["?", "Slash", 191],
  ",": [",", "Comma", 188],
  "<": ["<", "Comma", 188],
  ">": [">", "Period", 190],
  ".": [".", "Period", 190],
  "[": ["[", "BracketLeft", 219],
  "]": ["]", "BracketRight", 221],
  ":": [":", "Semicolon", 186],
  ";": [";", "Semicolon", 186],
  "'": ["'", "Quote", 222],
  "!": ["!", "Digit1", 49],
  "@": ["@", "Digit2", 50],
  "^": ["^", "Digit6", 54],
  "`": ["`", "Backquote", 192],
  "+": ["+", "Equal", 187],
  "*": ["*", "Digit8", 56],
};

function keyOf(name: string): [string, string, number] {
  const known = KEYS[name];
  if (known) return known;
  const upper = name.toUpperCase();
  if (/^[a-z]$/i.test(name)) return [name, `Key${upper}`, upper.charCodeAt(0)];
  if (/^\d$/.test(name)) return [name, `Digit${name}`, name.charCodeAt(0)];
  throw new Error(`no key "${name}"`);
}

/** Presses one key, such as "n", "N", "?", or "RET", with modifier bits. */
async function pressKey(name: string, modifiers = 0) {
  const [key, code, keyCode] = keyOf(name);
  const bits = /^[A-Z?<>!@^:+*]$/.test(key)
    ? modifiers | MODIFIER.S
    : modifiers;
  // A key types its character, unless Ctrl or Alt is down. Enter types "\r".
  const typed = key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
  const text = bits & (MODIFIER.C | MODIFIER.M) ? undefined : typed;
  const event = { key, code, windowsVirtualKeyCode: keyCode, modifiers: bits };
  await cdp("Input.dispatchKeyEvent", {
    ...event,
    type: text ? "keyDown" : "rawKeyDown",
    text,
  });
  await cdp("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
}

/** Presses keys in Emacs notation, such as "n", "C-x n s", "M-x", "M--", or "S-TAB". */
export async function press(keys: string) {
  for (const chord of keys.split(" ")) {
    const [, mods = "", name = chord] =
      /^((?:[CMsS]-)*)(.+)$/.exec(chord) ?? [];
    let bits = 0;
    for (const m of mods.split("-").filter(Boolean))
      bits |= MODIFIER[m as keyof typeof MODIFIER];
    await pressKey(name, bits);
  }
}

/** Types text into the focused field, one key per character. */
export async function type(text: string) {
  for (const char of text) await pressKey(char);
}

/**
 * Presses one key and returns whether the page kept it from the browser. The
 * window listener runs after the page's own listener on document.
 */
export async function prevented(key: string): Promise<boolean> {
  await js(
    `addEventListener("keydown", (e) => { window.prevented = e.defaultPrevented; }, { once: true })`,
  );
  await press(key);
  return js<boolean>("window.prevented");
}

// ---------------------------------------------------------------------------
// Reading the page

/** The data-key of each element that a selector matches. */
export const keysOf = (selector: string) =>
  js<(string | undefined)[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => el.dataset.key)`,
  );
/** The data-key of the selected item, as src/page/keyboard.ts marks it. */
export const selected = () => keysOf(".selected");
export const isOpen = (id: string) =>
  js<boolean>(`document.getElementById("${id}")?.open ?? false`);
export const focused = () => js<string>("document.activeElement?.id ?? ''");
export const text = (selector: string) =>
  js<string | null>(
    `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`,
  );
export const untilClipboard = (text: string) =>
  until(
    `navigator.clipboard.readText().then((t) => t === ${JSON.stringify(text)})`,
  );
