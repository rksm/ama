// Key check of the pages across a restart of the server and across new code
// (BRIEF.org, "Design of the live changes"). Run it with `just keys`.
//
// The dashboard runs as a process of its own (test/live-server.ts), from a
// copy of src/ and test/ in the session's temp dir, in production mode as
// the service runs. Chrome reaches it through a small proxy that answers 502
// while the server is down, as `tailscale serve` does. A check stops the
// server, may change the copy's code, and starts it again. Each changed page
// script sets `codeVersion`, so the check sees which code a page runs. It
// stops only its own units and processes.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentRecord } from "../src/runner/record.ts";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record } from "../src/server/fixtures/record.ts";
import { agentOf } from "../src/server/records.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  isOpen,
  js,
  load,
  PAGE_TIMERS,
  press,
  rootIn,
  SCROLLER,
  selected,
  splitWindow,
  startChrome,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import { fakeSession, waitFor } from "./fake-session.ts";

setDefaultTimeout(60_000);

const session = fakeSession("live");
const ROOT = join(import.meta.dir, "..");
/** The copy of the code that the server runs. */
const COPY = join(session.dir, "code");
const CLAUDE_DIR = join(session.dir, "claude");
const sessionId = crypto.randomUUID();
const TRANSCRIPT = join(
  CLAUDE_DIR,
  "projects",
  `-tmp-${session.name}`,
  `${sessionId}.jsonl`,
);

// ---------------------------------------------------------------------------
// The server, its code, and the proxy

let port = 0;
let server: Bun.Subprocess | undefined;
/** What the proxy saw, in order: "page <path>" for a page load, and "prompt answered". */
const seen: string[] = [];
/** The proxy holds the next prompt until this promise settles. */
let held: Promise<void> | null = null;

function freePort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const free = probe.port as number;
  probe.stop(true);
  return free;
}

/** A JSON answer of the server itself, or null while it is down. */
async function backend<T>(path: string): Promise<T | null> {
  try {
    return (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as T;
  } catch {
    return null;
  }
}

interface Pages {
  served: Record<string, { script: string }> | null;
  open: { page: string; commit: string | null }[];
}

async function startServer(): Promise<void> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(AMA_AGENT|AMA_SESSION|AMA_WORKSPACE|HERDR_)/.test(key),
    ),
  );
  server = Bun.spawn(
    [
      process.execPath,
      join(COPY, "test", "live-server.ts"),
      session.name,
      session.dir,
      String(port),
    ],
    {
      cwd: COPY,
      env: { ...env, NODE_ENV: "production" },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  await waitFor(
    async () => (await backend<Pages>("/api/pages"))?.served != null,
    "the server",
  );
}

async function stopServer(): Promise<void> {
  server?.kill("SIGTERM");
  await server?.exited;
  server = undefined;
}

/** Restarts the server, after `change` changed its code, and `downMs` while it is down. */
async function restart(change?: () => void, downMs = 0): Promise<void> {
  await stopServer();
  change?.();
  if (downMs) await Bun.sleep(downMs);
  await startServer();
}

/** The number of the newest change of a page's script, across all scripts. */
let lastVersion = 0;
/**
 * Changes a page's script: it sets codeVersion to the next number, which it
 * returns. The frame's bundle holds several changed scripts, so the newest
 * change wins in any order of their modules.
 */
function changeScript(file: string): number {
  const version = ++lastVersion;
  appendFileSync(
    join(COPY, "src", "page", file),
    `\n(globalThis as Record<string, unknown>).codeVersion = Math.max(Number((globalThis as Record<string, unknown>).codeVersion ?? 0), ${version});\n`,
  );
  return version;
}

const codeVersion = () => js<number | null>("globalThis.codeVersion ?? null");

/**
 * Waits until the server lists an open page of the kind, on the code that
 * it serves, or with `older`, on other code.
 */
const untilPageOpen = (page: string, older = false) =>
  waitFor(async () => {
    const pages = await backend<Pages>("/api/pages");
    return !!pages?.open.some(
      (p) => p.page === page && (p.commit === null) === older,
    );
  }, `an open ${page} page`);

const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req, srv) {
    srv.timeout(req, 0);
    const url = new URL(req.url);
    url.port = String(port);
    if (req.headers.get("sec-fetch-mode") === "navigate")
      seen.push(`page ${url.pathname}`);
    const prompt = req.method === "POST" && url.pathname.endsWith("/prompt");
    const body = req.method === "GET" ? undefined : await req.arrayBuffer();
    if (prompt && held) {
      const hold = held;
      held = null;
      await hold;
    }
    // As for tailscale serve's tailnet name, the server takes the proxy's
    // requests as its own.
    const headers = new Headers(req.headers);
    headers.set("host", url.host);
    if (headers.has("origin")) headers.set("origin", url.origin);
    try {
      const answer = await fetch(url, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        timeout: false,
      } as RequestInit);
      if (prompt) seen.push("prompt answered");
      return new Response(answer.body, {
        status: answer.status,
        headers: answer.headers,
      });
    } catch {
      return new Response("Bad Gateway", { status: 502 });
    }
  },
});
const origin = `http://127.0.0.1:${proxy.port}`;

// ---------------------------------------------------------------------------
// The agents, their transcript, and the closed list

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
const user = (content: unknown) =>
  line({ type: "user", message: { role: "user", content } });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
const call = (id: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id, name: "Bash", input: { command: "ls" } },
      ],
      stop_reason: "tool_use",
    },
  }) + user([{ type: "tool_result", tool_use_id: id, content: "a b" }]);

/** Three pages of entries, the newest with a run of calls and a reply at its end. */
const transcript = [
  ...Array.from(
    { length: 120 },
    (_, i) => user(`Prompt ${i}.`) + reply(`Reply ${i}.`),
  ),
  call("t1"),
  call("t2"),
  reply("Last reply."),
].join("");

/** 150 closed agents, two pages of the closed list: their records, which the check writes into its session, and their entries. */
const closedRecords: AgentRecord[] = Array.from({ length: 150 }, (_, i) =>
  record({
    id: `c${i}`,
    session: session.name,
    name: `closed ${i}`,
    activity: "closed",
    closed: {
      at: Date.now() - (i + 1) * 60_000,
      by: "request",
      reason: "closed on request",
      turn: false,
      call: null,
    },
  }),
);
const closed: ClosedEntry[] = closedRecords.map((r) => ({
  id: r.id,
  closedAt: r.closed?.at ?? 0,
  target: "local",
  machine: "local",
  record: agentOf(r),
  workspaceLabel: "old",
  labels: [],
  summary: null,
  manualStatus: null,
  lastActivity: null,
  outdated: false,
}));

const BLOCKS = "#entries > [data-key]:not([hidden])";
const blockCount = () =>
  js<number>(`document.querySelectorAll(${JSON.stringify(BLOCKS)}).length`);
/** The key of the first block in the reading area, below the bar. */
const firstShown = () =>
  js<string | undefined>(`(() => {
    const bar = document.querySelector("header").getBoundingClientRect().bottom;
    return [...document.querySelectorAll(${JSON.stringify(BLOCKS)})]
      .find((b) => b.getBoundingClientRect().bottom > bar)?.dataset.key;
  })()`);

/** The key of the first block in the reading area of the window `id`, below its bar. */
const firstShownIn = (id: string) =>
  js<string | undefined>(`(() => {
    const root = ${rootIn(id)};
    const bar = root.querySelector("header").getBoundingClientRect().bottom;
    return [...root.querySelectorAll(${JSON.stringify(BLOCKS)})]
      .find((b) => b.getBoundingClientRect().bottom > bar)?.dataset.key;
  })()`);
/** The data-keys of the selected items in the window `id`. */
const selectedIn = (id: string) =>
  js<string[]>(
    `[...${rootIn(id)}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
  );
const atBottomIn = (id: string) =>
  js<boolean>(`(() => {
    const root = ${rootIn(id)};
    return root.scrollTop + root.clientHeight >= root.scrollHeight - 40;
  })()`);
/** Moves the keys to the window `id`, whose list then takes them. */
async function activate(id: string): Promise<void> {
  await js(
    `document.querySelector('.window[data-window="${id}"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`,
  );
  await until(
    `document.querySelector('.window[data-window="${id}"]').classList.contains("active")`,
  );
  await js("document.activeElement?.blur()");
}

let chatPage = "";
let plainPage = "";

beforeAll(async () => {
  await session.start();
  // The copy holds the repo's code as it is in the worktree.
  mkdirSync(COPY);
  for (const part of ["src", "test", "package.json", "tsconfig.json"])
    cpSync(join(ROOT, part), join(COPY, part), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(COPY, "node_modules"));
  mkdirSync(join(TRANSCRIPT, ".."), { recursive: true });
  writeFileSync(TRANSCRIPT, transcript);
  // Two snippets of one key, so that TAB lists them.
  mkdirSync(join(session.dir, "snippets"));
  for (const name of ["one", "two"])
    writeFileSync(
      join(session.dir, "snippets", name),
      `# key: fx\n# --\nSnippet ${name}.`,
    );
  mkdirSync(join(session.dir, "state"));
  for (const r of closedRecords) await session.closedRecord(r);
  writeFileSync(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(closed),
  );
  const workspace = await session.workspace("live", "live", "/tmp");
  await session.agent("chat", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await session.agent("plain", workspace);
  chatPage = `${origin}/agents/local/chat`;
  plainPage = `${origin}/agents/local/plain`;
  port = freePort();
  await startServer();
  await waitFor(async () => {
    const view = await backend<AgentsJson>("/api/agents");
    const agents = view?.groups.flatMap((g) => g.agents) ?? [];
    return (
      agents.find((a) => a.agentId === "chat")?.session?.agent === "claude"
    );
  }, "the chat agent's session");
  await startChrome(join(session.dir, "chrome"), origin);
}, 120_000);

afterAll(async () => {
  await stopChrome();
  await stopServer();
  proxy.stop(true);
  await session.stop();
});

/** Loads the conversation page and waits for its blocks and its prompt box. */
async function loadConversation(url: string, blocks: number): Promise<void> {
  await load(url);
  await waitFor(async () => (await blockCount()) >= blocks, "the blocks");
  await waitFor(
    () => js<boolean>(`document.activeElement?.matches("#dock textarea")`),
    "the focus in the prompt box",
  );
}

/** Scrolls the conversation page to its top until it loaded all older pages, and counts the blocks. */
async function loadOlder(): Promise<number> {
  await waitFor(async () => {
    await js(`${SCROLLER}.scrollTop = 0`);
    return js<boolean>(
      `document.getElementById("top").textContent === "The start of the conversation."`,
    );
  }, "the older pages");
  return blockCount();
}

// ---------------------------------------------------------------------------
// Phase L2: the server's restart

/** Whether the overview's mode line says "reconnecting…". */
const DOWN = `document.querySelector("#mode-line .down")?.textContent === "reconnecting…"`;
const isDown = () => js<boolean>(DOWN);

test("the overview stays across a restart behind a proxy that answers 502, and says the server is down only after a while", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  await untilPageOpen("frame");
  await js("window.alive = true");
  seen.length = 0;

  // Chrome closes the stream at the first 502. The page opens a new one.
  await stopServer();
  await Bun.sleep(PAGE_TIMERS.streamDown / 2);
  expect(await isDown()).toBe(false);
  await startServer();
  await untilPageOpen("frame");
  expect(await isDown()).toBe(false);

  await stopServer();
  await Bun.sleep(PAGE_TIMERS.streamDown + 500);
  expect(await isDown()).toBe(true);
  await startServer();
  await until(`!(${DOWN})`);
  await untilPageOpen("frame");
  expect(await js<boolean>("window.alive === true")).toBe(true);
  expect(seen.filter((s) => s.startsWith("page "))).toEqual([]);
});

test("the conversation page resumes its stream after a restart behind the proxy, with the older pages that it loaded", async () => {
  await loadConversation(chatPage, 10);
  await press("ESC");
  const loaded = await loadOlder();
  await js("window.alive = true");
  await restart(undefined, 1_000);
  await untilPageOpen("frame");
  // A fresh page would have dropped the older pages.
  await Bun.sleep(500);
  expect(await blockCount()).toBe(loaded);
  expect(await js<boolean>("window.alive === true")).toBe(true);
  // The stream follows the transcript again.
  appendFileSync(TRANSCRIPT, reply("After the restart."));
  await until(
    `document.querySelector("#entries").textContent.includes("After the restart.")`,
  );
});

test("a prompt that the page sends while the server is down arrives once", async () => {
  await loadConversation(plainPage, 0);
  await stopServer();
  await type("say once");
  await press("RET");
  await Bun.sleep(1_000);
  await startServer();
  await waitFor(
    async () => (await session.log("plain")).includes("got: say once"),
    "the prompt",
  );
  await Bun.sleep(1_000);
  const got = (await session.log("plain")).match(/got: say once/g);
  expect(got).toHaveLength(1);
  await until(`document.querySelector("#dock textarea").value === ""`);
});

// ---------------------------------------------------------------------------
// Phase L3: new code in the pages

test("a change to the stylesheet alone shows without a reload", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  await js("window.alive = true");
  // A change of a value. A change that adds rules can change the names in
  // Bun's minified scripts too, and the page then reloads.
  const style = join(COPY, "src", "page", "style.css");
  await restart(() =>
    writeFileSync(
      style,
      readFileSync(style, "utf8").replace(
        "--bg: light-dark(#f7f8fa, #1f2329);",
        "--bg: #123456;",
      ),
    ),
  );
  await until(
    `getComputedStyle(document.body).backgroundColor === "rgb(18, 52, 86)"`,
  );
  expect(await js<boolean>("window.alive === true")).toBe(true);
  expect(await codeVersion()).toBeNull();
  expect(
    await js<number>(
      `document.querySelectorAll('link[rel="stylesheet"]').length`,
    ),
  ).toBe(1);
});

test("the overview takes new code only after a pause in the typing, and keeps the panel, the draft, and the cursor", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  // The first rows can be a workspace's: n moves down to an agent's.
  await waitFor(async () => {
    await press("n");
    return (await selected())[0]?.startsWith("agent ") ?? false;
  }, "an agent's row");
  await press("C-RET");
  expect(await isOpen("panel")).toBe(true);
  const title = await js<string>(
    `document.getElementById("panel-title").textContent`,
  );
  // The keys go on while the server restarts and the page hears of the
  // new code, and the page keeps its code meanwhile.
  let typed = "hello";
  await type(typed);
  const version = changeScript("main.ts");
  let heard = false;
  const restarted = restart()
    .then(() => untilPageOpen("frame", true))
    .then(() => {
      heard = true;
    });
  for (let after = 0; after < 4; after += heard ? 1 : 0) {
    const char = " word"[typed.length % 5] as string;
    await type(char);
    typed += char;
    await Bun.sleep(250);
    expect(await codeVersion()).toBeNull();
  }
  await restarted;
  await press("<left> <left>");
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await until(`document.getElementById("panel")?.open`);
  expect(
    await js<string>(`document.getElementById("panel-title").textContent`),
  ).toBe(title);
  await until(`document.activeElement?.matches("#panel textarea")`);
  expect(await js<string>("document.activeElement.value")).toBe(typed);
  expect(await js<number>("document.activeElement.selectionStart")).toBe(
    typed.length - 2,
  );
});

test("two pages of one agent keep the text that is typed in one, also while the other takes new code", async () => {
  await loadConversation(plainPage, 0);
  // A second tab shows the same agent, so its page shares the draft. The
  // check reads that page through the window that opened it, and a popup
  // needs a user gesture.
  await cdp("Runtime.evaluate", {
    expression: `window.other = window.open(${JSON.stringify(plainPage)})`,
    userGesture: true,
  });
  const other = `window.other?.document.querySelector("#dock textarea")`;
  await until(`${other} != null`);
  const box = `document.querySelector("#dock textarea")`;
  await js(`${box}.focus()`);
  let typed = "hello";
  await type(typed);
  // Only the other tab's page takes new code: the typing holds this one back.
  const version = changeScript("conversation.ts");
  const restarted = restart();
  for (let i = 0; i < 16; i++) {
    const char = " word"[typed.length % 5] as string;
    await type(char);
    typed += char;
    await Bun.sleep(200);
    expect(await js<string>(`${box}.value`)).toBe(typed);
  }
  await restarted;
  await until(`window.other.codeVersion === ${version}`);
  await until(`${other}?.value === ${JSON.stringify(typed)}`);
  expect(await js<string>(`${box}.value`)).toBe(typed);
  await js("window.other.close()");
});

test("the overview keeps an open palette with its typed words and its active entry across new code", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  await press("M-x");
  await type("panel");
  await press("<down>");
  const active = () =>
    js<string | undefined>(
      `document.querySelector('#palette-list [aria-selected="true"]')?.textContent`,
    );
  const before = await active();
  expect(before).toBeTruthy();
  const version = changeScript("main.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await until(`document.getElementById("palette")?.open`);
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("panel");
  expect(await active()).toBe(before);
  await until(`document.activeElement?.id === "palette-input"`);
  await press("ESC");
});

test("a page waits for a send to end before it takes new code", async () => {
  await loadConversation(plainPage, 0);
  const { promise, resolve } = Promise.withResolvers<void>();
  held = promise;
  seen.length = 0;
  await type("say slowly");
  await press("RET");
  const version = changeScript("conversation.ts");
  await restart();
  // The page hears of the new code while the proxy holds its prompt.
  await untilPageOpen("frame", true);
  resolve();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  // The page loaded again only after the prompt's answer.
  const answered = seen.indexOf("prompt answered");
  const reloaded = seen.indexOf("page /agents/local/plain");
  expect(answered).toBeGreaterThanOrEqual(0);
  expect(reloaded).toBeGreaterThan(answered);
  const got = (await session.log("plain")).match(/got: say slowly/g);
  expect(got).toHaveLength(1);
});

test("a reload does not run the command of an earlier key, as for a list that TAB opened after a send", async () => {
  await loadConversation(plainPage, 0);
  await type("say before");
  await press("RET");
  await waitFor(
    async () => (await session.log("plain")).includes("got: say before"),
    "the prompt",
  );
  // The box reads the snippets when it gets the focus.
  await js(`document.querySelector("#dock textarea").blur()`);
  await js(`document.querySelector("#dock textarea").focus()`);
  await Bun.sleep(300);
  await type("fx");
  await press("TAB");
  await until(`document.getElementById("palette")?.open`);
  const version = changeScript("conversation.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await Bun.sleep(1_000);
  const log = await session.log("plain");
  expect(log.match(/got: say before/g)).toHaveLength(1);
  expect(log).not.toContain("got: fx");
  expect(
    await js<string>(`document.querySelector("#dock textarea").value`),
  ).toBe("fx");
});

test("the conversation page keeps its older pages, its open run, the block at the top, and the block editor across new code", async () => {
  await loadConversation(chatPage, 10);
  await press("ESC");
  // The run of the two calls opens.
  const run = await js<string>(`(() => {
    const fold = document.querySelector("#entries details:not([open])");
    fold.querySelector("summary").click();
    return fold.closest("[data-key]").dataset.key;
  })()`);
  // The last block is a reply, which the editor takes.
  await press("M-> e");
  await until(`document.activeElement?.matches(".block-editor textarea")`);
  await press("End");
  await type(" More");
  const edited = await js<string>("document.activeElement.value");
  expect(edited).toEndWith(". More");
  const loaded = await loadOlder();
  await js(`${SCROLLER}.scrollTop = 600`);
  await Bun.sleep(300);
  const top = await firstShown();
  const version = changeScript("conversation.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await waitFor(async () => (await blockCount()) === loaded, "the older pages");
  await until(`document.activeElement?.matches(".block-editor textarea")`);
  expect(await js<string>("document.activeElement.value")).toBe(edited);
  expect(
    await js<boolean>(`(() => {
      const block = document.querySelector('#entries > [data-key="${run}"]');
      return (block.matches("details") ? block : block.querySelector("details")).open;
    })()`),
  ).toBe(true);
  expect(await firstShown()).toBe(top);
});

test("two windows on one conversation come back across new code: one follows the bottom, one stays above it, and each keeps its selection", async () => {
  await loadConversation(chatPage, 10);
  const other = await splitWindow();
  await waitFor(
    () =>
      js<boolean>(
        `${rootIn(other)}?.querySelectorAll(${JSON.stringify(BLOCKS)}).length >= 10`,
      ),
    "the blocks in the other window",
  );
  // Window 1 follows the bottom on the last block. Window 2 selects a block
  // above it and scrolls up within the newest page.
  await activate(other);
  await press("p p p");
  await js(`${rootIn(other)}.scrollTop -= 300`);
  await Bun.sleep(300);
  const selections = [await selectedIn("1"), await selectedIn(other)];
  expect(selections[0]).not.toEqual(selections[1]);
  expect(await atBottomIn("1")).toBe(true);
  expect(await atBottomIn(other)).toBe(false);
  const top = await firstShownIn(other);
  const version = changeScript("conversation.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await waitFor(
    async () =>
      JSON.stringify([await selectedIn("1"), await selectedIn(other)]) ===
      JSON.stringify(selections),
    "the selections",
  );
  await Bun.sleep(300);
  expect(await atBottomIn("1")).toBe(true);
  expect(await firstShownIn(other)).toBe(top);
  // Window 1 follows the bottom: a new reply scrolls into view there.
  appendFileSync(TRANSCRIPT, reply("After the new code."));
  await until(
    `[...${rootIn("1")}.querySelectorAll("#entries .reply")].some((r) => r.textContent.includes("After the new code."))`,
  );
  await Bun.sleep(300);
  expect(await atBottomIn("1")).toBe(true);
  expect(
    await js<boolean>(`${rootIn("1")}.querySelector("#new-below").hidden`),
  ).toBe(true);
  expect(await firstShownIn(other)).toBe(top);
});

test("the closed page keeps its older entries, and each of two windows on it its selection and scroll position, across new code", async () => {
  await load(`${origin}/closed`);
  const rowsIn = (id: string) =>
    js<number>(`${rootIn(id)}.querySelectorAll("#rows tr[data-key]").length`);
  await waitFor(async () => (await rowsIn("1")) > 0, "the closed agents");
  const first = await rowsIn("1");
  await js(`document.getElementById("older").click()`);
  await waitFor(async () => (await rowsIn("1")) > first, "the older entries");
  const all = await rowsIn("1");
  // A second window on the buffer, scrolled elsewhere. Window 1 selects the
  // last entry, on the older page, and window 2 the first.
  const other = await splitWindow();
  // A window without a selection selects its first entry at the first key.
  await activate("1");
  await press("n End");
  await activate(other);
  await press("n Home");
  const selections = [await selectedIn("1"), await selectedIn(other)];
  expect(selections[0]).not.toEqual(selections[1]);
  expect(selections[0]?.length).toBe(1);
  const scrolled: number[] = [];
  for (const [id, share] of [
    ["1", 1],
    [other, 0.5],
  ] as const) {
    const root = rootIn(id);
    await js(`${root}.scrollTop = ${root}.scrollHeight * ${share}`);
    scrolled.push(await js<number>(`${root}.scrollTop`));
  }
  expect(scrolled[0]).toBeGreaterThan(scrolled[1] ?? 0);
  expect(scrolled[1]).toBeGreaterThan(0);
  const version = changeScript("closed.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await waitFor(
    async () => (await rowsIn("1")) === all && (await rowsIn(other)) === all,
    "the older entries",
  );
  await until(`${rootIn("1")}.scrollTop === ${scrolled[0]}`);
  await until(`${rootIn(other)}.scrollTop === ${scrolled[1]}`);
  expect([await selectedIn("1"), await selectedIn(other)]).toEqual(selections);
});

test("a split layout comes back across new code, with each window's buffer and its snapshot", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  // Window 2, below, shows the Recently closed page and takes the keys.
  await press("C-x 2");
  const lower = `document.querySelector('.window[data-window="2"]')`;
  await until(`${lower}?.querySelector(".buffer.overview")`);
  await js(
    `${lower}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`,
  );
  await until(`${lower}.classList.contains("active")`);
  // A link in its buffer, which the frame follows in the active window.
  await js(`(() => {
    const link = document.createElement("a");
    link.href = "/closed";
    ${lower}.querySelector(".buffer").append(link);
    link.click();
  })()`);
  const rows = () =>
    js<number>(`${lower}.querySelectorAll("#rows tr[data-key]").length`);
  await waitFor(async () => (await rows()) > 0, "the closed agents");
  const first = await rows();
  await js(`${lower}.querySelector("#older").click()`);
  await waitFor(async () => (await rows()) > first, "the older entries");
  const all = await rows();
  const root = `${lower}.querySelector(".buffer")`;
  await js(`${root}.scrollTop = ${root}.scrollHeight`);
  const scrolled = await js<number>(`${root}.scrollTop`);
  expect(scrolled).toBeGreaterThan(0);

  const version = changeScript("closed.ts");
  await restart();
  await waitFor(async () => (await codeVersion()) === version, "the new code");
  await waitFor(async () => (await rows()) === all, "the older entries");
  await until(`${root}.scrollTop === ${scrolled}`);
  expect(await js<string>("location.pathname")).toBe("/closed");
  expect(
    await js<boolean>(
      `!!document.querySelector('.window[data-window="1"]:not(.active) > .buffer.overview') && ${lower}.classList.contains("active")`,
    ),
  ).toBe(true);
});

// lessismore: tabs that ran live's code at phase 1's apply. Revisit when
// phase 2 applies. Before the frame, the Recently closed page and the
// read-only conversations heard of new code on /api/code, a conversation on
// its live stream, and each page saved its reload part under its own name.
test("the streams of the pages before the frame name the frame's code and list no page, and the frame does not reload", async () => {
  await loadConversation(chatPage, 10);
  await untilPageOpen("frame");
  await js("window.alive = true");
  const pages = await backend<Pages>("/api/pages");
  const codes = await js<string[]>(`Promise.all(
    ["/api/code?page=closed", "/api/agents/local/chat/live"].map(
      (path) => new Promise((done) => {
        const source = new EventSource(path);
        (window.oldStreams ??= []).push(source);
        source.addEventListener("code", (e) => done(JSON.parse(e.data).script));
        setTimeout(() => done("no code event"), 5000);
      }),
    ),
  )`);
  const frame = pages?.served?.frame?.script ?? "no code";
  expect(codes).toEqual([frame, frame]);
  expect((await backend<Pages>("/api/pages"))?.open.length).toBeLessThanOrEqual(
    pages?.open.length ?? 0,
  );
  await js("for (const source of window.oldStreams) source.close()");
  // A page waits for a pause without input before it reloads.
  await Bun.sleep(PAGE_TIMERS.reloadPause + 1_000);
  expect(await js<boolean>("window.alive === true")).toBe(true);
});

// lessismore: tabs that ran phase 2's code at an apply, which saved each
// window's part under "buffers", by the window's ID. Revisit when phase 3
// applies.
test("the frame restores a window's reload part that phase 2's frame saved", async () => {
  const detour = `${origin}/not-a-page`;
  await load(detour);
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`sessionStorage.setItem("ama-reload", JSON.stringify({
    version: 1,
    path: "/closed",
    parts: { buffers: { 1: { count: 150, scrollY: 400 } } },
  }))`);
  await cdp("Page.navigate", { url: `${origin}/closed` });
  await waitFor(
    () =>
      js<boolean>(
        `document.querySelectorAll("#rows tr.agent[data-key]").length === 150`,
      ),
    "the older entries",
  );
  await until(`${SCROLLER}.scrollTop === 400`);
});

test("after new code, a window that is not active restores its panel but takes no focus", async () => {
  await load(`${origin}/`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length >= 2`);
  const inWindow = (id: string) =>
    `document.querySelector('.window[data-window="${id}"]')`;
  // An agent's panel in each of two windows, and window 1 active.
  const openPanelIn = async (id: string) => {
    await waitFor(async () => {
      await press("n");
      return (
        (
          await js<string | undefined>(
            `${inWindow(id)}.querySelector(".selected")?.dataset.key`,
          )
        )?.startsWith("agent ") ?? false
      );
    }, "an agent's row");
    await press("C-RET");
    await until(`${inWindow(id)}.querySelector("#panel").open`);
  };
  await openPanelIn("1");
  // s-p leaves the prompt box, and the panel stays open.
  await press("s-p");
  await press("C-x 3");
  await until(`${inWindow("2")}?.querySelector("#rows tr[data-key]")`);
  await press("s-f");
  await openPanelIn("2");
  await press("s-p");
  await press("s-b");
  const takeNewCode = async () => {
    const version = changeScript("main.ts");
    await restart();
    await waitFor(
      async () => (await codeVersion()) === version,
      "the new code",
    );
    await until(
      `${inWindow("1")}?.querySelector("#panel")?.open && ${inWindow("2")}?.querySelector("#panel")?.open`,
    );
    await Bun.sleep(500);
  };

  // The focus in window 1's list, in no field.
  await js("document.activeElement?.blur()");
  await takeNewCode();
  expect(
    await js<boolean>(`${inWindow("1")}.classList.contains("active")`),
  ).toBe(true);
  expect(
    await js<boolean>(`${inWindow("2")}.contains(document.activeElement)`),
  ).toBe(false);

  // The focus in window 1's prompt box.
  await press("s-n");
  await until(
    `${inWindow("1")}.contains(document.activeElement) && document.activeElement.matches("textarea")`,
  );
  await takeNewCode();
  await until(
    `${inWindow("1")}.contains(document.activeElement) && document.activeElement.matches("textarea")`,
  );
  expect(
    await js<boolean>(`${inWindow("1")}.classList.contains("active")`),
  ).toBe(true);
});
