// Browser checks of the page side of Ama, the desktop app (BRIEF.org,
// "The bridge and the preload", src/page/app-bridge.ts, keys.ts, keyboard.ts,
// frame.ts, reload.ts) in headless Chrome with a stand-in window.amaApp
// injected before page scripts run: app-only keys with and without the bridge,
// switch-to-tab, saved and marks reports, snapshot capture, and restored tabs
// with closed agents.
// Run with `just keys ./test/keys-app.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record } from "../src/server/fixtures/record.ts";
import type { Target } from "../src/server/machine.ts";
import { agentOf } from "../src/server/records.ts";
import { RESTORED_KEY, type TabMarks } from "../src/shared/app.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  isOpen,
  js,
  load,
  press,
  prevented,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys-app");

setDefaultTimeout(CHECK_MS);

const PI_SESSION = join(
  import.meta.dir,
  "..",
  "src",
  "conversation",
  "fixtures",
  "pi",
  "session.jsonl",
);

const BRIDGE_SCRIPT = `
if (location.pathname !== "/not-a-page") {
  window.__appCalls = [];
  window.__appListeners = {};
  window.__appFailNextMarks = false;
  window.__appTabs = [
    { id: "t1", title: "Overview", selected: true },
    { id: "t2", title: "Work tab", selected: false },
  ];
  window.amaApp = {
    call: async (command, args) => {
      window.__appCalls.push({ command, args });
      if (command === "marks" && window.__appFailNextMarks) {
        window.__appFailNextMarks = false;
        throw new Error("bridge temporarily busy");
      }
      if (command === "tabs") return window.__appTabs;
      return undefined;
    },
    on: (event, listener) => {
      (window.__appListeners[event] ||= []).push(listener);
      return () => {
        const list = window.__appListeners[event];
        if (!list) return;
        const i = list.indexOf(listener);
        if (i >= 0) list.splice(i, 1);
      };
    },
  };
}
`;

async function withNewDocScript<T>(
  source: string,
  fn: () => Promise<T>,
): Promise<T> {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source },
  );
  try {
    return await fn();
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
}

async function closedFixture(id: string): Promise<ClosedEntry> {
  const closedAt = Date.now() - 3_600_000;
  const closed = record({
    id,
    session: session.name,
    name: id,
    cwd: "/tmp",
    workspace: { id: "gone", name: "gone", folder: "/tmp" },
    activity: "closed",
    harness: "pi",
    conversation: {
      source: "ama:pi",
      agent: "pi",
      kind: "path",
      value: PI_SESSION,
      configDir: "",
    },
    closed: {
      at: closedAt,
      by: "request",
      reason: "closed on request",
      turn: false,
      call: null,
    },
  });
  await session.closedRecord(closed);
  return {
    closedAt,
    target: "local",
    machine: "local",
    record: agentOf(closed),
    workspaceLabel: "gone",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  };
}

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
const agents = { open: "", blocked: "", closing: "" };

const agentAddress = (id: string) => `/agents/local/${encodeURIComponent(id)}`;

beforeAll(async () => {
  await session.start();
  mkdirSync(join(session.dir, "state"));
  const entries = [await closedFixture("closed-1")];
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(entries),
  );
  const workspace = await session.workspace("app", "app", "/tmp");
  agents.open = await session.agent("open-a", workspace);
  agents.blocked = await session.agent("blocked-b", workspace);
  agents.closing = await session.agent("closing-c", workspace);
  await session.reportAgent(agents.blocked, "fake", "blocked");
  const offlineTarget: Target = {
    id: "away",
    label: "away",
    session: "none",
    ssh: ["false"],
  };
  dashboard = await startTestDashboard(session, 0, [offlineTarget]);
  base = dashboard.url.href;
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents?show=all", base))
    ).json()) as AgentsJson;
    const all = view.groups.flatMap((g) => g.agents);
    const away = view.machines.find((m) => m.label === "away");
    return (
      all.some((a) => a.agentId === agents.blocked && a.status === "blocked") &&
      all.some((a) => a.agentId === agents.open) &&
      all.some((a) => a.agentId === agents.closing) &&
      away?.status === "offline"
    );
  }, "test agents and offline target ready");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

const bridgeCalls = () =>
  js<{ command: string; args: unknown }[]>(
    `window.__appCalls.filter((c) => c.command !== "saved" && c.command !== "marks")`,
  );

const clearCalls = () => js(`window.__appCalls.length = 0`);

test("with the bridge, tab and history keys reach the app and switch-to-tab lists tabs", async () => {
  await withNewDocScript(BRIDGE_SCRIPT, async () => {
    await load(base);
    await until(
      `document.querySelectorAll("#rows tr[data-key^='agent ']").length >= 3`,
    );
  });

  await clearCalls();
  for (const key of [
    "C-x t 2",
    "C-x t 0",
    "s-w",
    "C-TAB",
    "C-PgDn",
    "C-x t o",
    "C-S-TAB",
    "C-PgUp",
    "C-x t O",
    "C-S-PgDn",
    "C-x t m",
    "C-S-PgUp",
    "C-x t u",
    "C-x t 1",
  ]) {
    await press(key);
  }
  expect(await bridgeCalls()).toEqual([
    { command: "new-tab", args: {} },
    { command: "close-tab", args: {} },
    { command: "close-tab", args: {} },
    { command: "select-tab", args: { step: 1 } },
    { command: "select-tab", args: { step: 1 } },
    { command: "select-tab", args: { step: 1 } },
    { command: "select-tab", args: { step: -1 } },
    { command: "select-tab", args: { step: -1 } },
    { command: "select-tab", args: { step: -1 } },
    { command: "move-tab", args: { step: 1 } },
    { command: "move-tab", args: { step: 1 } },
    { command: "move-tab", args: { step: -1 } },
    { command: "reopen-tab", args: {} },
    { command: "close-other-tabs", args: {} },
  ]);

  // C-x t r renames the tab through sessionStorage and document.title, and sends saved.
  const savedBeforeRename = await js<number>(
    `window.__appCalls.filter((c) => c.command === "saved").length`,
  );
  await press("C-x t r");
  await until(`document.getElementById("palette")?.open`);
  await type("My Tab");
  await press("RET");
  expect(await js<string>("document.title")).toBe("My Tab");
  expect(
    await js<string | null>(
      `sessionStorage.getItem("herdr-dashboard-tab-name")`,
    ),
  ).toBe("My Tab");
  expect(
    await js<number>(
      `window.__appCalls.filter((c) => c.command === "saved").length`,
    ),
  ).toBeGreaterThan(savedBeforeRename);

  // The app's `rename` event runs rename-tab just as C-x t r does. The
  // field starts with the old name selected, so typing replaces it.
  await js(`for (const fn of window.__appListeners.rename ?? []) fn();`);
  await until(`document.getElementById("palette")?.open`);
  expect(
    await js<string>(
      `(() => { const i = document.querySelector("#palette input"); return i.value.slice(i.selectionStart, i.selectionEnd); })()`,
    ),
  ).toBe("My Tab");
  await type("Menu Tab");
  await press("RET");
  expect(await js<string>("document.title")).toBe("Menu Tab");
  expect(
    await js<string | null>(
      `sessionStorage.getItem("herdr-dashboard-tab-name")`,
    ),
  ).toBe("Menu Tab");

  // C-x t RET lists tabs from the bridge's `tabs` command and selects the pick.
  await clearCalls();
  await press("C-x t RET");
  await until(
    `document.getElementById("palette")?.open && document.querySelectorAll("#palette li").length === 2`,
  );
  const labels = await js<string[]>(
    `[...document.querySelectorAll("#palette li")].map((li) => li.textContent.trim())`,
  );
  expect(labels[0]).toContain("Overview");
  expect(labels[0]).toContain("current");
  expect(labels[1]).toContain("Work tab");
  await type("Work");
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  expect(await bridgeCalls()).toEqual([
    { command: "tabs", args: {} },
    { command: "select-tab", args: { id: "t2" } },
  ]);

  // M-2 goes to the strip's second tab, and M-3 says that there is none.
  await clearCalls();
  await press("M-2");
  await until(`window.__appCalls.some((c) => c.command === "select-tab")`);
  expect(await bridgeCalls()).toEqual([
    { command: "tabs", args: {} },
    { command: "select-tab", args: { id: "t2" } },
  ]);
  // Counted tab stepping sends signed step, and C-3 C-x t 2 opens only one tab.
  await clearCalls();
  await press("C-3 C-x t o");
  await until(`window.__appCalls.some((c) => c.command === "select-tab")`);
  expect(await bridgeCalls()).toEqual([
    { command: "select-tab", args: { step: 3 } },
  ]);
  await clearCalls();
  await press("C-2 C-x t m");
  await until(`window.__appCalls.some((c) => c.command === "move-tab")`);
  expect(await bridgeCalls()).toEqual([
    { command: "move-tab", args: { step: 2 } },
  ]);
  await clearCalls();
  await press("C-3 C-x t 2");
  await until(`window.__appCalls.some((c) => c.command === "new-tab")`);
  expect(await bridgeCalls()).toEqual([{ command: "new-tab", args: {} }]);
  await clearCalls();
  await press("M-3");
  await until(`document.getElementById("echo")?.textContent === "No tab 3"`);
  expect(await bridgeCalls()).toEqual([{ command: "tabs", args: {} }]);

  // M-← and M-→ step through the tab's history, also from the conversation's prompt box.
  await js(
    `document.querySelector('a[href="${agentAddress(agents.open)}"]').click()`,
  );
  await until(
    `location.pathname === ${JSON.stringify(agentAddress(agents.open))}`,
  );
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("M-<left>");
  await until(`location.pathname === "/"`);
  await press("M-<right>");
  await until(
    `location.pathname === ${JSON.stringify(agentAddress(agents.open))}`,
  );
});

test("without the bridge, app-only keys stay with the browser and the palette says they need the Ama app", async () => {
  await load(base);
  await until(
    `document.querySelectorAll("#rows tr[data-key^='agent ']").length >= 3`,
  );

  for (const key of [
    "C-TAB",
    "C-PgDn",
    "C-S-TAB",
    "C-PgUp",
    "C-S-PgDn",
    "C-S-PgUp",
    "M-<left>",
    "M-<right>",
  ]) {
    expect(await prevented(key), key).toBe(false);
  }

  // C-x t lists only the three non-app-only tab commands.
  await press("C-x t");
  const keys = await js<string[]>(
    `[...document.querySelectorAll("#echo .prefix-help .key")].map((el) => el.textContent)`,
  );
  expect(keys.sort()).toEqual(["0", "2", "r"]);
  await press("C-g");

  // rename-tab works on C-x t r in a browser too.
  await press("C-x t r");
  await until(`document.getElementById("palette")?.open`);
  await type("Browser Tab");
  await press("RET");
  expect(await js<string>("document.title")).toBe("Browser Tab");

  // Running an app-only command from the palette says it needs the Ama app.
  await press("M-x");
  await until(`document.getElementById("palette")?.open`);
  await type("tab-next");
  await press("RET");
  expect(await text("#echo")).toBe("This command needs the Ama app");

  await press("M-x");
  await until(`document.getElementById("palette")?.open`);
  await type("tab-history-back");
  await press("RET");
  expect(await text("#echo")).toBe("This command needs the Ama app");
});

test("the frame sends saved after saveLayout, marks when counts change, and writes ama-reload on snapshot", async () => {
  // The overview lists only done agents, and none is done: it marks nothing.
  await withNewDocScript(BRIDGE_SCRIPT, async () => {
    await load(`${base}?show=done`);
    await until(
      `window.__appCalls.some((c) => c.command === "marks" && c.args.unread === 0 && c.args.blocked === 0)`,
    );
  });

  const countSaved = () =>
    js<number>(`window.__appCalls.filter((c) => c.command === "saved").length`);
  const marksHistory = () =>
    js<TabMarks[]>(
      `window.__appCalls.filter((c) => c.command === "marks").map((c) => c.args)`,
    );

  const savedBefore = await countSaved();
  expect(savedBefore).toBeGreaterThan(0);

  // Splitting saves the layout and sends `saved`.
  await press("C-x 3");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  expect(await countSaved()).toBeGreaterThan(savedBefore);

  // The active window's overview turns to the filter "all", which lists
  // blocked-b: marks follow the filter to { unread: 0, blocked: 1, working: 0 }.
  await press("1");
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").at(-1)?.args.blocked === 1`,
  );
  expect((await marksHistory()).at(-1)).toEqual({
    unread: 0,
    blocked: 1,
    working: 0,
  });

  // Showing the blocked agent in that window counts it once more, so marks stay.
  const marksBeforeShow = (await marksHistory()).length;
  await js(
    `document.querySelector('a[href="${agentAddress(agents.blocked)}"]').click()`,
  );

  // Splitting again onto the same blocked agent does not double-count or resend marks.
  // Leave the question form first so its 1-9 option picker does not take "3".
  await until(
    `document.querySelector('.window.active .buffer .question-page') !== null`,
  );
  await press("ESC");
  expect((await marksHistory()).length).toBe(marksBeforeShow);
  const marksCountBeforeDup = (await marksHistory()).length;
  await press("C-x 3");
  await until(`document.querySelectorAll(".windows > .window").length === 3`);
  expect((await marksHistory()).length).toBe(marksCountBeforeDup);

  // A failed marks call clears the cache so the next render retries the same counts.
  await js(`window.__appFailNextMarks = true`);
  await press("C-x o");
  await press("C-x o");
  await until(
    `document.querySelector(".window.active")?.dataset.window === "2"`,
  );
  const marksBeforeFail = (await marksHistory()).length;
  await press("C-x 1");
  // That C-x 1 attempted { unread: 0, blocked: 0, working: 0 }, which failed and cleared lastMarks.
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").length === ${marksBeforeFail + 1}`,
  );
  // A subsequent render with the same { unread: 0, blocked: 0, working: 0 } retries and succeeds.
  await press("C-x 3");
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").length === ${marksBeforeFail + 2}`,
  );
  expect((await marksHistory()).at(-1)).toEqual({
    unread: 0,
    blocked: 0,
    working: 0,
  });
  await press("C-x 1");
  await until(`document.querySelectorAll(".windows > .window").length === 1`);

  // The snapshot event writes ama-reload into sessionStorage.
  expect(await js<string | null>(`sessionStorage.getItem("ama-reload")`)).toBe(
    null,
  );
  await js(`for (const fn of window.__appListeners.snapshot ?? []) fn();`);
  const snapshot = await js<{
    version: number;
    path: string;
    parts: { buffers: unknown; windows: unknown; places: unknown };
  } | null>(`JSON.parse(sessionStorage.getItem("ama-reload") ?? "null")`);
  expect(snapshot?.version).toBe(1);
  expect(snapshot?.path).toBe(
    await js<string>("location.pathname + location.search"),
  );
  expect(snapshot?.parts.buffers).toBeTruthy();
  expect(snapshot?.parts.windows).toBeTruthy();
  expect(snapshot?.parts.places).toBeTruthy();

  // The filter "all" lists blocked-b, whose blocked mark the overview adds.
  await press("1");
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").at(-1)?.args.blocked === 1`,
  );
  expect((await marksHistory()).at(-1)).toEqual({
    unread: 0,
    blocked: 1,
    working: 0,
  });

  // Show open-a in the other window while the overview stays active, then make
  // open-a finish a turn so it becomes unread: marks reports unread: 1.
  await js(
    `document.querySelector('tr[data-key="agent local/${agents.open}"]').click()`,
  );
  await press("C-o");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  await session.prompt(agents.open, "say hello");
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").at(-1)?.args.unread === 1`,
  );
  expect((await marksHistory()).at(-1)).toEqual({
    unread: 1,
    blocked: 1,
    working: 0,
  });

  // Focusing the unread conversation window marks it read: unread returns to 0.
  await press("C-x o");
  await until(
    `window.__appCalls.filter((c) => c.command === "marks").at(-1)?.args.unread === 0`,
  );
  expect((await marksHistory()).at(-1)).toEqual({
    unread: 0,
    blocked: 1,
    working: 0,
  });
});

test("windows opened on a closed agent move to /closed/<machine>/<id> in place and keep open and offline windows", async () => {
  const closedUrl = "/agents/local/closed-1";
  const subagentUrl = "/agents/local/closed-1/subagents/sub-1#block=10.0.abc";
  const openUrl = agentAddress(agents.open);
  const offlineUrl = "/agents/away/remote-1";
  const layout = {
    split: "row",
    children: [
      {
        share: 0.25,
        node: { id: "1", address: closedUrl, back: ["/"], forward: [] },
      },
      {
        share: 0.25,
        node: { id: "2", address: openUrl, back: [], forward: [] },
      },
      {
        share: 0.25,
        node: { id: "3", address: offlineUrl, back: [], forward: [] },
      },
      {
        share: 0.25,
        node: { id: "4", address: subagentUrl, back: [], forward: [] },
      },
    ],
  };
  const seed = `
if (location.pathname !== "/not-a-page") {
  sessionStorage.setItem("ama-layout", ${JSON.stringify(JSON.stringify(layout))});
  sessionStorage.setItem("ama-active-window", "1");
  sessionStorage.setItem(${JSON.stringify(RESTORED_KEY)}, "1");
  window.__startHistoryLength = history.length;
}
`;
  await withNewDocScript(seed, async () => {
    await load(new URL(closedUrl, base).href);
    await until(`location.pathname === "/closed/local/closed-1"`);
  });

  // No new browser history entry, and RESTORED_KEY was removed.
  expect(await js<number>("history.length")).toBe(
    await js<number>("window.__startHistoryLength"),
  );
  expect(
    await js<string | null>(
      `sessionStorage.getItem(${JSON.stringify(RESTORED_KEY)})`,
    ),
  ).toBe(null);

  // Window 1 replaced closed-1 in place without pushing it onto back;
  // window 4 replaced the subagent with the parent's closed page without keeping the subagent's hash;
  // windows 2 (open) and 3 (offline machine) kept their addresses.
  const savedLayout = await js<{
    children: {
      node: { id: string; address: string; back: string[]; forward: string[] };
    }[];
  }>(`JSON.parse(sessionStorage.getItem("ama-layout"))`);
  expect(savedLayout.children.map((c) => c.node)).toEqual([
    { id: "1", address: "/closed/local/closed-1", back: ["/"], forward: [] },
    { id: "2", address: openUrl, back: [], forward: [] },
    { id: "3", address: offlineUrl, back: [], forward: [] },
    { id: "4", address: "/closed/local/closed-1", back: [], forward: [] },
  ]);
});

test("an agent that closes while shown keeps today's rule instead of redirecting to /closed/<machine>/<id>", async () => {
  await load(new URL(agentAddress(agents.closing), base).href);
  await until(
    `document.querySelector(".window.active")?.textContent.includes("closing-c")`,
  );
  await session.ama(["agent", "close", agents.closing]);
  await until(`location.pathname === "/"`);
});
