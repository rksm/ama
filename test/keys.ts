// Keyboard check of the page in headless Chrome. Run it with `just keys`.
//
// It starts `herdr --session hd-keys-<pid> server` with two workspaces of two
// stand-in agents each, runs the dashboard against it, and opens the page in
// headless Chrome. Each test loads the page with the default settings, presses
// keys over the DevTools protocol, and reads the DOM through the hooks that
// docs/keys.org names. The test answers each POST /api/refresh itself, so no
// Codex run starts. It closes only its own stand-in, and stops and deletes
// only its own session.
//
// The stand-ins come from runStandIn in test/session.ts. The test sets their
// status with `herdr pane report-agent`.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { join } from "node:path";
import { startDashboard } from "../src/server/server.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { testSession, waitFor } from "./session.ts";

// The session's temp dir holds the dashboard's state and Chrome's profile.
const session = testSession("keys");
const { herdr } = session;

setDefaultTimeout(15_000);

// ---------------------------------------------------------------------------
// The DevTools protocol, over Bun's WebSocket

let socket: WebSocket | undefined;
let lastId = 0;
const replies = new Map<
  number,
  (reply: { result?: unknown; error?: { message: string } }) => void
>();
/** The page's DevTools session. Once it is set, every command goes to the page. */
let page: string | undefined;
/** The bodies of the POST /api/refresh requests that the page sent. */
const refreshes: unknown[] = [];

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

function cdp<T = unknown>(method: string, params: object = {}): Promise<T> {
  if (!socket) throw new Error("Chrome is not connected");
  const id = ++lastId;
  socket.send(JSON.stringify({ id, method, params, sessionId: page }));
  return new Promise((resolve, reject) => {
    replies.set(id, ({ result, error }) =>
      error
        ? reject(new Error(`${method}: ${error.message}`))
        : resolve(result as T),
    );
  });
}

/** Evaluates an expression in the page and returns its value. It awaits a promise. */
async function js<T>(expression: string): Promise<T> {
  const { result, exceptionDetails } = await cdp<{
    result: { value: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (exceptionDetails) {
    throw new Error(
      exceptionDetails.exception?.description ?? exceptionDetails.text,
    );
  }
  return result.value;
}

/** Waits until an expression in the page is true. */
const until = (expression: string) =>
  waitFor(() => js<boolean>(expression), expression, 3_000);

const MODIFIER = { M: 1, C: 2, S: 8 }; // Alt, Ctrl, Shift

/** Keys besides letters and digits, as [key, code, keyCode]. */
const KEYS: Record<string, [string, string, number]> = {
  RET: ["Enter", "Enter", 13],
  TAB: ["Tab", "Tab", 9],
  ESC: ["Escape", "Escape", 27],
  "<down>": ["ArrowDown", "ArrowDown", 40],
  "<up>": ["ArrowUp", "ArrowUp", 38],
  "<right>": ["ArrowRight", "ArrowRight", 39],
  PgDn: ["PageDown", "PageDown", 34],
  PgUp: ["PageUp", "PageUp", 33],
  " ": [" ", "Space", 32],
  "/": ["/", "Slash", 191],
  "?": ["?", "Slash", 191],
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
  const bits = /^[A-Z?]$/.test(key) ? modifiers | MODIFIER.S : modifiers;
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

/** Presses keys in Emacs notation, such as "n", "C-x n s", "M-x", or "S-TAB". */
async function press(keys: string) {
  for (const chord of keys.split(" ")) {
    const parts = chord.split("-");
    const name = parts.pop() ?? "";
    let bits = 0;
    for (const m of parts) bits |= MODIFIER[m as keyof typeof MODIFIER];
    await pressKey(name, bits);
  }
}

/** Types text into the focused field, one key per character. */
async function type(text: string) {
  for (const char of text) await pressKey(char);
}

// ---------------------------------------------------------------------------
// The page, through the hooks in docs/keys.org

/** The data-key of each row in order: "group <key>" or "agent local/<pane>". */
const rows = () =>
  js<string[]>(
    `[...document.querySelectorAll("#rows tr[data-key]")].map((tr) => tr.dataset.key)`,
  );
/** The data-key of each row that a selector matches. */
const keysOf = (selector: string) =>
  js<(string | undefined)[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((tr) => tr.dataset.key)`,
  );
const selected = () => keysOf("#rows tr.selected");
const agentKey = (pane: string) => `agent local/${pane}`;
/** The pane IDs of the agent rows in order. */
const agentPanes = async () =>
  (await rows())
    .filter((key) => key.startsWith("agent "))
    .map((key) => key.slice(agentKey("").length));
const isOpen = (id: string) =>
  js<boolean>(`document.getElementById("${id}")?.open ?? false`);
const focused = () => js<string>("document.activeElement?.id ?? ''");
const text = (selector: string) =>
  js<string | null>(
    `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`,
  );
// The agent panel's prompt box and result line (see src/page/agent-panel.ts).
const PROMPT = "#panel textarea";
const RESULT = "#panel .result";
const rowOf = (pane: string) => `#rows tr[data-key="${agentKey(pane)}"]`;
const untilClipboard = (text: string) =>
  until(
    `navigator.clipboard.readText().then((t) => t === ${JSON.stringify(text)})`,
  );
/** The text on a stand-in's screen, through the dashboard's API. */
const screen = async (pane: string) => {
  const res = await fetch(new URL(`api/agents/local/${pane}/screen`, base));
  return ((await res.json()) as { text: string }).text;
};

/**
 * Presses one key and returns whether the page kept it from the browser. The
 * window listener runs after the page's own listener on document.
 */
async function prevented(key: string): Promise<boolean> {
  await js(
    `addEventListener("keydown", (e) => { window.prevented = e.defaultPrevented; }, { once: true })`,
  );
  await press(key);
  return js<boolean>("window.prevented");
}

/** Selects a row on a fresh page, where no row is selected yet. */
async function select(key: string) {
  const index = (await rows()).indexOf(key);
  if (index < 0) throw new Error(`no row ${key}`);
  for (let i = 0; i <= index; i++) await press("n");
  expect(await selected()).toEqual([key]);
}

// ---------------------------------------------------------------------------
// Setup

let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
let chrome: Bun.Subprocess | undefined;
let base = "";
/** The stand-ins' pane IDs. The test closes only `closable`. */
const pane = { blocked: "", idle: "", other: "", closable: "" };

beforeAll(async () => {
  await session.start();

  // Both labels hold an "n", so a search for "n" hides no row.
  const workspace = async (label: string) => {
    const created = await herdr(
      "workspace",
      "create",
      "--cwd",
      "/tmp",
      "--label",
      label,
    );
    const root = created.result.root_pane.pane_id;
    const split = await herdr(
      "pane",
      "split",
      root,
      "--direction",
      "right",
      "--no-focus",
    );
    return [root, split.result.pane.pane_id];
  };
  [pane.blocked, pane.idle] = await workspace("frontend");
  [pane.other, pane.closable] = await workspace("backend");
  for (const id of Object.values(pane)) {
    await session.runStandIn(id, "omp");
  }

  dashboard = await startDashboard({
    targets: [session.target],
    port: 0,
    staleDays: 7,
    concurrency: 1,
    stateDir: join(session.dir, "state"),
    // No such file: the defaults.
    configFile: join(session.dir, "config.yaml"),
  });
  base = dashboard.url.href;
  const view = async () =>
    (await (await fetch(new URL("api/agents", base))).json()) as AgentsJson;
  await waitFor(async () => (await view()).total === 4, "the stand-ins");
  for (const id of Object.values(pane)) {
    await session.reportAgent(
      id,
      "omp",
      id === pane.blocked ? "blocked" : "idle",
    );
  }
  await waitFor(
    async () => (await view()).counts.blocked === 1,
    "the blocked stand-in",
  );

  // With port 0, Chrome picks a free port and writes it to this file.
  // The back-forward cache would keep each page of an earlier test with its
  // SSE stream open, and the seventh page would wait for a free connection.
  const profile = join(session.dir, "chrome");
  chrome = Bun.spawn(
    [
      "google-chrome",
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--disable-features=BackForwardCache",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  const portFile = Bun.file(join(profile, "DevToolsActivePort"));
  await waitFor(
    async () => (await portFile.text()).includes("/devtools/browser/"),
    "Chrome",
  );
  const [port, path] = (await portFile.text()).split("\n");
  await connect(`ws://127.0.0.1:${port}${path}`);
  await cdp("Browser.grantPermissions", {
    origin: dashboard.url.origin,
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
  await cdp("Fetch.enable", { patterns: [{ urlPattern: "*/api/refresh" }] });
}, 60_000);

// Each test starts on a fresh page: default settings, no selection, all rows.
// The detour through about:blank makes sure the checks read the new page.
beforeEach(async () => {
  await cdp("Page.navigate", { url: "about:blank" });
  await until(`location.href === "about:blank"`);
  await cdp("Storage.clearDataForOrigin", {
    origin: new URL(base).origin,
    storageTypes: "local_storage",
  });
  await cdp("Page.navigate", { url: base });
  // The close test runs last, so all four stand-ins are there.
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
  );
});

afterAll(async () => {
  socket?.close();
  chrome?.kill();
  await chrome?.exited;
  await dashboard?.stop();
  await session.stop();
}, 30_000); // `herdr server stop` may wait up to 15 s

// ---------------------------------------------------------------------------
// The keys

test("n, p, C-n, and the arrows move the selection", async () => {
  const keys = await rows();
  expect(await selected()).toEqual([]);
  const steps: [string, number][] = [
    ["n", 0],
    ["n", 1],
    ["p", 0],
    ["C-n", 1],
    ["<down>", 2],
    ["<up>", 1],
  ];
  for (const [key, index] of steps) {
    await press(key);
    expect(await selected(), `after ${key}`).toEqual([keys[index]]);
  }
  expect(await keysOf('#rows tr[aria-current="true"]')).toEqual([keys[1]]);
});

test("M-n, M-p, C-↓, and C-↑ jump between group headers", async () => {
  const headers = (await rows()).filter((key) => key.startsWith("group "));
  expect(headers).toHaveLength(2);
  await press("n");
  expect(await selected()).toEqual([headers[0]]);
  await press("M-n");
  expect(await selected()).toEqual([headers[1]]);
  await press("M-p");
  expect(await selected()).toEqual([headers[0]]);
  await press("C-<down>");
  expect(await selected()).toEqual([headers[1]]);
  await press("C-<up>");
  expect(await selected()).toEqual([headers[0]]);
});

test("TAB folds the selected group, and S-TAB folds all, then unfolds all", async () => {
  await press("n");
  await press("TAB");
  expect(await agentPanes()).toHaveLength(2);
  await press("S-TAB");
  expect(await agentPanes()).toHaveLength(0);
  await press("S-TAB");
  expect(await agentPanes()).toHaveLength(4);
});

test("RET opens the panel, M-n moves it to the next agent, and ESC closes it", async () => {
  const [first, second] = await agentPanes();
  if (!first || !second) throw new Error("too few agents");
  await select(agentKey(first));
  await press("RET");
  expect(await isOpen("panel")).toBe(true);
  expect(await text("#panel-title")).toEndWith(` · ${first}`);
  await press("M-n");
  expect(await text("#panel-title")).toEndWith(` · ${second}`);
  await press("ESC");
  expect(await isOpen("panel")).toBe(false);
});

test("/ goes to the search field, n types there, and ESC leaves it", async () => {
  await press("n");
  const before = await selected();
  await press("/");
  expect(await focused()).toBe("q");
  await press("n");
  expect(await js<string>(`document.getElementById("q").value`)).toBe("n");
  expect(await selected()).toEqual(before);
  await press("ESC");
  expect(await focused()).not.toBe("q");
  expect(await js<string>(`document.getElementById("q").value`)).toBe("n");
});

test("M-x opens the palette, words filter it, RET runs an entry, PgDn and PgUp page, and C-g closes it", async () => {
  await press("M-x");
  expect(await isOpen("palette")).toBe(true);
  expect(await focused()).toBe("palette-input");
  await type("group status");
  const entries = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li")].filter((li) => li.checkVisibility()).map((li) => li.textContent.toLowerCase())`,
  );
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry).toContain("group");
    expect(entry).toContain("status");
  }
  expect(
    await js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"]')?.textContent ?? null`,
    ),
  ).toContain("Group by status");
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  expect(await js<string>(`document.getElementById("group").value`)).toBe(
    "status",
  );

  await press("M-x");
  expect(await isOpen("palette")).toBe(true);
  const active = () =>
    js<number>(
      `[...document.querySelectorAll("#palette-list li")].findIndex((li) => li.ariaSelected === "true")`,
    );
  const count = await js<number>(
    `document.querySelectorAll("#palette-list li").length`,
  );
  // One page: past the next entry, but short of the last one.
  await press("PgDn");
  expect(await active()).toBeGreaterThan(1);
  expect(await active()).toBeLessThan(count - 1);
  await press("PgUp");
  expect(await active()).toBe(0);
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
});

test("? opens the help, and ESC closes it", async () => {
  await press("?");
  expect(await isOpen("help")).toBe(true);
  await press("ESC");
  expect(await isOpen("help")).toBe(false);
});

test("C-x n s narrows to the selected row's workspace, and C-x n w widens", async () => {
  await select(agentKey(pane.idle));
  await press("C-x");
  expect(await text("#echo")).toContain("C-x");
  await press("n");
  expect(await text("#echo")).toContain("C-x n");
  await press("s");
  expect(await js<string>("location.search")).toContain("workspace=");
  expect((await agentPanes()).sort()).toEqual([pane.blocked, pane.idle].sort());
  await press("C-x n w");
  expect(await js<string>("location.search")).not.toContain("workspace=");
  expect(await agentPanes()).toHaveLength(4);
});

test("1 to 4 switch the presets, and t d toggles the Done chip", async () => {
  const preset = () =>
    js<string | null>(
      `document.querySelector('#preset button[aria-pressed="true"]')?.dataset.preset ?? null`,
    );
  const presets: [string, string][] = [
    ["2", "open"],
    ["3", "done"],
    ["4", "you"],
    ["1", "all"],
  ];
  for (const [key, name] of presets) {
    await press(key);
    expect(await preset(), `after ${key}`).toBe(name);
  }
  const done = () =>
    js<string | null>(
      `document.querySelector('#chips [data-status="done"]').getAttribute("aria-pressed")`,
    );
  await press("t d");
  expect(await done()).toBe("false");
  await press("t d");
  expect(await done()).toBe("true");
});

test("w copies the pane ID", async () => {
  await select(agentKey(pane.idle));
  await press("w");
  await untilClipboard(pane.idle);
});

test("w copies the pane ID of the row that holds the focus", async () => {
  // Each group holds two agents, so the second agent row follows the first.
  const [first, second] = await agentPanes();
  if (!first || !second) throw new Error("too few agents");
  const focusedRow = () =>
    js<string | null>(
      `document.activeElement?.closest("tr[data-key]")?.dataset.key ?? null`,
    );
  await js(`document.querySelector('${rowOf(first)} button').focus()`);
  for (let i = 0; i < 10 && (await focusedRow()) === agentKey(first); i++) {
    await press("TAB");
  }
  expect(await focusedRow()).toBe(agentKey(second));
  await js(`navigator.clipboard.writeText("")`);
  await press("w");
  await untilClipboard(second);
});

test("a focused row button keeps RET and TAB", async () => {
  const button = `document.querySelector('${rowOf(pane.idle)} [data-act="copy-pane"]')`;
  await js(`${button}.focus()`);
  await js(`navigator.clipboard.writeText("")`);
  // RET presses the button, which copies the pane ID.
  expect(await prevented("RET")).toBe(false);
  await untilClipboard(pane.idle);
  expect(await prevented("TAB")).toBe(false);
  expect(await js<boolean>(`document.activeElement !== ${button}`)).toBe(true);
});

test("a click selects its row, and the selection survives a live update", async () => {
  await js(`document.querySelector('${rowOf(pane.other)}').click()`);
  expect(await selected()).toEqual([agentKey(pane.other)]);
  await session.reportAgent(pane.other, "omp", "working");
  await until(`!!document.querySelector('${rowOf(pane.other)} .s-working')`);
  expect(await selected()).toEqual([agentKey(pane.other)]);
  await session.reportAgent(pane.other, "omp", "idle");
});

test("C-c on selected text stays with the browser, and C-c C-c and C-RET send a prompt", async () => {
  await js(`getSelection().selectAllChildren(document.querySelector("h1"))`);
  expect(await prevented("C-c")).toBe(false);

  await select(agentKey(pane.idle));
  await press("RET");
  expect(await js<boolean>(`document.activeElement.matches("${PROMPT}")`)).toBe(
    true,
  );
  await type("first");
  await js(`document.querySelector("${PROMPT}").select()`);
  expect(await prevented("C-c")).toBe(false);
  await press("<right>"); // Ends the selection.
  await press("C-c C-c");
  await waitFor(async () => (await text(RESULT)) === "Sent.", "Sent.", 3_000);
  await waitFor(
    async () => (await screen(pane.idle)).includes("got: first"),
    "the first prompt",
  );

  await type("second");
  await press("C-RET");
  await waitFor(
    async () => (await screen(pane.idle)).includes("got: second"),
    "the second prompt",
  );
  expect(await text(RESULT)).toBe("Sent.");
});

test("M-n on the last agent leaves the panel as it is", async () => {
  // A search for the pane ID leaves one agent, which is then the last.
  await cdp("Page.navigate", {
    url: `${base}?search=${encodeURIComponent(pane.idle)}`,
  });
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 1`,
  );
  await select(agentKey(pane.idle));
  await press("RET");
  await type("third");
  await press("C-RET");
  await waitFor(async () => (await text(RESULT)) === "Sent.", "Sent.", 3_000);
  await press("M-n");
  expect(await text("#echo")).toMatch(/no next agent/i);
  expect(await isOpen("panel")).toBe(true);
  expect(await text(RESULT)).toBe("Sent.");
  expect(await text("#panel-title")).toEndWith(` · ${pane.idle}`);
});

test("g, C-u g, and r ask for summaries", async () => {
  refreshes.length = 0;
  await press("g");
  await waitFor(() => refreshes.length === 1, "g's refresh", 3_000);
  expect(refreshes[0]).toEqual({ scope: "all", force: false });
  await press("C-u g");
  await waitFor(() => refreshes.length === 2, "C-u g's refresh", 3_000);
  expect(refreshes[1]).toEqual({ scope: "all", force: true });
  await select(agentKey(pane.other));
  await press("r");
  await waitFor(() => refreshes.length === 3, "r's refresh", 3_000);
  expect(refreshes[2]).toEqual({
    scope: "agent",
    machine: "local",
    pane_id: pane.other,
    force: false,
  });
});

// Sets the status of the stand-in that the last test closes, so the other
// tests see no status set by hand.
test("S d sets the agent's status to Done, and does nothing on a group header", async () => {
  await select(agentKey(pane.closable));
  await press("S d");
  await until(`!!document.querySelector('${rowOf(pane.closable)} .s-done')`);
  await until(
    `document.getElementById("echo").textContent === "Status set to Done"`,
  );
  await press("u");
  await press("S d");
  expect(await text("#echo")).toBe("No agent selected");
});

// Runs last: the other tests expect all four stand-ins.
test("k asks before it closes an agent: n cancels, y closes", async () => {
  const key = agentKey(pane.closable);
  await select(key);
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
  // The page closes the agent only when the dialog returns "close".
  expect(
    await js<string>(`document.getElementById("close-dialog").returnValue`),
  ).not.toBe("close");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  await press("y");
  await waitFor(
    () => js<boolean>(`!document.querySelector('${rowOf(pane.closable)}')`),
    "the closed agent to leave the page",
  );
});
