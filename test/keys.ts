// Keyboard check of the overview in headless Chrome. Run it with `just keys`.
//
// It starts a session of fake agents with two workspaces of two agents each
// (test/fake-session.ts), runs the dashboard against it, and opens the
// overview in headless Chrome (test/browser.ts). Each test loads the page
// with the default settings, presses keys, and reads the DOM. It closes only
// its own agents, and stops only its own units.
//
// The test sets the agents' status with session.reportAgent.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { evalCommand, serveEval, serverSocket } from "../src/live/eval.ts";
import type { OpenPage } from "../src/server/page-streams.ts";
import type { AgentView } from "../src/server/state.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  FITS,
  focused,
  isOpen,
  js,
  keysOf,
  load,
  press,
  prevented,
  refreshes,
  rootIn,
  SCROLLER,
  selected,
  splitWindow,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

// The session's temp dir holds the dashboard's state and Chrome's profile.
const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

// ---------------------------------------------------------------------------
// The overview

/** The data-key of each row in order: "group <key>" or "agent local/<pane>". */
const rows = () =>
  js<string[]>(
    `[...document.querySelectorAll("#rows tr[data-key]")].map((tr) => tr.dataset.key)`,
  );
const agentKey = (pane: string) => `agent local/${pane}`;
/** The pane IDs of the agent rows in order. */
const agentPanes = async () =>
  (await rows())
    .filter((key) => key.startsWith("agent "))
    .map((key) => key.slice(agentKey("").length));
// The agent panel's prompt box and result line (see src/page/agent-panel.ts).
const PROMPT = "#panel textarea";
const RESULT = "#panel .result";
/** Whether the Send button shows its check: the last prompt went out. */
const sentMark = () =>
  js<boolean>(
    `document.querySelector("#panel .send").classList.contains("sent")`,
  );
const rowOf = (pane: string) => `#rows tr[data-key="${agentKey(pane)}"]`;
/** The prompts that an agent got, as its runner's log has them (test/fake-session.ts). */
const screen = (pane: string) => session.log(pane);

/** Whether a menu (src/page/menu.ts) shows. */
const MENU_OPEN = `document.querySelector(".menu")?.matches(":popover-open") ?? false`;
/** Clicks the control of the mode line, the chip line, or a row with this data-ctl. */
const clickCtl = (ctl: string) =>
  js(`document.querySelector('[data-ctl="${ctl}"]').click()`);
/** Clicks the control with this data-ctl, and waits for its menu. */
async function openMenuOf(ctl: string) {
  await clickCtl(ctl);
  await until(MENU_OPEN);
}
/** The open menu's entries, each as its label, with "✓ " or "− " before a toggle that is on or excluded. */
const menuItems = () =>
  js<string[]>(
    `[...document.querySelectorAll(".menu .menu-item")].map((b) => (b.querySelector(".check").textContent ? b.querySelector(".check").textContent + " " : "") + b.querySelector(".label").firstChild.textContent)`,
  );
/** Clicks the open menu's entry whose label starts with `label`. */
const pick = (label: string) =>
  js(
    `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.querySelector(".label").textContent.startsWith(${JSON.stringify(label)})).click()`,
  );

/** The test session's target in GET /api/state: its workspaces and agents. */
const targetState = async () =>
  (
    (await (await fetch(new URL("api/state", base))).json()) as {
      targets: {
        workspaces: { id: string; label: string; labels: string[] }[];
        agents: AgentView[];
      }[];
    }
  ).targets[0] ?? { workspaces: [], agents: [] };

/** Selects a row on a fresh page, where no row is selected yet. */
async function select(key: string) {
  const index = (await rows()).indexOf(key);
  if (index < 0) throw new Error(`no row ${key}`);
  for (let i = 0; i <= index; i++) await press("n");
  expect(await selected()).toEqual([key]);
}

// ---------------------------------------------------------------------------
// Setup

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The agents' IDs. The test closes only `closable`. */
const pane = {
  blocked: "blocked",
  idle: "idle",
  other: "other",
  closable: "closable",
};

/**
 * config.yaml's profiles for every check: claude, codex, and pi run the fake
 * harness, so the Start checks run no real agent.
 */
const CONFIG_FILE = join(session.dir, "config.yaml");
const AGENT_COMMANDS = `profiles:
  claude: ${fakeConfigProfile()}
  codex: ${fakeConfigProfile()}
  pi: ${fakeConfigProfile()}
`;

beforeAll(async () => {
  await session.start();
  await Bun.write(CONFIG_FILE, AGENT_COMMANDS);

  // Both labels hold an "n", so a search for "n" hides no row.
  for (const [label, agents] of [
    ["frontend", [pane.blocked, pane.idle]],
    ["backend", [pane.other, pane.closable]],
  ] as const) {
    await session.workspace(label, label, "/tmp");
    for (const id of agents) await session.agent(id, label, { folder: "/tmp" });
  }

  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  const view = async () =>
    (await (await fetch(new URL("api/agents", base))).json()) as AgentsJson;
  await waitFor(async () => (await view()).total === 4, "the agents");
  await session.reportAgent(pane.blocked, "omp", "blocked");
  await waitFor(
    async () => (await view()).counts.blocked === 1,
    "the blocked stand-in",
  );

  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

// Each test starts on a fresh page: default settings, no selection, all rows.
beforeEach(async () => {
  await load(base);
  // The close test runs last, so all four stand-ins are there.
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
  );
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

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

test("C-l scrolls the selected row to the center, the top, and the bottom, and after a move to the center again", async () => {
  // A short window, and room below the table, so the row can reach each place.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 900,
    height: 250,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await js(`document.querySelector("main").style.paddingBottom = "1000px"`);
    // A row far enough down that it can reach the bottom edge: the narrow
    // window's rows take one line each.
    await select((await rows()).at(-2) ?? "");
    /** Where the selected row is in the window, or else its top edge. */
    const place = () =>
      js<string>(`(() => {
        const { top, bottom } = document.querySelector("#rows tr.selected").getBoundingClientRect();
        const view = ${SCROLLER}.getBoundingClientRect();
        const near = (a, b) => Math.abs(a - b) < 1;
        if (near((top + bottom) / 2, (view.top + view.bottom) / 2)) return "center";
        if (near(top, view.top)) return "top";
        if (near(bottom, view.bottom)) return "bottom";
        return \`top at \${top}\`;
      })()`);
    for (const want of ["center", "top", "bottom", "center", "top"]) {
      await press("C-l");
      expect(await place()).toBe(want);
    }
    await press("n");
    await press("C-l");
    expect(await place()).toBe("center");
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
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

test("M-j lists the headers and agents from the selected row, words filter them, and RET selects one and unfolds its group", async () => {
  const all = await rows();
  const panes = await agentPanes();
  const last = panes.at(-1) ?? "";
  // On a group's header, S-TAB folds all groups.
  await select(all[0] ?? "");
  await press("S-TAB");
  await press("M-j");
  expect(await isOpen("palette")).toBe(true);
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    );
  // Both groups' headers and all four agents, also those of folded groups.
  expect(await entries()).toHaveLength(all.length);
  const active = () =>
    js<number>(
      `[...document.querySelectorAll("#palette-list li")].findIndex((li) => li.ariaSelected === "true")`,
    );
  // The selected header.
  expect(await active()).toBe(0);
  // The words match the agent, and its workspace's heading shows above it.
  // The agent starts active, since the words do not match the heading.
  const kinds = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.className)`,
    );
  await type(last);
  expect(await kinds()).toEqual(["heading", ""]);
  expect((await entries())[1]).toContain(last);
  expect(await active()).toBe(1);
  // The heading's name counts for its agents, which show without it.
  const workspace = await js<string>(
    `document.querySelector("#palette-list li.heading .label").firstChild.firstChild.textContent`,
  );
  await press("C-g");
  await press("M-j");
  await type(`${workspace} ${last}`);
  expect(await kinds()).toEqual(["heading", ""]);
  expect((await entries())[1]).not.toContain(workspace);
  expect(await active()).toBe(1);
  // Words that the heading matches keep it active.
  await press("C-g");
  await press("M-j");
  await type(workspace);
  expect(await active()).toBe(0);
  await press("C-g");
  await press("M-j");
  await press("M->");
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  expect(await selected()).toEqual([agentKey(last)]);
  expect(await agentPanes()).toEqual(panes.slice(2));
});

test("the group chip's Collapse all folds all groups, then says Expand all and unfolds them", async () => {
  await openMenuOf("group");
  expect(await menuItems()).toEqual([
    "✓ Workspace",
    "Swarm",
    "Status",
    "Machine",
    "None",
    "Collapse all",
  ]);
  await pick("Collapse all");
  expect(await agentPanes()).toHaveLength(0);
  await openMenuOf("group");
  await pick("Expand all");
  expect(await agentPanes()).toHaveLength(4);
  // A grouping goes into the URL and the chip.
  await openMenuOf("group");
  await pick("Status");
  await until(`location.search.includes("group=status")`);
  expect(await text('[data-ctl="group"]')).toBe("group:status ▾");
});

test("C-RET opens the panel, M-n moves it to the next agent, and ESC closes it", async () => {
  const [first, second] = await agentPanes();
  if (!first || !second) throw new Error("too few agents");
  await select(agentKey(first));
  await press("C-RET");
  expect(await isOpen("panel")).toBe(true);
  expect(await text("#panel-title")).toContain(` · ${first} (`);
  await press("M-n");
  expect(await text("#panel-title")).toContain(` · ${second} (`);
  await press("ESC");
  expect(await isOpen("panel")).toBe(false);
});

test("insert-date inserts the date in any text field, such as the search field, and with C-u also the time", async () => {
  // It has no default keys: Robert's config.yaml gives it these.
  const file = CONFIG_FILE;
  await Bun.write(
    file,
    `${AGENT_COMMANDS}keys:\n  general:\n    insert-date: [s-L d a t e]\n`,
  );
  const search = () => js<string>(`document.getElementById("q").value`);
  const date = String.raw`\d{4}-\d\d-\d\d`;
  try {
    // Until the server has the new keys, the sequence types "ate".
    await press("/");
    await waitFor(async () => {
      await js(`document.getElementById("q").value = ""`);
      await press("s-L d a t e");
      return new RegExp(`^${date}$`).test(await search());
    }, "s-L d a t e to insert the date");
    await press("C-u s-L d a t e");
    expect(await search()).toMatch(
      new RegExp(`^${date}${date} \\d\\d:\\d\\d:\\d\\d$`),
    );
    await press("ESC");
    await press("ESC");
  } finally {
    await Bun.write(file, AGENT_COMMANDS);
  }
});

test("/ goes to the search field and selects its text, n types there, RET leaves it, ESC empties it, and ESC leaves it", async () => {
  const search = () => js<string>(`document.getElementById("q").value`);
  await press("n");
  const before = await selected();
  await press("/");
  expect(await focused()).toBe("q");
  await press("n");
  expect(await search()).toBe("n");
  expect(await selected()).toEqual(before);
  await press("RET");
  expect(await focused()).not.toBe("q");
  expect(await search()).toBe("n");
  await press("/");
  expect(
    await js<number[]>(
      `[document.getElementById("q").selectionStart, document.getElementById("q").selectionEnd]`,
    ),
  ).toEqual([0, 1]);
  await press("ESC");
  expect(await focused()).toBe("q");
  expect(await search()).toBe("");
  expect(await js<string>("location.search")).not.toContain("search=");
  await press("ESC");
  expect(await focused()).not.toBe("q");
});

test("M-x opens the palette, words filter it, RET runs an entry, PgDn and PgUp page, M-< and M-> go to the ends, and C-g closes it", async () => {
  await press("M-x");
  expect(await isOpen("palette")).toBe(true);
  expect(await focused()).toBe("palette-input");
  await type("group status");
  const entries = await js<string[]>(
    `[...document.querySelectorAll('#palette-list li[role="option"]')].filter((li) => li.checkVisibility()).map((li) => li.textContent.toLowerCase())`,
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
  ).toContain("view-group-by-status");
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  await until(`location.search.includes("group=status")`);

  await press("M-x");
  expect(await isOpen("palette")).toBe(true);
  const active = () =>
    js<number>(
      `[...document.querySelectorAll('#palette-list li[role="option"]')].findIndex((li) => li.ariaSelected === "true")`,
    );
  const count = await js<number>(
    `document.querySelectorAll('#palette-list li[role="option"]').length`,
  );
  // One page: past the next entry, but short of the last one.
  await press("PgDn");
  expect(await active()).toBeGreaterThan(1);
  expect(await active()).toBeLessThan(count - 1);
  await press("PgUp");
  expect(await active()).toBe(0);
  await press("M->");
  expect(await active()).toBe(count - 1);
  await press("M-<");
  expect(await active()).toBe(0);
  // On macOS, Option-Shift-period comes as "˘" (docs/keys.org). The
  // palette's field still takes it as M->, as a page does outside fields.
  const optionShiftPeriod = {
    key: "˘",
    code: "Period",
    windowsVirtualKeyCode: 190,
    modifiers: 9, // Alt and Shift
  };
  await cdp("Input.dispatchKeyEvent", {
    ...optionShiftPeriod,
    type: "rawKeyDown",
  });
  await cdp("Input.dispatchKeyEvent", { ...optionShiftPeriod, type: "keyUp" });
  expect(await active()).toBe(count - 1);
  // The Emacs keys edit the field, as in the prompt box, where the palette
  // binds no key: C-a, M-f, and C-k. C-n stays the next entry.
  await type("group status");
  await press("C-a");
  await press("M-f");
  await press("C-k");
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("group");
  await press("C-n");
  expect(await active()).toBe(1);
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
});

test("the palette marks what the typed words match in each entry, groups commands by domain section, and RET still runs the active one", async () => {
  await press("M-x");
  await type("group by status");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll('#palette-list li[aria-selected="true"] .doc mark')].map((m) => m.textContent)`,
    ),
  ).toEqual(["Group", "by", "status"]);
  // Every matching option shows the words it matches, inside a domain section.
  expect(
    await js<boolean>(
      `[...document.querySelectorAll('#palette-list li[role="option"]')].every((li) => li.querySelector("mark"))`,
    ),
  ).toBe(true);
  expect(
    await js<number>(
      `document.querySelectorAll("#palette-list .section").length`,
    ),
  ).toBeGreaterThan(0);
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  await until(`location.search.includes("group=status")`);
});

test("s-R opens the last list of M-x or M-j again with its typed words and entry, and C-u s-R picks one of them", async () => {
  const labels = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list .label")].map((l) => l.firstChild.textContent)`,
    );
  const activeLabel = () =>
    js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"] .label')?.firstChild.textContent ?? null`,
    );
  const field = () =>
    js<string[]>(
      `[document.getElementById("palette-input").value, document.getElementById("palette-input").placeholder]`,
    );
  await press("s-R");
  expect(await isOpen("palette")).toBe(false);
  expect(await text("#echo")).toBe("No list to resume");

  await press("M-x");
  await type("group");
  const at = (await labels()).indexOf("view-group-by-status");
  expect(at).toBeGreaterThan(0);
  for (let i = 0; i < at; i++) await press("C-n");
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  await press("s-R");
  expect(await isOpen("palette")).toBe(true);
  expect(await field()).toEqual(["group", "M-x"]);
  expect(await activeLabel()).toBe("view-group-by-status");
  await press("C-g");

  await press("M-j");
  await press("M->");
  const last = await activeLabel();
  await press("RET");
  await press("s-R");
  expect(await field()).toEqual(["", "Jump to a workspace or an agent"]);
  expect(await activeLabel()).toBe(last);
  await press("C-g");

  // The latest list first.
  await press("C-u s-R");
  expect(await labels()).toEqual(["Jump to a workspace or an agent", "M-x"]);
  await press("C-n");
  await press("RET");
  expect(await field()).toEqual(["group", "M-x"]);
  expect(await activeLabel()).toBe("view-group-by-status");
  await press("C-g");
});

test("s-R in an open list brings back how it was left, also after the buffer menu of s-t opened since, which s-R resumes too", async () => {
  const field = () =>
    js<string[]>(
      `[document.getElementById("palette-input").value, document.getElementById("palette-input").placeholder]`,
    );
  const activeLabel = () =>
    js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"] .label')?.firstChild.textContent ?? null`,
    );
  // A list that opens for the first time has no earlier state.
  await press("M-x");
  await type("unsilence");
  await press("s-R");
  expect(await field()).toEqual(["unsilence", "M-x"]);
  await press("C-g");

  await press("M-x");
  await type("group");
  await press("C-n");
  const picked = await activeLabel();
  await press("C-g");
  await press("s-t");
  await type("overview");
  await press("C-g");
  // s-R resumes the buffer menu, the latest list.
  await press("s-R");
  expect(await field()).toEqual(["overview", "Switch to buffer"]);
  expect(await activeLabel()).toBe("Overview");
  await press("C-g");

  await press("M-x");
  expect(await field()).toEqual(["", "M-x"]);
  await press("s-R");
  expect(await field()).toEqual(["group", "M-x"]);
  expect(await activeLabel()).toBe(picked);
  await press("C-g");
});

test("a resumable list leaves no abort listener on its buffer's signal", async () => {
  // Counts the abort listeners that stay until their signal aborts: those
  // without a signal of their own to remove them.
  await js(`(() => {
    window.realAdd = AbortSignal.prototype.addEventListener;
    window.staying = 0;
    AbortSignal.prototype.addEventListener = function (type, listener, options) {
      if (type === "abort" && !options?.signal) window.staying++;
      return window.realAdd.call(this, type, listener, options);
    };
  })()`);
  try {
    for (let i = 0; i < 5; i++) {
      await press("M-j");
      expect(await isOpen("palette")).toBe(true);
      await press("C-g");
    }
    expect(await js<number>("window.staying")).toBe(0);
  } finally {
    await js("AbortSignal.prototype.addEventListener = window.realAdd");
  }
});

test("s-R opens the filter lists of t g and t l again", async () => {
  const activeLabel = () =>
    js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"] .label')?.firstChild.textContent ?? null`,
    );
  const placeholder = () =>
    js<string>(`document.getElementById("palette-input").placeholder`);
  // "a" matches Workspace, Swarm, Status, and Machine.
  await press("t g");
  await type("a");
  await press("C-n");
  await press("RET");
  await until(`location.search.includes("group=swarm")`);
  await press("s-R");
  expect(await placeholder()).toBe("Group by");
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("a");
  expect(await activeLabel()).toBe("Swarm");
  await press("C-g");

  // RET turns the label on, and the list stays open.
  await press("t l");
  const label = await activeLabel();
  await press("RET");
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
  await press("s-R");
  expect(await placeholder()).toBe("Filter by label");
  expect(await activeLabel()).toBe(label);
  await press("RET");
  await press("C-g");
});

test("on a touch screen, a button opens the palette, and fields have 16 px text, so iOS does not zoom into them", async () => {
  const shown = () =>
    js<boolean>(
      `getComputedStyle(document.getElementById("palette-button")).display !== "none"`,
    );
  expect(await shown()).toBe(false);
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    expect(await shown()).toBe(true);
    await js(`document.getElementById("palette-button").click()`);
    expect(await isOpen("palette")).toBe(true);
    expect(
      await js<string[]>(
        `["palette-input", "q"].map((id) => getComputedStyle(document.getElementById(id)).fontSize)`,
      ),
    ).toEqual(["16px", "16px"]);
    await press("C-g");
    // The larger text still fits a phone's width.
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    expect(await js<boolean>(FITS)).toBe(true);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

test("on a phone, a thumb bar takes the mode line's counts: Needs attention shows that preset, Filters lists the filter words in a bottom sheet, and Buffers opens the buffer menu", async () => {
  const shown = (selector: string) =>
    js<boolean>(
      `getComputedStyle(document.querySelector('${selector}')).display !== "none"`,
    );
  const attention = () =>
    js<string | null>(
      `document.querySelector('[data-ctl="attention"]').getAttribute("aria-pressed")`,
    );
  await press("1");
  expect(await shown("#thumb-bar")).toBe(false);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  try {
    expect(await shown("#thumb-bar")).toBe(true);
    // The thin top line keeps the machines and the connection.
    expect(await shown('#mode-line [data-ctl="status-done"]')).toBe(false);
    expect(await shown('#mode-line [data-ctl="refresh-all"]')).toBe(false);
    expect(await shown('#mode-line [data-ctl="machines"]')).toBe(true);
    expect(await text('[data-ctl="attention"]')).toBe("Needs attention 1");
    await clickCtl("attention");
    expect(await text('[data-ctl="show"]')).toBe("show:needs attention ▾");
    expect(await attention()).toBe("true");
    await clickCtl("attention");
    expect(await text('[data-ctl="show"]')).toBe("show:all ▾");
    expect(await attention()).toBe("false");
    // A menu is a bottom sheet across the screen, with rows a finger hits.
    await openMenuOf("filters");
    expect((await menuItems()).slice(0, 6)).toEqual([
      "show",
      "group",
      "sort",
      "machine",
      "workspace",
      "label",
    ]);
    const sheet = await js<{ width: number; bottom: number; rows: number[] }>(
      `(() => { const r = document.querySelector(".menu").getBoundingClientRect(); return { width: r.width, bottom: r.bottom, rows: [...document.querySelectorAll(".menu .menu-item")].map((b) => b.offsetHeight) }; })()`,
    );
    expect(sheet.width).toBe(390);
    expect(sheet.bottom).toBe(844);
    expect(Math.min(...sheet.rows)).toBeGreaterThanOrEqual(44);
    // A word with values opens its chip's menu.
    await pick("group");
    await until(
      `document.querySelector('[data-ctl="group"]').getAttribute("aria-expanded") === "true"`,
    );
    await press("ESC");
    await clickCtl("buffers");
    expect(await isOpen("palette")).toBe(true);
    expect(
      await js<string>(`document.getElementById("palette-input").placeholder`),
    ).toBe("Switch to buffer");
    await press("ESC");
    expect(await isOpen("palette")).toBe(false);
    // A row's status and actions, and a workspace heading's ⋯ button, take 44 px targets.
    expect(
      await js<number[]>(
        `[...document.querySelectorAll("#rows tr.agent")].slice(0, 1).flatMap((tr) => [tr.querySelector("button.badge"), tr.querySelector("button.more")].map((b) => b.getBoundingClientRect().height))`,
      ),
    ).toEqual([44, 44]);
    expect(
      await js<[number, number]>(
        `(() => { const r = document.querySelector('#rows tr.group button[data-act="workspace-more"]').getBoundingClientRect(); return [r.width, r.height]; })()`,
      ),
    ).toEqual([44, 44]);
    expect(await js<boolean>(FITS)).toBe(true);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("? opens the help, filters with its search bar, and ESC or C-g closes it", async () => {
  await press("?");
  expect(await isOpen("help")).toBe(true);
  expect(await js<string>("document.activeElement?.id ?? ''")).toBe(
    "help-filter",
  );
  const allCount = await js<number>(
    `document.querySelectorAll("#help-sections dd").length`,
  );
  expect(allCount).toBeGreaterThan(10);

  // Typing filters across section titles, keys, labels, and command names, and marks matches.
  await type("window split");
  const filtered = await js<string[]>(
    `[...document.querySelectorAll("#help-sections dd")].map((dd) => dd.textContent ?? "")`,
  );
  expect(filtered).toContain("Split window right");
  expect(filtered.length).toBeLessThan(allCount);
  expect(
    await js<number>(`document.querySelectorAll("#help-sections mark").length`),
  ).toBeGreaterThan(0);

  // ? types into a non-empty filter instead of closing the help.
  await type(" ?");
  expect(await isOpen("help")).toBe(true);
  expect(await js<string>(`document.getElementById("help-filter").value`)).toBe(
    "window split ?",
  );
  expect(
    await js<boolean>(`!document.getElementById("help-empty").hidden`),
  ).toBe(true);

  // Emacs editing keys work in the filter field (C-a C-k clears it).
  await press("C-a");
  await press("C-k");
  expect(await js<string>(`document.getElementById("help-filter").value`)).toBe(
    "",
  );
  expect(
    await js<number>(`document.querySelectorAll("#help-sections dd").length`),
  ).toBe(allCount);

  // ? closes the help when the filter is empty.
  await press("?");
  expect(await isOpen("help")).toBe(false);

  // Reopening clears any previous filter, and ESC closes even with text typed.
  await press("?");
  await type("C-x n s");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#help-sections dd")].map((dd) => dd.textContent ?? "")`,
    ),
  ).toHaveLength(1);
  await press("ESC");
  expect(await isOpen("help")).toBe(false);
});

test("C-x n s narrows to the selected row's workspace, C-x n w widens, and reset-filters resets every filter", async () => {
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
  // reset-filters has no default keys, so the palette runs it. It also
  // resets what widen keeps, such as the preset.
  await press("C-x n s");
  await press("4");
  expect(await js<string>("location.search")).toContain("show=done");
  await press("M-x");
  await type("view-reset-filters");
  await press("RET");
  await until(
    `location.search.includes("show=all") && !location.search.includes("workspace=")`,
  );
  expect(await agentPanes()).toHaveLength(4);
});

test("a window keeps its own filters, folds, and compact switch at /, a new tab starts from those saved last, without their search, a tab from before takes its old keys once, and filters-per-tab: false turns that off", async () => {
  const goTo = (url: string) => cdp("Page.navigate", { url });
  /** What the tab's one window remembers of its overview, from the saved layout. */
  const remembered = `JSON.parse(sessionStorage.getItem("ama-layout"))?.memory?.["/"]?.state`;
  /** Shows a view and waits until the window remembered it. */
  const show = async (query: string) => {
    await goTo(`${base}?${query}`);
    await until(`${remembered}?.query === ${JSON.stringify(query)}`);
  };
  /** Runs `script` on a page of the same origin without the overview, so no save overwrites it. */
  const away = async (script: string) => {
    const detour = new URL("/not-a-page", base).href;
    await goTo(detour);
    await until(`location.href === ${JSON.stringify(detour)}`);
    await js(script);
  };
  const otherTabSaved = (more = "") =>
    `localStorage.setItem("herdr-dashboard-view", JSON.stringify({ statuses: ["working"], sort: "status", collapsed: ["other"]${more} }))`;
  const ownFolds = `(() => {
    const layout = JSON.parse(sessionStorage.getItem("ama-layout"));
    layout.memory["/"].state = { ...layout.memory["/"].state, collapsed: ["mine"], compact: true };
    sessionStorage.setItem("ama-layout", JSON.stringify(layout));
  })()`;
  /** The folds that the page shows, as the window remembered them. */
  const folds = () => js<string[]>(`${remembered}.collapsed`);
  /** The folds in localStorage, which only a change by hand writes. */
  const savedFolds = () =>
    js<string[]>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view")).collapsed`,
    );
  const compact = () =>
    js<boolean>(`${SCROLLER}.classList.contains("compact")`);

  await show("show=done&search=zzz");
  // "/", as from a conversation page's "All agents".
  await away(`${ownFolds}; ${otherTabSaved()}`);
  await goTo(base);
  await until(`location.search === "?show=done&search=zzz"`);
  expect(await js<string>(`document.getElementById("q").value`)).toBe("zzz");
  expect(await folds()).toEqual(["mine"]);
  expect(await compact()).toBe(true);
  expect(await savedFolds()).toEqual(["other"]);
  // A new tab has no sessionStorage of its own.
  await away(`sessionStorage.clear(); ${otherTabSaved()}`);
  await goTo(base);
  await until(`location.search === "?status=working&sort=status"`);
  expect(await folds()).toEqual(["other"]);
  expect(await compact()).toBe(false);
  // A tab from before each window kept its own: the first overview without
  // a memory takes the tab's old keys, and the tab forgets them.
  const legacy = ["query", "collapsed", "compact"].map(
    (key) => `herdr-dashboard-tab-${key}`,
  );
  await away(
    `sessionStorage.clear(); ${otherTabSaved()}; ${JSON.stringify(legacy)}.forEach((key, i) => sessionStorage.setItem(key, ["show=done&search=old", '["old"]', "true"][i]))`,
  );
  await goTo(base);
  await until(`location.search === "?show=done&search=old"`);
  expect(await folds()).toEqual(["old"]);
  expect(await compact()).toBe(true);
  expect(
    await js<(string | null)[]>(
      `${JSON.stringify(legacy)}.map((key) => sessionStorage.getItem(key))`,
    ),
  ).toEqual([null, null, null]);
  // With filters-per-tab: false, as the page saw it last, "/" takes the
  // saved filters and folds in a window with its own too.
  await show("show=done&search=zzz");
  await away(`${ownFolds}; ${otherTabSaved(", filtersPerTab: false")}`);
  await goTo(base);
  await until(`location.search === "?status=working&sort=status"`);
  expect(await folds()).toEqual(["other"]);
  expect(await compact()).toBe(false);
});

test("a tab saves only the settings it changed, so an older tab keeps another tab's theme", async () => {
  const stored = () =>
    js<{ sort: string; theme: string }>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view"))`,
    );
  const sortBy = async (label: string) => {
    await openMenuOf("sort");
    await pick(label);
  };
  const before = await stored();
  // Another tab changes the theme.
  await js(
    `localStorage.setItem("herdr-dashboard-view", JSON.stringify({ ...JSON.parse(localStorage.getItem("herdr-dashboard-view")), theme: "dark" }))`,
  );
  await sortBy("Status");
  const after = await stored();
  expect(after.sort).toBe("status");
  expect(after.theme).toBe("dark");
  await sortBy("Newest activity first");
  expect((await stored()).sort).toBe("date-desc");
  await js(
    `localStorage.setItem("herdr-dashboard-view", JSON.stringify({ ...JSON.parse(localStorage.getItem("herdr-dashboard-view")), theme: ${JSON.stringify(before.theme)} }))`,
  );
});

test("C-x t 0 and s-w close the tab, also from a text field, and say so when the browser keeps it open", async () => {
  // A stand-in, since storm's Chrome lets the page close the test's tab.
  await js("window.closes = 0; window.close = () => { window.closes++; }");
  await press("C-x t 0");
  expect(await js<number>("window.closes")).toBe(1);
  expect(await text("#echo")).toBe("The browser keeps this tab open");
  await press("s-w");
  expect(await js<number>("window.closes")).toBe(2);
  await press("/");
  await press("C-x t 0");
  expect(await js<number>("window.closes")).toBe(3);
  await press("s-w");
  expect(await js<number>("window.closes")).toBe(4);
});

test("1 to 5 switch the presets, and t d and the mode line's count toggle Done", async () => {
  const shown = () => text('[data-ctl="show"]');
  const presets: [string, string][] = [
    ["2", "not done"],
    ["3", "your turn"],
    ["4", "done"],
    ["5", "needs attention"],
    ["1", "all"],
  ];
  for (const [key, name] of presets) {
    await press(key);
    expect(await shown(), `after ${key}`).toBe(`show:${name} ▾`);
  }
  await until(`location.search.includes("show=all")`);
  const done = () =>
    js<string | null>(
      `document.querySelector('[data-ctl="status-done"]').getAttribute("aria-pressed")`,
    );
  await press("t d");
  expect(await done()).toBe("false");
  expect(await shown()).not.toContain("show:all");
  await press("t d");
  expect(await done()).toBe("true");
  // A click on the count toggles it too, and ctrl-click shows only it.
  await clickCtl("status-done");
  expect(await done()).toBe("false");
  await js(
    `document.querySelector('[data-ctl="status-blocked"]').dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }))`,
  );
  await until(`location.search.includes("status=blocked")`);
  expect(await agentPanes()).toEqual([pane.blocked]);
  // The show chip's menu lists the presets with their keys, then the statuses.
  await openMenuOf("show");
  const items = await menuItems();
  expect(items.slice(0, 5)).toEqual([
    "All",
    "Not done",
    "Your turn",
    "Done",
    "Needs attention",
  ]);
  expect(items).toContain("✓ Blocked");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".menu .menu-item kbd")].slice(0, 5).map((k) => k.textContent)`,
    ),
  ).toEqual(["1", "2", "3", "4", "5"]);
  // A status stays in the open menu; a preset closes it.
  await pick("In progress");
  expect(await js<boolean>(MENU_OPEN)).toBe(true);
  await pick("All");
  await until(`!(${MENU_OPEN})`);
  expect(await shown()).toBe("show:all ▾");
});

test("w i copies the agent's ID, and w I copies its Markdown ama link", async () => {
  await select(agentKey(pane.idle));
  await press("w i");
  await untilClipboard(pane.idle);
  await press("w I");
  await untilClipboard(`[frontend · ${pane.idle}](ama:local:${pane.idle})`);
});

// The stand-ins run in the folder of their workspace.
test("w d and a click on the folder copy the working directory", async () => {
  await select(agentKey(pane.idle));
  await js(`navigator.clipboard.writeText("")`);
  await press("w d");
  await untilClipboard(realpathSync("/tmp"));
  await js(`navigator.clipboard.writeText("")`);
  await js(
    `document.querySelector('${rowOf(pane.idle)} [data-act="copy-folder"]').click()`,
  );
  await untilClipboard(realpathSync("/tmp"));
});

test("w n copies the agent's name, and on a workspace header w d and w n copy the workspace's folder and name", async () => {
  await select(agentKey(pane.idle));
  await js(`navigator.clipboard.writeText("")`);
  await press("w n");
  await untilClipboard(pane.idle);
  // u moves to the group's header.
  await press("u");
  expect((await selected())[0]).toStartWith("group ");
  await press("w d");
  await untilClipboard("/tmp");
  await press("w n");
  await untilClipboard("frontend");
});

test("w i copies the agent's ID of the row that holds the focus", async () => {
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
  await press("w i");
  await untilClipboard(second);
});

test("a focused row button keeps RET and TAB", async () => {
  // A wide window's row shows the agent's ID, as a button that copies it.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 600,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await focusedButtonKeepsKeys();
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

async function focusedButtonKeepsKeys() {
  const button = `document.querySelector('${rowOf(pane.idle)} [data-act="copy-agent-id"]')`;
  await js(`${button}.focus()`);
  await js(`navigator.clipboard.writeText("")`);
  // RET presses the button, which copies the agent's ID.
  expect(await prevented("RET")).toBe(false);
  await untilClipboard(pane.idle);
  expect(await prevented("TAB")).toBe(false);
  expect(await js<boolean>(`document.activeElement !== ${button}`)).toBe(true);
}

test("a click selects its row, and the selection survives a live update", async () => {
  await js(`document.querySelector('${rowOf(pane.other)}').click()`);
  expect(await selected()).toEqual([agentKey(pane.other)]);
  await session.reportAgent(pane.other, "omp", "working");
  await until(`!!document.querySelector('${rowOf(pane.other)} .s-working')`);
  expect(await selected()).toEqual([agentKey(pane.other)]);
  await session.reportAgent(pane.other, "omp", "idle");
});

test("while an agent works, its status menu offers Stop, and C-c C-k stops it in the panel", async () => {
  const hasStop = () =>
    js<boolean>(
      `[...document.querySelectorAll(".menu .menu-item")].some((b) => b.textContent.startsWith("Stop"))`,
    );
  const openMenu = async (id: string) => {
    await js(
      `document.querySelector('${rowOf(id)} [data-act="status"]').click()`,
    );
    await until(`document.querySelector(".menu").matches(":popover-open")`);
  };
  await openMenu(pane.idle);
  expect(await hasStop()).toBe(false);
  await press("C-g");

  // The agent to stop gets a workspace of its own, which closes at the
  // end, since the other checks count four agents.
  const pi = "stop";
  await session.workspace("stop", "stop", "/tmp");
  await session.agent(pi, "stop", { folder: "/tmp" });
  try {
    await until(`!!document.querySelector('${rowOf(pi)}')`);
    await session.reportAgent(pi, "pi", "working");
    await until(`!!document.querySelector('${rowOf(pi)} .s-working')`);
    await openMenu(pi);
    expect(await hasStop()).toBe(true);
    await press("C-g");

    // The click on its badge selected the row.
    expect(await selected()).toEqual([agentKey(pi)]);
    await press("C-c C-k");
    // The panel opens on the agent, with its Stop button, and the runner
    // ends the turn.
    await until(`document.getElementById("panel").open`);
    expect(await text("#panel-title")).toContain(pi);
    await until(
      `document.querySelector("${RESULT}").textContent === "Stopped."`,
    );
    // An idle agent has no Stop button.
    await until(`document.querySelector("#panel .stop").hidden`);

    // A click on Stop leaves the focus in the prompt box, not on the page,
    // where letters are commands.
    await session.reportAgent(pi, "pi", "working");
    await until(`!document.querySelector("#panel .stop").hidden`);
    await js(`document.querySelector("#panel .stop").focus()`);
    await js(`document.querySelector("#panel .stop").click()`);
    expect(
      await js<boolean>(`document.activeElement.matches("${PROMPT}")`),
    ).toBe(true);
    await until(
      `document.querySelector("${RESULT}").textContent === "Stopped."`,
    );
  } finally {
    await session.ama(["agent", "close", pi]);
  }
  await until(`!document.querySelector('${rowOf(pi)}')`);
});

test("a status menu stays under its badge while the page scrolls", async () => {
  const badge = `document.querySelector('${rowOf(pane.closable)} [data-act="status"]')`;
  await js(`document.querySelector("main").style.paddingBottom = "1000px"`);
  try {
    await js(`${badge}.click()`);
    await until(`document.querySelector(".menu").matches(":popover-open")`);
    const gap = () =>
      js<number>(
        `document.querySelector(".menu").getBoundingClientRect().top - ${badge}.getBoundingClientRect().bottom`,
      );
    expect(await gap()).toBe(0);
    await js(`${SCROLLER}.scrollTop += 50`);
    await js(
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    );
    expect(await js<number>(`${SCROLLER}.scrollTop`)).toBeGreaterThan(0);
    expect(await gap()).toBe(0);
    await press("C-g");
  } finally {
    await js(`document.querySelector("main").style.paddingBottom = ""`);
  }
});

test("a status menu moves with C-n, C-p, and the arrows, RET picks, and C-g and a click outside close it", async () => {
  const badge = `${rowOf(pane.closable)} [data-act="status"]`;
  const open = `document.querySelector(".menu").matches(":popover-open")`;
  const active = () =>
    js<string>(
      `document.activeElement.closest(".menu-item")?.querySelector(".label").textContent ?? ""`,
    );
  const click = () => js(`document.querySelector('${badge}').click()`);
  await click();
  await until(open);
  expect(
    await js<string>(`document.querySelector('${badge}').ariaExpanded`),
  ).toBe("true");
  expect(await active()).toBe("Needs you");
  await press("C-n");
  await press("<down>");
  expect(await active()).toBe("Done");
  await press("C-p");
  expect(await active()).toBe("In progress");
  await press("<up>");
  expect(await active()).toBe("Needs you");
  // C-g closes it and gives the focus back to the badge.
  await press("C-g");
  await until(`!${open}`);
  expect(await js<boolean>(`document.activeElement.matches('${badge}')`)).toBe(
    true,
  );
  // A second click on the badge closes it, and so does a click outside.
  await click();
  await until(open);
  await click();
  await until(`!${open}`);
  await click();
  await until(open);
  // The bottom right corner, which no control or menu covers.
  const [x, y] = await js<[number, number]>(
    "[innerWidth - 4, innerHeight - 4]",
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  await until(`!${open}`);
  // RET picks the item with the focus.
  await click();
  await until(open);
  await press("C-n");
  await press("C-n");
  await press("RET");
  await until(`!${open}`);
  await until(`!!document.querySelector('${rowOf(pane.closable)} .s-done')`);
});

test("a send whose answer got lost goes again under its ID only while the box keeps its text", async () => {
  await select(agentKey(pane.other));
  await press("C-RET");
  const got = async () =>
    (await screen(pane.other))
      .split("\n")
      .filter((l) => l.endsWith(" got: go on")).length;
  // The runner takes the prompt, but each answer gets lost on the way back.
  // The page sends it again under its ID for a while, and the runner runs it
  // once.
  await js(`{
    window.realFetch = window.fetch;
    window.fetch = async (url, init) => {
      const answer = await window.realFetch(url, init);
      if (String(url).endsWith("/prompt"))
        throw new TypeError("the connection broke");
      return answer;
    };
  }`);
  await type("go on");
  await press("RET");
  await waitFor(async () => (await got()) === 1, "the first send");
  await waitFor(
    () =>
      js<boolean>(
        `document.querySelector("#panel .result").textContent !== ""`,
      ),
    "the error",
    8_000,
  );
  await js("window.fetch = window.realFetch");
  expect(await got()).toBe(1);
  // Robert clears the box, and later sends the same words as a new prompt.
  await press("C-x h");
  await press("C-d");
  await type("go on");
  await press("RET");
  await waitFor(async () => (await got()) === 2, "the second send", 5_000);
});

test("Back from the conversation page selects the row again, and scrolls to where it was while the row shows there", async () => {
  // A short window, so the page scrolls.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 900,
    height: 250,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    // The last agent, whose row lies below the window's bottom edge.
    const last = (await agentPanes()).at(-1) ?? "";
    await select(agentKey(last));
    // The row at the window's bottom edge, which scrolls the page.
    await js(
      `document.querySelector('${rowOf(last)}').scrollIntoView({ block: "end" })`,
    );
    const bottom = await js<number>(`${SCROLLER}.scrollTop`);
    expect(bottom).toBeGreaterThan(0);
    await press("RET");
    await until(`location.pathname !== "/"`);
    await js("history.back()");
    await until(`!!document.querySelector('${rowOf(last)}.selected')`);
    expect(await selected()).toEqual([agentKey(last)]);
    // With a fractional page height, Chrome reports the bottom as the next
    // whole pixel, but scrollTo that value lands on the pixel before it.
    expect(
      Math.abs((await js<number>(`${SCROLLER}.scrollTop`)) - bottom),
    ).toBeLessThanOrEqual(1);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("C-c on selected text stays with the browser, C-c C-c, C-RET, and RET send a prompt, C-j and S-RET start a new line and continue a list, C-b makes no bold, and the Emacs keys move, edit, and kill", async () => {
  await js(
    `getSelection().selectAllChildren(document.getElementById("footer"))`,
  );
  // A live update renders the page, and the selection in the footer holds.
  await session.reportAgent(pane.other, "omp", "working");
  await until(`!!document.querySelector('${rowOf(pane.other)} .s-working')`);
  expect(await prevented("C-c")).toBe(false);
  await session.reportAgent(pane.other, "omp", "idle");
  await until(`!document.querySelector('${rowOf(pane.other)} .s-working')`);

  await select(agentKey(pane.idle));
  await press("C-RET");
  expect(await js<boolean>(`document.activeElement.matches("${PROMPT}")`)).toBe(
    true,
  );
  await type("first");
  await js(`document.querySelector("${PROMPT}").select()`);
  expect(await prevented("C-c")).toBe(false);
  await press("<right>"); // Ends the selection.
  await press("C-c C-c");
  await waitFor(sentMark, "the check on Send", 3_000);
  await waitFor(
    async () => (await screen(pane.idle)).includes("got: first"),
    "the first prompt",
  );

  await type("second");
  await press("C-RET");
  // The runner can get the prompt before the page empties the box.
  await until(`document.querySelector("${PROMPT}").value === ""`);
  await waitFor(
    async () => (await screen(pane.idle)).includes("got: second"),
    "the second prompt",
  );
  // A sent prompt adds no line to the panel.
  expect(await text(RESULT)).toBe("");

  const value = () => js<string>(`document.querySelector("${PROMPT}").value`);
  const untilValue = (text: string) =>
    until(
      `document.querySelector("${PROMPT}").value === ${JSON.stringify(text)}`,
    );
  await type("third");
  await press("C-j");
  await type("line");
  await press("S-RET");
  expect(await value()).toBe("third\nline\n");
  // C-j continues a list, and OverType's C-b makes no bold.
  await type("- item");
  await press("C-j");
  expect(await value()).toBe("third\nline\n- item\n- ");
  await press("C-b");
  expect(await value()).toBe("third\nline\n- item\n- ");
  // C-k deletes to the end of the line, and at its end the line break.
  await js(`document.querySelector("${PROMPT}").setSelectionRange(6, 6)`);
  expect(await prevented("C-k")).toBe(true);
  expect(await value()).toBe("third\n\n- item\n- ");
  await press("C-k");
  expect(await value()).toBe("third\n- item\n- ");
  // C-z takes the last edit back.
  expect(await prevented("C-z")).toBe(true);
  expect(await value()).toBe("third\n\n- item\n- ");
  await js(`document.querySelector("${PROMPT}").setSelectionRange(6, 6)`);
  await press("C-k");
  // C-e and C-a move to the end and the start of the line, and C-x h
  // selects all.
  const selection = () =>
    js<number[]>(
      `[document.querySelector("${PROMPT}")].flatMap((f) => [f.selectionStart, f.selectionEnd])`,
    );
  await press("C-e");
  expect(await selection()).toEqual([12, 12]);
  await press("C-a");
  expect(await selection()).toEqual([6, 6]);
  await press("C-x h");
  expect(await selection()).toEqual([0, 15]);
  await press("<right>");
  await press("RET");
  // The box empties once the prompt went out.
  await waitFor(async () => (await value()) === "", "the third prompt", 3_000);
  expect(await text(RESULT)).toBe("");

  // M-b and M-f move by words.
  await type("one two");
  await press("C-j");
  await type("three");
  await press("M-b");
  expect(await selection()).toEqual([8, 8]);
  await press("M-b");
  expect(await selection()).toEqual([4, 4]);
  await press("M-f");
  expect(await selection()).toEqual([7, 7]);
  // Kills in a row add up, and C-y inserts them.
  await press("C-a");
  await press("C-k");
  await press("C-k");
  expect(await value()).toBe("three");
  await press("M-f");
  await press("C-y");
  await untilValue("threeone two\n");
  // M-d kills a word, and a kill after other edits starts afresh.
  await js(`document.querySelector("${PROMPT}").setSelectionRange(0, 0)`);
  await press("M-d");
  expect(await value()).toBe(" two\n");
  await press("C-y");
  await untilValue("threeone two\n");
  await press("C-d");
  expect(await value()).toBe("threeonetwo\n");
  // M-Backspace kills the word before the cursor. Kills in a row add up,
  // each in front of the last.
  await press("C-x h");
  await press("C-d");
  await type("one two three");
  await press("M-Backspace");
  expect(await value()).toBe("one two ");
  await press("M-Backspace");
  expect(await value()).toBe("one ");
  await press("C-y");
  await untilValue("one two three");
  // C-y inserts what another program put on the clipboard, as C-v does.
  await js(`navigator.clipboard.writeText("four")`);
  await press("C-y");
  await untilValue("one two threefour");
  // The kills make a ring. M-y right after C-y puts the kill before it in
  // place of the inserted text, and wraps around, and C-y then inserts the
  // kill that M-y left.
  await press("C-x h");
  await press("C-d");
  await js(`navigator.clipboard.writeText("")`);
  await js(`localStorage.removeItem("kill-ring")`);
  for (const kill of ["a", "b", "c"]) {
    await type(kill);
    await press("C-x h");
    await press("C-w");
  }
  await untilClipboard("c");
  await press("C-y");
  await untilValue("c");
  for (const kill of ["b", "a", "c", "b"]) {
    await press("M-y");
    expect(await value()).toBe(kill);
  }
  await type(" ");
  await press("C-y");
  await untilValue("b b");
  // M-y elsewhere lists the kills, newest first, with the current one
  // active, and inserts the picked one, which C-y then inserts again.
  await type(" ");
  await press("M-y");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    ),
  ).toEqual(["c", "b", "a"]);
  expect(
    await js<number>(
      `[...document.querySelectorAll("#palette-list li")].findIndex((li) => li.ariaSelected === "true")`,
    ),
  ).toBe(1);
  await press("C-n");
  await press("RET");
  await untilValue("b b a");
  // As in Emacs, M-y after a pick lists the kills again, and so does M-y
  // after other keys.
  await press("M-y");
  await until(`document.getElementById("palette").open`);
  await press("C-g");
  await press("C-y");
  await untilValue("b b aa");
  await type("x");
  await press("Backspace");
  await press("M-y");
  await until(`document.getElementById("palette").open`);
  await press("C-g");
  expect(await value()).toBe("b b aa");
  await press("C-y");
  await untilValue("b b aaa");
  // Text copied elsewhere goes to the front of the ring.
  await js(`navigator.clipboard.writeText("x")`);
  await press("C-y");
  await untilValue("b b aaax");
  await press("M-y");
  expect(await value()).toBe("b b aaac");
  // s-Backspace deletes to the start of the line, then the line break, and
  // keeps no kill.
  await press("C-x h");
  await press("C-d");
  await type("one");
  await press("C-j");
  await type("two three");
  await press("M-b");
  await press("s-Backspace");
  expect(await value()).toBe("one\nthree");
  await press("s-Backspace");
  expect(await value()).toBe("onethree");
  await press("C-y");
  await untilValue("onecthree");
  // Text that another program copied goes into the ring when the page gets
  // the focus back, so a kill, which replaces the clipboard, keeps it.
  await press("C-x h");
  await press("C-d");
  await type("word");
  await js(`navigator.clipboard.writeText("quota")`);
  await js(`window.dispatchEvent(new FocusEvent("focus"))`);
  await until(
    `JSON.parse(localStorage.getItem("kill-ring")).kills[0].text === "quota"`,
  );
  await press("M-Backspace");
  await untilClipboard("word");
  await press("M-y");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].slice(0, 3).map((li) => li.textContent)`,
    ),
  ).toEqual(["word", "quota", "x"]);
  await press("C-g");
  // So does text that the browser copied from the page.
  await type("copied");
  await js(
    `(t => { t.select(); document.execCommand("copy"); t.setSelectionRange(6, 6); })(document.querySelector("${PROMPT}"))`,
  );
  await until(
    `JSON.parse(localStorage.getItem("kill-ring")).kills[0].text === "copied"`,
  );
  // s-D puts a copy of the line below it, with the cursor at the same
  // column, and a copy of the selected text before that text, with the
  // cursor between the two.
  await press("C-x h");
  await js(`document.execCommand("insertText", false, "ab\\ncd\\nef")`);
  await js(`document.querySelector("${PROMPT}").setSelectionRange(4, 4)`);
  await press("s-D");
  expect(await value()).toBe("ab\ncd\ncd\nef");
  expect(await selection()).toEqual([7, 7]);
  await js(`document.querySelector("${PROMPT}").setSelectionRange(0, 2)`);
  await press("s-D");
  expect(await value()).toBe("abab\ncd\ncd\nef");
  expect(await selection()).toEqual([2, 2]);
  // C-s-n and C-s-p move the line, or the lines of the selection, past the
  // line below or above, and the cursor or the selection with them.
  await press("C-s-n");
  expect(await value()).toBe("cd\nabab\ncd\nef");
  expect(await selection()).toEqual([5, 5]);
  await js(
    `document.querySelector("${PROMPT}").setSelectionRange(4, 9, "backward")`,
  );
  await press("C-s-p");
  expect(await value()).toBe("abab\ncd\ncd\nef");
  expect(await selection()).toEqual([1, 6]);
  expect(
    await js<string>(`document.querySelector("${PROMPT}").selectionDirection`),
  ).toBe("backward");
  await press("C-s-p");
  expect(await value()).toBe("abab\ncd\ncd\nef");
  await js(
    `document.querySelector("${PROMPT}").setSelectionRange(1, 3, "backward")`,
  );
  await press("C-o");
  expect(await value()).toBe("a\nbab\ncd\ncd\nef");
  expect(await selection()).toEqual([1, 1]);
  await press("C-z");
  expect(await value()).toBe("abab\ncd\ncd\nef");
  // C-t swaps the characters around the cursor and moves past them, and at
  // the end of a line the two before the cursor.
  await js(`document.querySelector("${PROMPT}").setSelectionRange(1, 1)`);
  await press("C-t");
  expect(await value()).toBe("baab\ncd\ncd\nef");
  expect(await selection()).toEqual([2, 2]);
  await js(`document.querySelector("${PROMPT}").setSelectionRange(4, 4)`);
  await press("C-t");
  expect(await value()).toBe("baba\ncd\ncd\nef");
  expect(await selection()).toEqual([4, 4]);
  // M-t swaps words around the cursor as Emacs's transpose-words, with
  // positive/negative prefix arguments, one-step undo, and error echo when
  // there are not two words to transpose.
  await press("C-x h");
  await js(`document.execCommand("insertText", false, "one, two three four")`);
  await js(`document.querySelector("${PROMPT}").setSelectionRange(3, 3)`);
  await press("M-t");
  expect(await value()).toBe("two, one three four");
  expect(await selection()).toEqual([8, 8]);
  await press("C-z");
  expect(await value()).toBe("one, two three four");
  await js(`document.querySelector("${PROMPT}").setSelectionRange(1, 1)`);
  await press("C-u 2 M-t");
  expect(await value()).toBe("two three, one four");
  expect(await selection()).toEqual([14, 14]);
  await press("M-- M-t");
  expect(await value()).toBe("two one, three four");
  expect(await selection()).toEqual([7, 7]);
  await js(`document.querySelector("${PROMPT}").setSelectionRange(19, 19)`);
  await press("M-t");
  expect(await value()).toBe("two one, three four");
  expect(await text("#echo")).toBe("Don't have two things to transpose");
  // TAB nests a numbered item under the one above it, as its first, and
  // S-TAB moves it back out. The box keeps the focus.
  await press("C-x h");
  await js(`document.execCommand("insertText", false, "1. a\\n2. b")`);
  await press("TAB");
  expect(await value()).toBe("1. a\n   1. b");
  await type("c");
  expect(await value()).toBe("1. a\n   1. bc");
  await press("S-TAB");
  expect(await value()).toBe("1. a\n2. bc");
  expect(await js<boolean>(`document.activeElement.matches("${PROMPT}")`)).toBe(
    true,
  );
  // C-n and C-p move by lines and keep the column, and at the last or the
  // first line go to the end or the start of the text.
  await press("C-x h");
  await press("C-d");
  await type("abcd");
  await press("C-j");
  await type("ab");
  await press("C-j");
  await type("abcdef");
  const at = (start: number, end = start, direction = "forward") =>
    js(
      `document.querySelector("${PROMPT}").setSelectionRange(${start}, ${end}, "${direction}")`,
    );
  const lineMoves = async () => {
    const seen: number[] = [];
    await at(2);
    for (const key of ["C-n", "C-n", "C-p", "C-p", "C-p"]) {
      await press(key);
      seen.push((await selection())[0] ?? -1);
    }
    await at(10);
    await press("C-n");
    seen.push((await selection())[0] ?? -1);
    return seen;
  };
  expect(await lineMoves()).toEqual([7, 10, 7, 2, 0, 14]);
  // The same where the browser cannot move the cursor by lines, as Firefox.
  await js(
    "window.modify = Selection.prototype.modify; Selection.prototype.modify = () => {}",
  );
  expect(await lineMoves()).toEqual([7, 10, 7, 2, 0, 14]);
  await js("Selection.prototype.modify = window.modify");
  // C-x stays a prefix with selected text, and cuts nothing. C-w kills it.
  await press("C-x h");
  expect(await prevented("C-x")).toBe(true);
  await press("h");
  expect(await value()).toBe("abcd\nab\nabcdef");
  await press("C-w");
  expect(await value()).toBe("");
  // M-@ selects to the end of the word, M-l the line with its line break,
  // and M-h the paragraph, from a blank line the next one. Pressed again,
  // each adds one more.
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify("one two\nthree\n\nfour\nfive\n\nsix")})`,
  );
  const selections = async (start: number, key: string, times: number) => {
    await at(start);
    const seen: number[][] = [];
    for (let i = 0; i < times; i++) {
      await press(key);
      seen.push(await selection());
    }
    return seen;
  };
  expect(await selections(1, "M-@", 2)).toEqual([
    [1, 3],
    [1, 7],
  ]);
  expect(await selections(9, "M-l", 3)).toEqual([
    [8, 14],
    [8, 15],
    [8, 20],
  ]);
  expect(await selections(16, "M-h", 2)).toEqual([
    [15, 24],
    [15, 29],
  ]);
  expect(await selections(14, "M-h", 1)).toEqual([[15, 24]]);
  expect(await selections(2, "M-h", 1)).toEqual([[0, 13]]);
  // C-f and C-b move by characters, M-> and M-< to the end and the start
  // of the text, and C-↓ and C-↑ by paragraphs.
  const moves = async (start: number, keys: string[]) => {
    await at(start);
    const seen: number[][] = [];
    for (const key of keys) {
      await press(key);
      seen.push(await selection());
    }
    return seen.map(([start, end]) => (start === end ? start : -1));
  };
  expect(await moves(0, ["C-f", "C-b", "C-b", "M->", "M-<"])).toEqual([
    1, 0, 0, 29, 0,
  ]);
  expect(
    await moves(0, ["C-<down>", "C-<down>", "C-<down>", "C-<down>"]),
  ).toEqual([13, 24, 29, 29]);
  expect(await moves(29, ["C-<up>", "C-<up>", "C-<up>", "C-<up>"])).toEqual([
    26, 15, 0, 0,
  ]);
  // With selected text, C-x would cut, so this selects all by script.
  await at(0, 29);
  await press("C-d");
  expect(await value()).toBe("");
  // M-e and M-a move to the end and the start of a sentence, also across
  // lines and paragraphs. C-f and C-b move over an emoji as one character.
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify("One two. Three? Four\nfive.\n\nSix 😀.")})`,
  );
  expect(await moves(0, ["M-e", "M-e", "M-e", "M-e", "M-e"])).toEqual([
    8, 15, 26, 35, 35,
  ]);
  expect(await moves(35, ["M-a", "M-a", "M-a", "M-a", "M-a"])).toEqual([
    28, 16, 9, 0, 0,
  ]);
  expect(await moves(32, ["C-f", "C-b"])).toEqual([34, 32]);
  await at(0, 35);
  await press("C-d");
  expect(await value()).toBe("");
  // C-w kills the selected text and M-w copies it, and C-y inserts it. A
  // kill before the selection does not add up with C-w. Without selected
  // text, they do nothing.
  await type("one two three");
  await at(0, 0);
  await press("M-d");
  await at(0, 4);
  expect(await prevented("C-w")).toBe(true);
  expect(await value()).toBe(" three");
  await untilClipboard(" two");
  await press("C-e");
  await press("C-y");
  await untilValue(" three two");
  await at(0, 6, "backward");
  expect(await prevented("M-w")).toBe(true);
  await untilClipboard(" three");
  expect(await selection()).toEqual([0, 0]);
  await press("C-y");
  await untilValue(" three three two");
  await press("C-w");
  expect(await value()).toBe(" three three two");
  // C-x C-u upcases and C-x C-l downcases the selection, drops it, keeps
  // point's end, and works with undo. Without a selection they do nothing.
  await at(1, 6, "forward");
  await press("C-x C-u");
  expect(await value()).toBe(" THREE three two");
  expect(await selection()).toEqual([6, 6]);
  await at(1, 12, "backward");
  await press("C-x C-l");
  expect(await value()).toBe(" three three two");
  expect(await selection()).toEqual([1, 1]);
  await press("C-z");
  expect(await value()).toBe(" THREE three two");
  await at(1, 6, "forward");
  await press("C-x C-u");
  expect(await value()).toBe(" THREE three two");
  expect(await selection()).toEqual([6, 6]);
  await press("C-x C-l");
  expect(await value()).toBe(" THREE three two");
  // A normal window closes the tab on C-w before the page sees the key. So
  // while Control is down in the panel, the browser asks before the page
  // goes away. Outside the panel it does not ask.
  const asks = () =>
    js<boolean>(
      `!dispatchEvent(new Event("beforeunload", { cancelable: true }))`,
    );
  const control = (down: boolean) =>
    cdp("Input.dispatchKeyEvent", {
      type: down ? "rawKeyDown" : "keyUp",
      key: "Control",
      code: "ControlLeft",
      windowsVirtualKeyCode: 17,
      modifiers: down ? 2 : 0,
    });
  expect(await asks()).toBe(false);
  await control(true);
  expect(await asks()).toBe(true);
  await control(false);
  expect(await asks()).toBe(false);
  // Chrome's question takes the focus, and Control comes up there.
  await control(true);
  await js(`dispatchEvent(new Event("blur"))`);
  expect(await asks()).toBe(false);
  await control(false);
  await press("C-x h");
  await press("C-d");
  await press("ESC");
  await control(true);
  expect(await asks()).toBe(false);
  await control(false);
});

test("C-c ' opens the prompt in the editor, and the box takes the edited text", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  await select(agentKey(pane.idle));
  await press("C-RET");
  await type("Fix the draft");
  // The test dashboard's editor is a stand-in: sed -i s/draft/edited/.
  await press("C-c '");
  await waitFor(
    async () => (await js<string>(`${box}.value`)) === "Fix the edited",
    "the edited text",
    3_000,
  );
  expect(await js<boolean>(`${box}.readOnly`)).toBe(false);
  expect(await js<boolean>(`document.activeElement === ${box}`)).toBe(true);
  expect(await isOpen("panel")).toBe(true);
  expect(await text(RESULT)).toBe("");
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
  await press("C-RET");
  await type("third");
  await press("C-RET");
  await waitFor(sentMark, "the check on Send", 3_000);
  await press("M-n");
  expect(await text("#echo")).toMatch(/no next agent/i);
  expect(await isOpen("panel")).toBe(true);
  expect(await sentMark()).toBe(true);
  expect(await text("#panel-title")).toContain(` · ${pane.idle} (`);
});

test("g, C-u g, and r ask for summaries", async () => {
  refreshes.length = 0;
  await press("g");
  await waitFor(() => refreshes.length === 1, "g's refresh", 3_000);
  expect(refreshes[0]).toMatchObject({ scope: "all", force: false });
  await press("C-u g");
  await waitFor(() => refreshes.length === 2, "C-u g's refresh", 3_000);
  expect(refreshes[1]).toMatchObject({ scope: "all", force: true });
  await select(agentKey(pane.other));
  await press("r");
  await waitFor(() => refreshes.length === 3, "r's refresh", 3_000);
  expect(refreshes[2]).toMatchObject({
    scope: "agent",
    machine: "local",
    agent_id: pane.other,
    force: false,
  });
});

test("Refresh all and its menu ask for summaries, also without new activity, and the force switch forces the next ones", async () => {
  refreshes.length = 0;
  await clickCtl("refresh-all");
  await waitFor(() => refreshes.length === 1, "the refresh", 3_000);
  expect(refreshes[0]).toMatchObject({ scope: "all", force: false });
  await openMenuOf("refresh-options");
  expect(await menuItems()).toEqual([
    "Refresh all",
    "Refresh all, also without new activity",
    "Force every refresh",
    "Auto summaries",
  ]);
  expect(await text(".menu-note")).toContain("summary");
  await pick("Refresh all, also");
  await waitFor(() => refreshes.length === 2, "the forced refresh", 3_000);
  expect(refreshes[1]).toMatchObject({ scope: "all", force: true });
  await openMenuOf("refresh-options");
  await pick("Force every refresh");
  await press("g");
  await waitFor(() => refreshes.length === 3, "g's refresh", 3_000);
  expect(refreshes[2]).toMatchObject({ scope: "all", force: true });
});

test("the machine segment names the machines, and its menu and the machine chip filter by machine", async () => {
  expect(await text('[data-ctl="machines"]')).toBe("1 machine ▾");
  expect(await text("#mode-line [role=status]")).toBe("live");
  await openMenuOf("machines");
  expect(await menuItems()).toEqual(["✓ All machines", "local"]);
  expect(await text(".menu .menu-item small")).toBe("online, 4 agents");
  await pick("local");
  await until(`location.search.includes("machine=local")`);
  expect(await text('[data-ctl="machines"]')).toBe("local only ▾");
  expect(await text('[data-ctl="machine"]')).toBe("machine:local ▾");
  await clickCtl("remove-machine");
  await until(`!location.search.includes("machine=")`);
  expect(
    await js<boolean>(`!document.querySelector('[data-ctl="machine"]')`),
  ).toBe(true);
});

test("in a narrow window, one segment holds the summaries and the machines, and its menu runs Refresh all and filters by machine", async () => {
  const shown = (ctl: string) =>
    js<boolean>(
      `document.querySelector('[data-ctl="${ctl}"]').offsetWidth > 0`,
    );
  const width = (width: number) =>
    cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  try {
    await width(1280);
    await until(
      `document.querySelector('[data-ctl="refresh-all"]').offsetWidth > 0`,
    );
    expect(await shown("summaries")).toBe(false);
    await width(760);
    await until(
      `document.querySelector('[data-ctl="summaries"]').offsetWidth > 0`,
    );
    for (const ctl of ["refresh-all", "refresh-options", "machines"])
      expect(await shown(ctl)).toBe(false);
    expect(await text('[data-ctl="summaries"]')).toEndWith("· 1 machine ▾");
    refreshes.length = 0;
    await openMenuOf("summaries");
    expect((await menuItems()).map((i) => i.replace(/^✓ /, ""))).toEqual([
      "Refresh all",
      "Refresh all, also without new activity",
      "Force every refresh",
      "Auto summaries",
      "All machines",
      "local",
    ]);
    expect(await text(".menu-note")).toContain("summary");
    await pick("Refresh all");
    await waitFor(() => refreshes.length === 1, "the refresh", 3_000);
    expect(refreshes[0]).toMatchObject({ scope: "all" });
    await openMenuOf("summaries");
    await pick("local");
    await until(`location.search.includes("machine=local")`);
    await clickCtl("remove-machine");
    await until(`!location.search.includes("machine=")`);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("a typed filter word becomes a chip, a wrong one stays and says why, and other text searches", async () => {
  const field = () => js<string>(`document.getElementById("q").value`);
  await press("/");
  await type("unread:only ");
  await until(`location.search.includes("unread=only")`);
  expect(await field()).toBe("");
  expect(await text('[data-ctl="remove-unread"]')).toBe("×");
  await type("sort:nope ");
  expect(await field()).toBe("sort:nope ");
  expect(await text("#echo")).toContain("sort must be one of");
  await js(
    `document.getElementById("q").select(); document.execCommand("delete")`,
  );
  // RET completes the last word.
  await type("group:status");
  await press("RET");
  await until(`location.search.includes("group=status")`);
  expect(await field()).toBe("");
  // Other text is the search, and a word in it still becomes a chip.
  await press("/");
  await type("other label:urgent ");
  await until(`location.search.includes("label=urgent")`);
  expect(await field()).toBe("other ");
  expect(await text('[data-ctl="label"]')).toBe("label:urgent ▾");
  await clickCtl("remove-unread");
  await until(`!location.search.includes("unread=")`);
});

test("+ filter lists the words that the chip line lacks, and turns a switch on", async () => {
  await openMenuOf("add-filter");
  expect(await menuItems()).toEqual([
    "status",
    "machine",
    "workspace",
    "label",
    "stale: hide the agents idle over 7 days",
    "unread: only the unread agents",
    "cache: only the idle agents whose prompt cache holds",
    "waits: only the agents with a wait",
    "Check on · quiet turns and unfinished idle work",
    "sub-agents: show them",
  ]);
  await pick("stale");
  await until(`location.search.includes("stale=hide")`);
  await openMenuOf("add-filter");
  expect(await menuItems()).not.toContain(
    "stale: hide the agents idle over 7 days",
  );
  await press("C-g");
  await clickCtl("remove-stale");
  await until(`!location.search.includes("stale=")`);
  await openMenuOf("add-filter");
  await pick("Check on");
  await until(`location.search.includes("check=only")`);
  await clickCtl("remove-check");
  await until(`!location.search.includes("check=")`);
  // t s turns Hide stale on and off.
  await press("t s");
  await until(`location.search.includes("stale=hide")`);
  await press("t s");
  await until(`!location.search.includes("stale=")`);
  // A word with values adds its chip and opens its menu.
  await openMenuOf("add-filter");
  await pick("workspace");
  await until(MENU_OPEN);
  expect((await menuItems())[0]).toBe("✓ All workspaces");
  await pick("local · backend");
  await until(`location.search.includes("workspace=local")`);
  expect((await agentPanes()).sort()).toEqual(
    [pane.closable, pane.other].sort(),
  );
  expect(await text('[data-ctl="workspace"]')).toBe(
    "workspace:local · backend ▾",
  );
  await clickCtl("remove-workspace");
  await until(`!location.search.includes("workspace=")`);
});

test("view-set-stale-age dialog overrides config stale-days and resets back to config", async () => {
  try {
    // Open the Stale age dialog via M-x.
    await press("M-x");
    await type("view-set-stale-age");
    await press("RET");
    await until(`document.getElementById("stale-dialog")?.open === true`);
    expect(await text("#stale-status")).toBe(
      "Currently 7 days (from config.yaml).",
    );
    expect(
      await js<boolean>(`document.getElementById("stale-reset").disabled`),
    ).toBe(true);
    expect(
      await js<string>(`document.getElementById("stale-age-input").value`),
    ).toBe("7d");

    // Invalid input keeps the dialog open with an error.
    await type("0h");
    await press("RET");
    expect(await isOpen("stale-dialog")).toBe(true);
    expect(await text("#stale-error")).toContain("above 0");

    // Valid input overrides the config value and updates the overview.
    await press("C-x h");
    await type("12h");
    await press("RET");
    await until(`document.getElementById("stale-dialog")?.open === false`);
    await until(
      `document.querySelector("#echo")?.textContent?.includes("Stale age set to 12 hours")`,
    );

    // + filter menu and stale chip reflect the override.
    await openMenuOf("add-filter");
    expect(await menuItems()).toContain(
      "stale: hide the agents idle over 12 hours (overridden)",
    );
    await pick("stale");
    await until(`location.search.includes("stale=hide")`);
    expect(await text('[data-ctl="stale"]')).toBe("stale:hide > 12h ▾");

    // Reopening the dialog shows the override and enables Reset to config.
    await openMenuOf("stale");
    await pick("Set stale age");
    await until(`document.getElementById("stale-dialog")?.open === true`);
    expect(await text("#stale-status")).toBe(
      "Currently 12 hours (overriding config.yaml's 7 days).",
    );
    expect(
      await js<boolean>(`document.getElementById("stale-reset").disabled`),
    ).toBe(false);
    // C-g closes the dialog without changing the override.
    await press("C-g");
    await until(`document.getElementById("stale-dialog")?.open === false`);

    // M-x view-reset-stale-age resets back to config.yaml.
    await press("M-x");
    await type("view-reset-stale-age");
    await press("RET");
    await until(
      `document.querySelector("#echo")?.textContent?.includes("Stale age reset to config (7 days)")`,
    );
    await until(
      `document.querySelector('[data-ctl="stale"]')?.textContent === "stale:hide ▾"`,
    );

    await clickCtl("remove-stale");
    await until(`!location.search.includes("stale=")`);
  } finally {
    await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
      },
      body: JSON.stringify({ staleDaysOverride: null }),
    });
  }
});

test("ama's menu switches the theme and compact rows, the chip line's buttons open the palette and the keys, and ⋯ opens the panel", async () => {
  await openMenuOf("app");
  expect(await text(".menu-note")).toMatch(/^Live: 4 agents on local\./);
  expect(await menuItems()).toEqual([
    "✓ Theme: auto",
    "Theme: light",
    "Theme: dark",
    "Compact rows",
    "Recently closed",
    "Stats",
    "Quota",
    "Search all sessions",
    "Notes",
    "Status",
    "Global MCP servers…",
    "Keys",
  ]);
  await pick("Theme: dark");
  expect(await js<string>("document.documentElement.dataset.theme")).toBe(
    "dark",
  );
  await openMenuOf("app");
  await pick("Theme: auto");
  await openMenuOf("app");
  await pick("Compact rows");
  await until(`!!document.querySelector("#rows tr.compact")`);
  await openMenuOf("app");
  await pick("Compact rows");
  await until(`!document.querySelector("#rows tr.compact")`);
  await clickCtl("commands");
  expect(await isOpen("palette")).toBe(true);
  await press("C-g");
  await clickCtl("keys");
  expect(await isOpen("help")).toBe(true);
  await press("C-g");
  // The ⋯ menu's first entry opens the agent panel.
  await openMenuOf(`more local/${pane.idle}`);
  await pick("Prompt the agent");
  expect(await isOpen("panel")).toBe(true);
  expect(await text("#panel-title")).toContain(pane.idle);
  await press("ESC");
});

test("A starts an agent in a new workspace after the row's workspace, with the names, the folder, and the labels typed in the dialog", async () => {
  await select(agentKey(pane.other));
  await press("A");
  await until(`document.getElementById("start-dialog").open`);
  expect(await text("#start-title")).toBe("Start an agent in a new workspace");
  // The workspace's name has the focus. The folder is the selected agent's.
  expect(await js<string>("document.activeElement.id")).toBe("start-workspace");
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe(realpathSync("/tmp"));
  await press("C-g");
  expect(await isOpen("start-dialog")).toBe(false);

  // In the text fields, the agent keys c, x, and p type. TAB goes on to the
  // tab's name.
  const folder = join(session.dir, "new");
  mkdirSync(folder);
  await press("A");
  await until(`document.getElementById("start-dialog").open`);
  await js(`document.getElementById("start-folder").value = "${folder}"`);
  await type("api");
  await press("TAB");
  await type("cxp");
  // A name that is no label starts nothing.
  await js(`document.getElementById("start-labels").focus()`);
  await type("none");
  await press("RET");
  expect(await isOpen("start-dialog")).toBe(true);
  await js(`document.getElementById("start-labels").select()`);
  await type("Docs urgent");
  // RET starts the first agent, claude.
  await press("RET");
  await waitFor(
    async () => (await targetState()).workspaces.some((w) => w.label === "api"),
    "claude in the new workspace",
  );
  // The workspace sits right after backend, with the typed names.
  const { workspaces, agents } = await targetState();
  const backend = workspaces.findIndex((w) => w.label === "backend");
  const created = workspaces[backend + 1];
  expect(created?.label).toBe("api");
  // The workspace has the labels.
  expect(created?.labels).toEqual(["docs", "urgent"]);
  const started = agents.find((a) => a.record.workspaceId === created?.id);
  expect([started?.record.name, started?.record.cwd]).toEqual(["cxp", folder]);
  // The other checks expect the four agents.
  await session.ama(["agent", "close", started?.record.id ?? ""]);
});

test("The Start dialog's folder field lists the folders under the home folder that it matches", async () => {
  // The list reads the real home folder, read-only, so the check expects
  // no particular folders.
  const folder = `document.getElementById("start-folder")`;
  const list = `document.querySelector("#start-dialog .completion")`;
  const options = () =>
    js<string[]>(
      `[...${list}.querySelectorAll('[role="option"]')].map((o) => o.textContent)`,
    );
  // The check's keys have no "~", so it goes in as typed text.
  const typeHome = () => js(`document.execCommand("insertText", false, "~/")`);
  await select(agentKey(pane.other));
  await press("a");
  await until(`document.getElementById("start-dialog").open`);
  // No list before Robert types in the field.
  await js(`${folder}.focus(); ${folder}.select()`);
  expect(await js<boolean>(`${list}.hidden`)).toBe(true);
  await typeHome();
  await until(`!${list}.hidden && ${list}.querySelector(".name")`);
  const first = await options();
  expect(first[0]).toMatch(/^~\/[^/]+\/$/);
  // C-n selects the next folder. TAB picks it, and the list goes on with
  // what it holds.
  await press("C-n");
  const second = first[1] ?? "";
  await press("TAB");
  expect(await js<string>(`${folder}.value`)).toBe(second);
  // RET picks the selected folder and closes the list. The dialog stays,
  // so the other fields and the agents' buttons can still be set.
  await js(`${folder}.select()`);
  await typeHome();
  await until(`!${list}.hidden && ${list}.querySelector(".name")`);
  const picked = (await options())[0] ?? "";
  await press("RET");
  expect(await js<string>(`${folder}.value`)).toBe(picked);
  expect(await js<boolean>(`${list}.hidden`)).toBe(true);
  expect(await isOpen("start-dialog")).toBe(true);
  // ESC closes the list, and the dialog stays.
  await js(`${folder}.select()`);
  await typeHome();
  await until(`!${list}.hidden`);
  await press("ESC");
  expect(await js<boolean>(`${list}.hidden`)).toBe(true);
  expect(await isOpen("start-dialog")).toBe(true);
  // A path outside the home folder gets no list.
  await js(`${folder}.select()`);
  await type("/tm");
  expect(await js<boolean>(`${list}.hidden`)).toBe(true);
  await press("C-g");
  expect(await isOpen("start-dialog")).toBe(false);
});

test("config.yaml's default-agent puts its button first in the Start dialog, so RET starts it, with the model and effort of agent-models", async () => {
  const first = `document.querySelector("#start-dialog button[data-key]").value`;
  expect(await js<string>(first)).toBe("claude");
  // The fake harness of the profile codex takes no agent-models, so only
  // the profile shows in the new agent's record.
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}default-agent: codex\n`);
  try {
    await until(`${first} === "codex"`);
    await select(agentKey(pane.other));
    await press("a");
    await until(`document.getElementById("start-dialog").open`);
    // RET in the tab's name starts codex.
    await press("RET");
    const startedOne = async () =>
      (await targetState()).agents.find(
        (a) => !Object.values(pane).includes(a.record.id),
      );
    await waitFor(async () => !!(await startedOne()), "codex in the new tab");
    const started = await startedOne();
    expect(started?.record.runner?.profile).toBe("codex");
    // The other checks expect the four agents.
    await session.ama(["agent", "close", started?.record.id ?? ""]);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
    // The start opened the new agent's conversation page.
    await load(base);
    await until(`${first} === "claude"`);
  }
});

test("with config.yaml's meta-repo, the palette's Start meta agent starts an agent in a worktree of the repo and opens its conversation", async () => {
  /** Whether the palette lists Start meta agent. */
  const offered = async () => {
    await press("M-x");
    await type("start meta agent");
    const shown = await js<boolean>(
      `[...document.querySelectorAll("#palette-list li")].some((li) => li.checkVisibility() && li.textContent.includes("Start meta agent"))`,
    );
    await press("C-g");
    return shown;
  };
  expect(await offered()).toBe(false);
  // A scratch repo with a branch live, and git's settings of its own.
  const repo = join(session.dir, "app");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    Bun.$`git -C ${repo} ${args}`
      .env({
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "keys",
        GIT_AUTHOR_EMAIL: "keys@check",
        GIT_COMMITTER_NAME: "keys",
        GIT_COMMITTER_EMAIL: "keys@check",
      })
      .quiet();
  await git("init", "--quiet", "--initial-branch=main");
  await git("commit", "--quiet", "--allow-empty", "-m", "first");
  await git("branch", "live");
  await Bun.write(
    CONFIG_FILE,
    `${AGENT_COMMANDS}  meta: ${fakeConfigProfile()}\nmeta-repo: ${repo}\n`,
  );
  try {
    await waitFor(offered, "Start meta agent in the palette");
    await press("M-x");
    await type("start meta agent");
    await press("RET");
    await waitFor(
      async () =>
        (await js<string>("location.pathname")).startsWith("/agents/"),
      "the meta agent's conversation page",
      25_000,
    );
    const started = decodeURIComponent(
      (await js<string>("location.pathname")).split("/").at(-1) ?? "",
    );
    const agent = (await targetState()).agents.find(
      (a) => a.record.id === started,
    );
    expect(agent?.record.cwd).toBe(`${repo}.meta-${started}`);
    expect(agent?.record.runner?.profile).toBe("meta");
    // The other checks expect the four agents.
    await session.ama(["agent", "close", started]);
    // With more than one meta profile, Start meta agent asks which one to use.
    await Bun.write(
      CONFIG_FILE,
      `${AGENT_COMMANDS}  meta: ${fakeConfigProfile()}\n  meta-other: ${fakeConfigProfile()}\nmeta-repo: ${repo}\n`,
    );
    await waitFor(
      async () =>
        Object.hasOwn(
          dashboard?.store.getConfig().profiles ?? {},
          "meta-other",
        ),
      "the config with two meta profiles",
    );
    await load(base);
    // M-x before the page loaded would go nowhere.
    await until(`!!document.getElementById("palette")`);
    await press("M-x");
    await type("start meta agent");
    await press("RET");
    await waitFor(
      async () =>
        await js<boolean>(
          `[...document.querySelectorAll("#palette-list li")].some((li) => li.checkVisibility() && li.textContent.includes("meta-other"))`,
        ),
      "the meta profile picker",
    );
    await type("meta-other");
    await press("RET");
    await waitFor(
      async () =>
        (await js<string>("location.pathname")).startsWith("/agents/"),
      "the picked meta agent's conversation page",
      25_000,
    );
    const picked = decodeURIComponent(
      (await js<string>("location.pathname")).split("/").at(-1) ?? "",
    );
    const pickedAgent = (await targetState()).agents.find(
      (a) => a.record.id === picked,
    );
    expect(pickedAgent?.record.cwd).toBe(`${repo}.meta-${picked}`);
    expect(pickedAgent?.record.runner?.profile).toBe("meta-other");
    await session.ama(["agent", "close", picked]);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
    await load(base);
  }
});

test("the palette's Start scratch agent asks for the profile, starts the agent in a folder of its own, and opens its conversation", async () => {
  const scratch = join(session.dir, "scratch");
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}scratch-dir: ${scratch}\n`);
  try {
    await waitFor(
      async () => dashboard?.store.getConfig().scratchDir === scratch,
      "the config with the scratch folder",
    );
    await press("M-x");
    await type("start scratch agent");
    await press("RET");
    // The profiles, default-agent first.
    await until(
      `document.getElementById("palette-input").placeholder === "Start a scratch agent with the profile"`,
    );
    expect(
      await js<string[]>(
        `[...document.querySelectorAll("#palette-list li")].filter((li) => li.checkVisibility()).map((li) => li.textContent.trim())`,
      ),
    ).toEqual(["claude", "codex", "pi", "antigravity"]);
    await type("pi");
    await press("RET");
    await waitFor(
      async () =>
        (await js<string>("location.pathname")).startsWith("/agents/"),
      "the scratch agent's conversation page",
      25_000,
    );
    const started = decodeURIComponent(
      (await js<string>("location.pathname")).split("/").at(-1) ?? "",
    );
    const agent = (await targetState()).agents.find(
      (a) => a.record.id === started,
    );
    expect(agent?.record.cwd).toBe(join(scratch, started));
    expect(agent?.record.runner?.profile).toBe("pi");
    // The other checks expect the four agents.
    await session.ama(["agent", "close", started]);
    await waitFor(
      async () => !existsSync(join(scratch, started)),
      "the scratch folder gone",
    );
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
    await load(base);
  }
});

test("the palette's Resume a session by its ID sends the typed ID, and says why a session that no profile's folder holds does not resume", async () => {
  await press("M-x");
  await type("agent-resume-by-id");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder.startsWith("The ID of a Claude")`,
  );
  // The fake profiles keep no sessions, so no profile has this one.
  await type("0b7c1e2a-0000-4000-8000-000000000009");
  await press("RET");
  await waitFor(
    async () =>
      ((await text("#notice")) ?? "").includes(
        "no profile of local has the session 0b7c1e2a-0000-4000-8000-000000000009",
      ),
    "the notice of the failed resume",
  );
});

test("a and a workspace header's ⋯ menu start an agent in a new tab, in the folder and with the labels typed in the dialog, and open its conversation", async () => {
  const frontend = "frontend";
  await select(agentKey(pane.idle));
  await press("a");
  await until(`document.getElementById("start-dialog").open`);
  expect(await text("#start-title")).toBe("Start an agent in this workspace");
  expect(await text("#start-where")).toContain(`"frontend"`);
  expect(
    await js<boolean>(
      `document.getElementById("start-workspace-field").hidden`,
    ),
  ).toBe(true);
  // The folder is the selected agent's.
  expect(
    await js<string>(`document.getElementById("start-folder").value`),
  ).toBe(realpathSync("/tmp"));
  expect(await js<string>("document.activeElement.id")).toBe("start-tab");
  await press("C-g");

  // TAB folds the group. The new agent's row unfolds it again.
  await press("TAB");
  await openMenuOf(`workspace-more local/${frontend}`);
  await pick("Start an agent");
  await until(`document.getElementById("start-dialog").open`);
  const folder = join(session.dir, "tab");
  mkdirSync(folder);
  await js(`document.getElementById("start-folder").value = "${folder}"`);
  // The tab's name has the focus. TAB goes on to the folder, to the labels,
  // and then to the agents' buttons, where p starts pi.
  await type("review");
  await press("TAB");
  await press("TAB");
  await type("today");
  await press("TAB");
  await press("p");
  // Herdr may take several seconds to see the stand-in. The page then opens
  // its conversation.
  const shownPane = async () => {
    const path = await js<string>("location.pathname");
    return path.startsWith("/agents/")
      ? decodeURIComponent(path.split("/").at(-1) ?? "")
      : "";
  };
  await waitFor(
    async () => (await shownPane()) !== "",
    "the new agent's conversation page",
    25_000,
  );
  const started = await shownPane();
  expect(Object.values(pane)).not.toContain(started);
  // Back returns to the overview, with the new agent's row selected.
  await js("history.back()");
  await waitFor(
    async () => (await selected())[0] === agentKey(started),
    "the new agent's row, selected",
  );
  const shown = (await targetState()).agents.find(
    (a) => a.record.id === started,
  )?.record;
  expect([shown?.workspaceId, shown?.name, shown?.cwd]).toEqual([
    frontend,
    "review",
    folder,
  ]);
  // The agent has the label, and the workspace's other agents do not.
  expect(await text(`${rowOf(started)} .labels`)).toBe(":today:");
  expect(
    await js<boolean>(
      `!document.querySelector('${rowOf(pane.idle)} .label-chip')`,
    ),
  ).toBe(true);

  // The other checks expect the four agents.
  await session.ama(["agent", "close", started]);
  await until(`!document.querySelector('${rowOf(started)}')`);
}, 40_000);

test.if(Bun.which("direnv") !== null)(
  "starting an agent in a folder with an unallowed .envrc prompts with its contents and starts after y",
  async () => {
    const prevXdg = process.env.XDG_DATA_HOME;
    const xdg = join(session.dir, "xdg-data");
    const envDir = join(session.dir, "envrc-project");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(envDir, { recursive: true });
    const envrcPath = join(envDir, ".envrc");
    await Bun.write(envrcPath, "export AMA_ENVRC_PROMPT_TEST=1\n");
    process.env.XDG_DATA_HOME = xdg;
    try {
      await select(agentKey(pane.idle));
      await press("a");
      await until(`document.getElementById("start-dialog").open`);
      await js(
        `document.getElementById("start-folder").value = ${JSON.stringify(envDir)}`,
      );
      await type("envrc-test");
      await press("TAB");
      await press("TAB");
      await press("TAB");
      await press("p");
      await until(`document.getElementById("envrc-dialog").open`);
      expect(await text("#envrc-where")).toContain(envrcPath);
      expect(await text("#envrc-content")).toContain(
        "export AMA_ENVRC_PROMPT_TEST=1",
      );
      expect(await text("#envrc-confirm")).toBe("Allow and start");
      // n cancels without starting an agent or allowing .envrc.
      await press("n");
      await until(`!document.getElementById("envrc-dialog").open`);
      expect(await js<string>("location.pathname")).toBe("/");

      // Starting again still prompts, and y allows .envrc and starts the agent.
      await press("a");
      await until(`document.getElementById("start-dialog").open`);
      await js(
        `document.getElementById("start-folder").value = ${JSON.stringify(envDir)}`,
      );
      await type("envrc-test");
      await press("TAB");
      await press("TAB");
      await press("TAB");
      await press("p");
      await until(`document.getElementById("envrc-dialog").open`);
      await press("y");
      await until(`!document.getElementById("envrc-dialog").open`);
      const shownPane = async () => {
        const path = await js<string>("location.pathname");
        return path.startsWith("/agents/")
          ? decodeURIComponent(path.split("/").at(-1) ?? "")
          : "";
      };
      await waitFor(
        async () => (await shownPane()) !== "",
        "the agent started after allowing .envrc",
        25_000,
      );
      const started = await shownPane();
      expect(Object.values(pane)).not.toContain(started);
      await js("history.back()");
      await until(`location.pathname === "/"`);
      await session.ama(["agent", "close", started]);
      await until(`!document.querySelector('${rowOf(started)}')`);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  },
  40_000,
);

test("config.yaml's keys rebind the overview and the palette without a reload", async () => {
  // The dashboard reads this file. The server checks it each second, so
  // each step presses its key until it works.
  const file = CONFIG_FILE;
  await Bun.write(
    file,
    `${AGENT_COMMANDS}keys:\n  overview:\n    next-row: [j]\n  palette:\n    next-entry: [C-j]\n`,
  );
  const moves = async (key: string) => {
    const before = await selected();
    await press(key);
    return JSON.stringify(await selected()) !== JSON.stringify(before);
  };
  const activeEntry = () =>
    js<number>(
      `[...document.querySelectorAll('#palette-list li[role="option"]')].findIndex((li) => li.ariaSelected === "true")`,
    );
  try {
    await waitFor(() => moves("j"), "j to move the selection");
    expect(await moves("n")).toBe(false);
    // The palette's keys came with the same change.
    await press("M-x");
    await press("C-j");
    expect(await activeEntry()).toBe(1);
    await press("C-n");
    expect(await activeEntry()).toBe(1);
    await press("C-g");
    expect(await isOpen("palette")).toBe(false);
    // The help shows them too.
    await press("?");
    expect(await text("#help")).toContain("C-jSelect next entry");
    await press("ESC");
  } finally {
    await Bun.write(file, AGENT_COMMANDS);
  }
  // The other tests expect the default keys.
  await waitFor(() => moves("n"), "n to move the selection again");
});

test("config.yaml's open-links: desktop has the server open a link to another site, and the dashboard's own links stay with the browser", async () => {
  const opened = () => Bun.file(join(session.dir, "opened")).text();
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").openLinks`,
    );
  // A link to another site, as a summary shows one, and one of the dashboard.
  await js(`document.body.insertAdjacentHTML("beforeend",
    '<a id="away" href="https://example.com/pull/1" target="_blank">PR</a><a id="home" href="/closed">closed</a>')`);
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}open-links: desktop\n`);
  try {
    await waitFor(async () => (await setting()) === "desktop", "open-links");
    await js(`document.getElementById("away").click()`);
    await waitFor(
      async () => (await opened()) === "https://example.com/pull/1\n",
      "the opener to get the link",
    );
    expect(await text("#echo")).toBe(
      "Opened https://example.com/pull/1 on the desktop",
    );
    // The middle button goes the same way.
    await js(`document.getElementById("away").dispatchEvent(
      new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }))`);
    await waitFor(
      async () => (await opened()).split("\n").length === 3,
      "the opener to get the link again",
    );
    // A link of the dashboard stays in the tab, where the frame shows its
    // buffer, and the opener does not get it.
    await js(`document.getElementById("home").click()`);
    await until(`location.pathname === "/closed"`);
    expect((await opened()).split("\n")).toHaveLength(3);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
  }
  await waitFor(async () => (await setting()) === "browser", "open-links");
});

test("config.yaml's emacs-selection gives the prompt box a mark: C-SPC sets it, the moves select from it, C-x C-x swaps, and C-u C-SPC pops", async () => {
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").emacsSelection`,
    );
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const selection = () =>
    js<(number | string)[]>(
      `[${box}].flatMap((f) => [f.selectionStart, f.selectionEnd, f.selectionDirection])`,
    );
  const at = (i: number) => js(`${box}.setSelectionRange(${i}, ${i})`);
  await select(agentKey(pane.idle));
  await press("C-RET");
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}emacs-selection: true\n`);
  try {
    await waitFor(async () => (await setting()) === true, "emacs-selection");
    // The cursor is a block that does not blink.
    expect(
      await js<string>(
        `[getComputedStyle(${box})].map((s) => s.caretShape + " " + s.caretAnimation).join()`,
      ),
    ).toBe("block manual");
    // So is the cursor of every other text field, such as the palette's.
    expect(
      await js<string>(
        `getComputedStyle(document.querySelector("#palette input")).caretShape`,
      ),
    ).toBe("block");
    // Offsets: "one two\n" 0-7, "three four\n" 8-18, "five" 19-22.
    await js(
      `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify("one two\nthree four\nfive")})`,
    );
    await at(0);
    await press("C-SPC");
    expect(await text("#echo")).toBe("Mark set");
    await press("M-f");
    expect(await selection()).toEqual([0, 3, "forward"]);
    await press("C-n");
    expect(await selection()).toEqual([0, 11, "forward"]);
    await press("<right>");
    await press("C-e");
    expect(await selection()).toEqual([0, 18, "forward"]);
    // C-x starts C-x C-x, though text is selected.
    expect(await prevented("C-x")).toBe(true);
    await press("C-x");
    expect(await selection()).toEqual([0, 18, "backward"]);
    await press("M-f");
    expect(await selection()).toEqual([3, 18, "backward"]);
    // The browser's own moves select too: C-← by words, as M-b, and C-End
    // and C-Home to the end and the start of the text.
    await press("C-<left>");
    expect(await selection()).toEqual([0, 18, "backward"]);
    await press("C-End");
    expect(await selection()).toEqual([18, 23, "forward"]);
    // C-↑ and C-↓ move by paragraphs, and the text is one.
    await press("C-<up>");
    expect(await selection()).toEqual([0, 18, "backward"]);
    await press("C-<down>");
    expect(await selection()).toEqual([18, 23, "forward"]);
    await press("C-Home");
    expect(await selection()).toEqual([0, 18, "backward"]);
    await press("M-f");
    expect(await selection()).toEqual([3, 18, "backward"]);
    // C-g turns the region off, and the arrows move again.
    await press("C-g");
    await press("<right>");
    expect((await selection()).slice(0, 2)).toEqual([4, 4]);
    // C-SPC twice turns the region off, so C-e only moves.
    await press("C-SPC");
    await press("C-SPC");
    expect(await text("#echo")).toBe("Mark deactivated");
    await press("C-e");
    expect((await selection()).slice(0, 2)).toEqual([7, 7]);
    // The marks so far: 4, then 18 from C-x C-x. C-u C-SPC turns the ring.
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([4, 4]);
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([18, 18]);
    // The marks follow an edit before them, and the edit turns the region off.
    await at(0);
    await press("C-SPC");
    await type("X");
    await press("<right>");
    expect((await selection()).slice(0, 2)).toEqual([2, 2]);
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([0, 0]);
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([5, 5]);
    // M-@ activates no mark, so a move ends its selection, as in a
    // browser: → goes to its end, and M-f moves on from there.
    await press("M-@");
    expect(await selection()).toEqual([5, 8, "forward"]);
    await press("<right>");
    expect((await selection()).slice(0, 2)).toEqual([8, 8]);
    await at(5);
    await press("M-@");
    await press("M-f");
    expect((await selection()).slice(0, 2)).toEqual([14, 14]);
    // After C-SPC, M-@ keeps the region, so M-f goes on selecting. Typed
    // text replaces the region.
    await at(5);
    await press("C-SPC");
    await press("M-@");
    await press("M-f");
    expect(await selection()).toEqual([5, 14, "forward"]);
    await type("Z");
    expect(await value()).toBe("Xone Z four\nfive");
    await press("<left>");
    expect((await selection()).slice(0, 2)).toEqual([5, 5]);
    // A go-to sets the mark where it started, so C-x C-x goes back.
    await at(0);
    await press("h ,");
    await type("f");
    expect((await selection()).slice(0, 2)).toEqual([8, 8]);
    await press("C-x C-x");
    expect(await selection()).toEqual([0, 8, "backward"]);
    // A chord over the region keeps the text and the mark, v m selects the
    // paragraph, and its mark at the end keeps C-f selecting.
    await press("v m");
    expect(await value()).toBe("Xone Z four\nfive");
    expect(await selection()).toEqual([0, 16, "backward"]);
    await press("C-f");
    expect(await selection()).toEqual([1, 16, "backward"]);
    // A paste sets the mark at its start, without the region, as a yank
    // does, so C-x C-x selects the pasted text.
    await press("C-g");
    await js(`navigator.clipboard.writeText("YY")`);
    await at(0);
    await press("C-y");
    await waitFor(async () => (await value()).startsWith("YY"), "the paste");
    expect((await selection()).slice(0, 2)).toEqual([2, 2]);
    await press("C-x C-x");
    expect(await selection()).toEqual([0, 2, "backward"]);
    // The end of a search sets the mark where it started, without the
    // region, so C-x C-x selects from there.
    await press("C-g");
    await at(0);
    await press("C-s");
    await type("four");
    await press("RET");
    expect(await selection()).toEqual([13, 13, "forward"]);
    await press("C-x C-x");
    expect(await selection()).toEqual([0, 13, "backward"]);
    // Inserting an agent link (C-x i) or a date sets the mark before the
    // insertion, so C-u C-SPC jumps back there.
    await press("C-g");
    await at(2);
    const beforeLink = await value();
    await press("C-x i");
    await waitFor(
      () => js<boolean>(`document.querySelector("#palette")?.open === true`),
      "insert-conversation palette",
    );
    await press("RET");
    await waitFor(
      async () => (await value()).length > beforeLink.length,
      "inserted agent link",
    );
    const afterLink = (await value()).length - beforeLink.length;
    expect((await selection()).slice(0, 2)).toEqual([
      2 + afterLink,
      2 + afterLink,
    ]);
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([2, 2]);
    await press("M-x");
    await type("edit-insert-date");
    await press("RET");
    await waitFor(
      async () => (await value()).length === beforeLink.length + afterLink + 10,
      "inserted date",
    );
    expect((await selection()).slice(0, 2)).toEqual([12, 12]);
    await press("C-u C-SPC");
    expect((await selection()).slice(0, 2)).toEqual([2, 2]);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
  }
  // Without emacs-selection, C-SPC stays with the browser, and the cursor is a line.
  await waitFor(async () => (await setting()) === false, "emacs-selection");
  expect(await js<string>(`getComputedStyle(${box}).caretShape`)).toBe("auto");
  expect(await prevented("C-SPC")).toBe(false);
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("the prompt box scrolls its cursor into view after a move that the page makes, as M-> and M-<, and C-l scrolls the cursor's line to the center, the top, and the bottom", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const preview = `${box}.parentElement.querySelector(".overtype-preview")`;
  await select(agentKey(pane.idle));
  await press("C-RET");
  const text = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(text)})`,
  );
  // OverType's preview follows the box at the box's scroll event, which
  // Chrome fires at the next frame, before it paints: so the check waits
  // for both.
  await press("M-<");
  await until(`${box}.scrollTop === 0 && ${preview}.scrollTop === 0`);
  await press("M->");
  await until(
    `${box}.scrollTop > 0 && ${box}.scrollTop === ${box}.scrollHeight - ${box}.clientHeight && ${preview}.scrollTop === ${box}.scrollTop`,
  );
  // C-l scrolls the cursor's line to the center, then the top, then the
  // bottom of the box, inside its padding.
  const line = `[...${preview}.querySelectorAll("div")].find((d) => d.textContent === "line 30")`;
  const at = (place: string) =>
    until(`(() => {
      const l = ${line}.getBoundingClientRect();
      const b = ${box}.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(${box}).paddingTop);
      const off = { center: (l.top + l.bottom - b.top - b.bottom) / 2, top: l.top - b.top - pad, bottom: b.bottom - pad - l.bottom }.${place};
      return Math.abs(off) < 2;
    })()`);
  await js(
    `${box}.setSelectionRange(${text.indexOf("line 30")}, ${text.indexOf("line 30")})`,
  );
  await at("top");
  await press("C-l");
  await at("center");
  await press("C-l");
  await at("top");
  await press("C-l");
  await at("bottom");
  await press("C-l");
  await at("center");
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("s-L l t turns the wrap of long lines off and on in the prompt box, and without it the text follows the cursor sideways, its copy in line", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const preview = `${box}.parentElement.querySelector(".overtype-preview")`;
  await select(agentKey(pane.idle));
  await press("C-RET");
  const long = `start ${"word ".repeat(80)}end`;
  const lines = `one\n${long}\nthree`;
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(lines)})`,
  );
  const height = () => js<number>(`${box}.clientHeight`);
  const wrapped = await height();
  await press("s-L l t");
  expect(await text("#echo")).toBe("Truncate long lines enabled");
  // Three lines, each on one row, and no scrollbar.
  await until(`${box}.clientHeight < ${wrapped}`);
  expect(await js<boolean>(`${box}.scrollWidth > ${box}.clientWidth`)).toBe(
    true,
  );
  expect(await js<number>(`${box}.offsetHeight - ${box}.clientHeight`)).toBe(0);
  // C-e on the long line scrolls its end into view, clear of the buttons,
  // and the copy scrolls along, so the copy's "end" lies under the cursor.
  await js(`${box}.setSelectionRange(4, 4)`);
  await press("C-e");
  await until(
    `${box}.scrollLeft > 0 && ${preview}.scrollLeft === ${box}.scrollLeft`,
  );
  expect(
    await js<boolean>(`(() => {
      const row = [...${preview}.querySelectorAll("div")].find((d) => d.textContent.endsWith("end"));
      const range = document.createRange();
      range.selectNodeContents(row);
      const end = range.getBoundingClientRect().right;
      const buttons = document.querySelector("#panel .prompt-buttons").getBoundingClientRect();
      return end > ${box}.getBoundingClientRect().left && end <= buttons.left;
    })()`),
  ).toBe(true);
  await press("C-a");
  await until(`${box}.scrollLeft === 0 && ${preview}.scrollLeft === 0`);
  await press("s-L l t");
  expect(await text("#echo")).toBe("Truncate long lines disabled");
  await until(`${box}.clientHeight === ${wrapped}`);
  expect(await js<boolean>(`${box}.scrollWidth > ${box}.clientWidth`)).toBe(
    false,
  );
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("M-^ and C-c j join lines as Robert's rk/join-line, and with emacs-selection C-c j , and C-c j SPC join the region's lines", async () => {
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").emacsSelection`,
    );
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const cursor = () => js<number>(`${box}.selectionStart`);
  const write = (text: string) =>
    js(
      `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(text)})`,
    );
  await select(agentKey(pane.idle));
  await press("C-RET");
  await write("one  \n   two\nthree");
  await js(`${box}.setSelectionRange(10, 10)`);
  await press("M-^");
  expect(await value()).toBe("one two\nthree");
  expect(await cursor()).toBe(3);
  await press("C-u M-^");
  expect(await value()).toBe("one two three");
  await write("f(\nx\n)");
  await js(`${box}.setSelectionRange(0, 0)`);
  await press("C-c j J");
  expect(await value()).toBe("f(x\n)");
  await press("C-c j j");
  expect(await value()).toBe("f(x\n)");
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}emacs-selection: true\n`);
  try {
    await waitFor(async () => (await setting()) === true, "emacs-selection");
    await write(" a \n\n b\nc");
    await js(`${box}.setSelectionRange(0, ${box}.value.length)`);
    await press("C-c j ,");
    expect(await value()).toBe("a,b,c");
    await write("a\nb");
    await js(`${box}.setSelectionRange(0, 3)`);
    await press("C-c j SPC");
    expect(await value()).toBe("a b");
    expect(await cursor()).toBe(0);
    // The region stays on after C-s-n, as in Emacs, so C-f goes on selecting.
    await write("a\nb\nc");
    await js(`${box}.setSelectionRange(0, 0)`);
    await press("C-SPC");
    await press("C-f");
    await press("C-s-n");
    expect(await value()).toBe("b\na\nc");
    await press("C-f");
    expect(
      await js<number[]>(`[${box}.selectionStart, ${box}.selectionEnd]`),
    ).toEqual([2, 4]);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
  }
  await waitFor(async () => (await setting()) === false, "emacs-selection");
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("multiple cursors: C-M-n, C-M-p, C->, C-<, and C-x R add cursors, C-v and M-v go round them, and keys, moves, undo, kills, C-y, and RET act at each until C-g", async () => {
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").emacsSelection`,
    );
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const selection = () =>
    js<(number | string)[]>(
      `[${box}].flatMap((f) => [f.selectionStart, f.selectionEnd, f.selectionDirection])`,
    );
  const at = (i: number) => js(`${box}.setSelectionRange(${i}, ${i})`);
  /** The other cursors that the box draws. */
  const drawn = () =>
    js<number>(`document.querySelectorAll("#panel .fake-cursor").length`);
  const setText = (text: string) =>
    js(
      `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(text)})`,
    );
  await select(agentKey(pane.idle));
  await press("C-RET");
  await Bun.write(CONFIG_FILE, `${AGENT_COMMANDS}emacs-selection: true\n`);
  try {
    await waitFor(async () => (await setting()) === true, "emacs-selection");
    // Offsets: "foo one\n" 0-7, "foo two\n" 8-15, "foo three" 16-24.
    await setText("foo one\nfoo two\nfoo three");
    await at(0);
    await press("C-M-n");
    await press("C-M-n");
    expect(await drawn()).toBe(2);
    await type("X");
    expect(await value()).toBe("Xfoo one\nXfoo two\nXfoo three");
    await press("C-e");
    await type(";");
    expect(await value()).toBe("Xfoo one;\nXfoo two;\nXfoo three;");
    await press("Backspace");
    expect(await value()).toBe("Xfoo one\nXfoo two\nXfoo three");
    // Undo takes the edit back at each cursor.
    await press("C-z");
    expect(await value()).toBe("Xfoo one;\nXfoo two;\nXfoo three;");
    expect(await drawn()).toBe(2);
    // C-g drops the regions first, if the undo left any, then the cursors.
    await press("C-g");
    if ((await drawn()) > 0) await press("C-g");
    expect(await drawn()).toBe(0);

    // C-> adds the next match of the region and moves there.
    await setText("foo one\nfoo two\nfoo three");
    await at(0);
    await press("C-SPC");
    await press("M-f");
    await press("C->");
    expect(await selection()).toEqual([8, 11, "forward"]);
    await press("C->");
    expect(await selection()).toEqual([16, 19, "forward"]);
    await press("C->");
    expect(await text("#echo")).toBe("No more matches found");
    expect(await drawn()).toBe(2);
    // C-v and M-v move the real cursor round the cursors.
    await press("C-v");
    expect(await selection()).toEqual([0, 3, "forward"]);
    await press("M-v");
    expect(await selection()).toEqual([16, 19, "forward"]);
    await press("C-v");
    await press("C-v");
    expect(await selection()).toEqual([8, 11, "forward"]);
    await type("bar");
    expect(await value()).toBe("bar one\nbar two\nbar three");
    await press("C-g");
    expect(await drawn()).toBe(0);

    // Without a region, C-< adds a cursor on the line above and moves there.
    await at(20);
    await press("C-<");
    expect(await selection()).toEqual([12, 12, "forward"]);
    expect(await drawn()).toBe(1);
    await press("C-g");

    // C-x R puts a cursor on each line of the region, at the point's column.
    await at(1);
    await press("C-SPC");
    await press("C-n");
    await press("C-n");
    expect((await selection()).slice(0, 2)).toEqual([1, 17]);
    await press("C-x R");
    expect(await selection()).toEqual([17, 17, "forward"]);
    expect(await drawn()).toBe(2);
    await type("-");
    expect(await value()).toBe("b-ar one\nb-ar two\nb-ar three");
    // C-y inserts the kill at each cursor.
    await js(`navigator.clipboard.writeText("Y")`);
    await press("C-y");
    await waitFor(
      async () => (await value()) === "b-Yar one\nb-Yar two\nb-Yar three",
      "the yank at each cursor",
    );
    // RET starts a new line at each cursor and sends nothing.
    await press("RET");
    expect(await value()).toBe("b-Y\nar one\nb-Y\nar two\nb-Y\nar three");
    await press("ESC");
    expect(await drawn()).toBe(0);
    // Each cursor keeps its own kill, and C-y gives it back. The kill ring
    // and the clipboard get all of them, one per line, so after the
    // cursors C-y inserts them all.
    await setText("ab\ncd\nef");
    await at(0);
    await press("C-M-n");
    await press("C-M-n");
    await press("C-k");
    expect(await value()).toBe("\n\n");
    await untilClipboard("ab\ncd\nef");
    await press("C-y");
    await waitFor(
      async () => (await value()) === "ab\ncd\nef",
      "each cursor's own kill",
    );
    await press("C-y");
    await waitFor(
      async () => (await value()) === "abab\ncdcd\nefef",
      "each cursor's own kill again",
    );
    await press("C-g");
    expect(await drawn()).toBe(0);
    await at(14);
    await press("C-y");
    await waitFor(
      async () => (await value()) === "abab\ncdcd\nefefab\ncd\nef",
      "all kills after the cursors",
    );
    // Without other cursors, with emacs-selection, C-v scrolls the text a
    // screen, as M-v does, and C-y pastes.
    expect(await prevented("C-v")).toBe(true);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
  }
  await waitFor(async () => (await setting()) === false, "emacs-selection");
  // Without emacs-selection, C-v keeps the browser's paste.
  expect(await prevented("C-v")).toBe(false);
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("the chords h , and m h go to a typed character, as iy-go-to-char and iy-go-up-to-char-backward, and h then , typed slowly stay text", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const cursor = () =>
    js<number[]>(`[${box}].flatMap((f) => [f.selectionStart, f.selectionEnd])`);
  const at = (i: number) => js(`${box}.setSelectionRange(${i}, ${i})`);
  await select(agentKey(pane.idle));
  await press("C-RET");
  // Offsets: "one," 0-3, " two," 4-8, " three" 9-14.
  const start = "one, two, three";
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(start)})`,
  );
  // h , goes after the next typed character, again when typed again, and
  // C-g goes back to where it started. The chord leaves no text.
  await at(0);
  await press("h ,");
  expect(await value()).toBe(start);
  expect(await text("#echo")).toBe("Go to char: ");
  await type(",");
  expect(await cursor()).toEqual([4, 4]);
  await type(",");
  expect(await cursor()).toEqual([9, 9]);
  await type(",");
  expect(await text("#echo")).toBe('Search failed: ","');
  expect(await cursor()).toEqual([9, 9]);
  await press("C-g");
  expect(await cursor()).toEqual([0, 0]);
  expect(await value()).toBe(start);
  // m h goes back to right after the typed character, and passes the one
  // right before the cursor. C-w kills from where it started.
  await at(15);
  await press("m h");
  expect(await text("#echo")).toBe("Go back up to char: ");
  await type("o");
  expect(await cursor()).toEqual([8, 8]);
  await type("o");
  expect(await cursor()).toEqual([1, 1]);
  await press("C-w");
  expect(await value()).toBe("o");
  await press("C-y");
  await until(`${box}.value === ${JSON.stringify(start)}`);
  // Another key ends it and does what it does: X types.
  await at(0);
  await press("h ,");
  await type("t");
  expect(await cursor()).toEqual([6, 6]);
  await type("X");
  expect(await value()).toBe("one, tXwo, three");
  // Typed slowly, h and , are text.
  await press("M->");
  await type("h");
  await Bun.sleep(200);
  await type(",");
  expect(await value()).toBe("one, tXwo, threeh,");
  // The chords work in a modal dialog's field too, such as the palette's.
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  const field = `document.querySelector("#palette input")`;
  await js(
    `document.execCommand("insertText", false, "one, two"); ${field}.setSelectionRange(0, 0)`,
  );
  await press("h ,");
  await type(",");
  expect(
    await js<number[]>(
      `[${field}].flatMap((f) => [f.selectionStart, f.selectionEnd])`,
    ),
  ).toEqual([4, 4]);
  expect(await js<string>(`${field}.value`)).toBe("one, two");
  await press("C-g");
  await press("C-g");
  await until(`!document.getElementById("palette").open`);
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("C-s and C-r search as you type, go on to the next or previous match, wrap after a failure, and C-g goes back", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const selection = () =>
    js<(number | string)[]>(
      `[${box}].flatMap((f) => [f.selectionStart, f.selectionEnd, f.selectionDirection])`,
    );
  const echoed = () => text("#echo");
  const at = (i: number) => js(`${box}.setSelectionRange(${i}, ${i})`);
  await select(agentKey(pane.idle));
  await press("C-RET");
  // Offsets: "one" 0-3, "two" 4-7, "One" 8-11, "two" 12-15, "three" 16-21.
  const start = "one two One two three";
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(start)})`,
  );
  // Typed characters extend the string, and the field selects the match.
  await at(0);
  await press("C-s");
  expect(await echoed()).toBe("I-search: ");
  await type("tw");
  expect(await selection()).toEqual([4, 6, "forward"]);
  expect(await echoed()).toBe("I-search: tw");
  await press("C-s");
  expect(await selection()).toEqual([12, 14, "forward"]);
  // A failed search keeps the last match, and C-s then wraps around.
  await press("C-s");
  expect(await echoed()).toBe("Failing I-search: tw");
  expect(await selection()).toEqual([12, 14, "forward"]);
  await press("C-s");
  expect(await echoed()).toBe("Wrapped I-search: tw");
  expect(await selection()).toEqual([4, 6, "forward"]);
  // Backspace takes back a step.
  await press("Backspace");
  expect(await echoed()).toBe("Failing I-search: tw");
  await press("Backspace");
  expect(await selection()).toEqual([12, 14, "forward"]);
  // C-r first turns to the match's start, then goes back.
  await press("C-r");
  expect(await echoed()).toBe("I-search backward: tw");
  expect(await selection()).toEqual([12, 14, "backward"]);
  await press("C-r");
  expect(await selection()).toEqual([4, 6, "backward"]);
  // RET ends the search at the match and sends nothing.
  await press("RET");
  expect(await selection()).toEqual([4, 4, "forward"]);
  expect(await echoed()).toBe("");
  expect(await value()).toBe(start);
  // Lower case matches any case, and C-g goes back to where it started.
  await at(0);
  await press("C-s");
  await type("one");
  await press("C-s");
  expect(await selection()).toEqual([8, 11, "forward"]);
  await press("C-g");
  expect(await echoed()).toBe("Quit");
  expect(await selection()).toEqual([0, 0, "forward"]);
  // An upper-case letter matches its case. C-g first takes back what failed.
  await press("C-s");
  await type("Ox");
  expect(await echoed()).toBe("Failing I-search: Ox");
  expect(await selection()).toEqual([8, 9, "forward"]);
  await press("C-g");
  expect(await echoed()).toBe("I-search: O");
  await press("C-g");
  expect(await selection()).toEqual([0, 0, "forward"]);
  // C-s on an empty string searches for the last one again, and another
  // key ends the search and does what it does.
  await press("C-s C-s");
  expect(await selection()).toEqual([8, 9, "forward"]);
  await press("C-f");
  expect(await selection()).toEqual([10, 10, "forward"]);
  // An arrow ends it too, and moves.
  await press("C-s");
  await type("t");
  expect(await selection()).toEqual([12, 13, "forward"]);
  await press("<right>");
  expect(await selection()).toEqual([14, 14, "forward"]);
  expect(await echoed()).toBe("");
  // C-r after a failed C-s searches backward for the whole string, also
  // without a match so far.
  await at(0);
  await press("C-s");
  await type("twx");
  expect(await selection()).toEqual([4, 6, "forward"]);
  await press("C-r");
  expect(await echoed()).toBe("Failing I-search backward: twx");
  await press("C-g C-g");
  await at(16);
  await press("C-s");
  await type("on");
  expect(await echoed()).toBe("Failing I-search: on");
  await press("C-r");
  expect(await echoed()).toBe("I-search backward: on");
  expect(await selection()).toEqual([8, 10, "backward"]);
  // A click ends the search, so typed text goes in.
  await js(
    `${box}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`,
  );
  expect(await echoed()).toBe("");
  await at(21);
  await type("x");
  expect(await value()).toBe(`${start}x`);
  await press("C-z");
  // Backward from the cursor, the first match ends before it.
  await press("M->");
  await press("C-r");
  await type("e");
  expect(await selection()).toEqual([20, 21, "backward"]);
  await type("e");
  expect(await selection()).toEqual([19, 21, "backward"]);
  await press("ESC");
  expect(await value()).toBe(start);

  // isearch C-w (yank word or char), M-s M-< / M-s M-> (first / last match), and C-y / M-y (kill ring).
  // Text: "One two--bar one two three one"
  //        0..3 4..7 7..12 13..16 17..20 21..26 27..30
  const ext = "One two--bar one two three one";
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(ext)})`,
  );
  // C-s C-w on "One" yanks "one" (case-folded), matching "One" at 0..3 and then "one" at 13..16.
  await at(0);
  await press("C-s C-w");
  expect(await echoed()).toBe("I-search: one");
  expect(await selection()).toEqual([0, 3, "forward"]);
  // Second C-w yanks " two", third yanks "-" (punctuation followed by "-"), fourth yanks "-bar".
  await press("C-w");
  expect(await echoed()).toBe("I-search: one two");
  expect(await selection()).toEqual([0, 7, "forward"]);
  await press("C-w");
  expect(await echoed()).toBe("I-search: one two-");
  expect(await selection()).toEqual([0, 8, "forward"]);
  await press("C-w");
  expect(await echoed()).toBe("I-search: one two--bar");
  expect(await selection()).toEqual([0, 12, "forward"]);
  // Backspace undoes each yanked chunk cleanly.
  await press("Backspace Backspace Backspace");
  expect(await echoed()).toBe("I-search: one");
  expect(await selection()).toEqual([0, 3, "forward"]);
  // M-s M-> jumps to the last match (27..30), M-s M-< jumps to the first match (0..3).
  await press("C-s");
  expect(await selection()).toEqual([13, 16, "forward"]);
  await press("M-s M->");
  expect(await echoed()).toBe("I-search backward: one");
  expect(await selection()).toEqual([27, 30, "backward"]);
  await press("M-s M-<");
  expect(await echoed()).toBe("I-search: one");
  expect(await selection()).toEqual([0, 3, "forward"]);
  // M-s followed by C-g cancels only the M-s prefix and stays in isearch.
  await press("M-s C-g");
  expect(await echoed()).toBe("I-search: one");
  await press("RET");

  // C-y yanks the current kill into isearch, and M-y cycles older kills from the kill ring.
  await js(`navigator.clipboard.writeText("")`);
  await js(`localStorage.removeItem("kill-ring")`);
  await js(`${box}.setSelectionRange(17, 20)`); // "two"
  await press("M-w");
  await untilClipboard("two");
  await js(`${box}.setSelectionRange(21, 26)`); // "three"
  await press("M-w");
  await untilClipboard("three");
  await at(0);
  await press("C-s C-y");
  await until(
    `document.getElementById("echo").textContent === "I-search: three"`,
  );
  expect(await selection()).toEqual([21, 26, "forward"]);
  await press("M-y");
  await until(
    `document.getElementById("echo").textContent === "I-search: two"`,
  );
  expect(await selection()).toEqual([4, 7, "forward"]);
  await press("M-y");
  await until(
    `document.getElementById("echo").textContent === "I-search: three"`,
  );
  expect(await selection()).toEqual([21, 26, "forward"]);
  // Backspace after C-y + M-y returns to the pre-yank search string.
  await press("Backspace");
  expect(await echoed()).toBe("I-search: ");
  await press("RET");

  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

test("the chords v m and d h expand and contract the selection by units of text, as er/expand-region and er/contract-region", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const selection = () =>
    js<number[]>(`[${box}].flatMap((f) => [f.selectionStart, f.selectionEnd])`);
  const at = (i: number) => js(`${box}.setSelectionRange(${i}, ${i})`);
  await select(agentKey(pane.idle));
  await press("C-RET");
  const start =
    'Fix "kill-region" in (src/page/keys.ts and more). Next one.\n\nSecond paragraph.';
  await js(
    `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(start)})`,
  );
  // From "page": the word, the path, inside the brackets, with them, the
  // sentence, the paragraph, and all text.
  await at(27);
  const steps = [
    [26, 30],
    [22, 38],
    [22, 47],
    [21, 48],
    [0, 49],
    [0, 59],
    [0, 78],
  ];
  for (const step of steps) {
    await press("v m");
    expect(await selection()).toEqual(step);
  }
  // At all text, it stays. d h goes back one step at a time, to the cursor.
  await press("v m");
  expect(await selection()).toEqual([0, 78]);
  for (const step of [...steps.slice(0, -1).reverse(), [27, 27]]) {
    await press("d h");
    expect(await selection()).toEqual(step);
  }
  await press("d h");
  expect(await selection()).toEqual([27, 27]);
  // From "region": the word, the symbol, the quotes, and the sentence.
  await at(12);
  for (const step of [
    [10, 16],
    [5, 16],
    [4, 17],
    [0, 49],
  ]) {
    await press("v m");
    expect(await selection()).toEqual(step);
  }
  expect(await js<string>(`${box}.value`)).toBe(start);
  await js(`${box}.select(); document.execCommand("delete")`);
  await press("ESC");
});

// Sets statuses by hand, so it runs after the tests that expect none. It
// ends the silences again: the last test expects all four stand-ins.
test("a group heading counts its agents by status", async () => {
  const header = async (pane: string) => {
    const group = await js<string>(
      `document.querySelector('${rowOf(pane)}').dataset.group`,
    );
    return `tr.group[data-group="${group}"]`;
  };
  const frontend = await header(pane.blocked);
  expect(await text(`${frontend} [data-count="blocked"]`)).toBe("1 blocked");

  const backend = await header(pane.other);
  const working = `${backend} [data-count="working"]`;
  await session.reportAgent(pane.other, "omp", "working");
  try {
    await until(`!!document.querySelector('${working}')`);
    expect(await text(working)).toBe("1 working");
  } finally {
    await session.reportAgent(pane.other, "omp", "idle");
  }
  await until(`!document.querySelector('${working}')`);
});

test("S u marks an agent unread, t r shows only the unread agents, t c shows them in one line each, and t g and t o pick the grouping and the sort", async () => {
  const unread = `${rowOf(pane.idle)} .unread`;
  // Earlier tests may leave an agent unread: its runner marks it read.
  await session.reportAgent(pane.idle, "omp", "idle");
  await select(agentKey(pane.idle));
  await until(`!document.querySelector('${unread}')`);
  await press("S u");
  await until(`!!document.querySelector('${unread}')`);
  // The row's group header shows the tag too, with the number of unread agents.
  const group = await js<string>(
    `document.querySelector('${rowOf(pane.idle)}').dataset.group`,
  );
  await until(
    `!!document.querySelector('tr.group[data-group="${group}"] .unread')`,
  );
  await until(
    `document.getElementById("echo").textContent === "Marked ${pane.idle} unread"`,
  );

  await press("t r");
  await until(`location.search.includes("unread=only")`);
  const shown = await agentPanes();
  expect(shown).toContain(pane.idle);
  expect(shown).not.toContain(pane.blocked);
  expect(
    await js<boolean>(
      `[...document.querySelectorAll('#rows tr[data-key^="agent "]')].every((tr) => tr.querySelector(".unread"))`,
    ),
  ).toBe(true);
  await press("t r");
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
  );

  // t a turns the server's Show sub-agents on and off: the chip line shows it as a chip.
  await press("t a");
  await until(
    `document.querySelector('[data-ctl="remove-sub-agents"]') !== null`,
  );
  await press("t a");
  await until(
    `document.querySelector('[data-ctl="remove-sub-agents"]') === null`,
  );

  // Compact rows keep their keys, links, and the unread mark.
  await press("t c");
  await until(
    `document.querySelectorAll('#rows tr.agent.compact').length === 4`,
  );
  expect(
    await js<boolean>(
      `document.querySelector('${rowOf(pane.idle)}').matches(".unread") && !document.querySelector('${rowOf(pane.blocked)}').matches(".unread")`,
    ),
  ).toBe(true);
  await press("n");
  expect(
    await js<boolean>(
      `!!document.querySelector(".selected")?.matches("tr.compact")`,
    ),
  ).toBe(true);
  expect(
    await js<number>(
      `document.querySelector('${rowOf(pane.blocked)} .line').getBoundingClientRect().height`,
    ),
  ).toBeLessThan(30);
  // A workspace heading stays one line, without this machine's name, and
  // with a count per status.
  const header = `#rows tr.group[data-group="${await js<string>(`document.querySelector('${rowOf(pane.blocked)}').dataset.group`)}"]`;
  expect(
    await js<string>(
      `document.querySelector('${header} .group-toggle').textContent`,
    ),
  ).not.toContain(" · ");
  expect(
    await js<number>(
      `document.querySelectorAll('${header} .counts .count').length`,
    ),
  ).toBeGreaterThan(0);
  expect(
    await js<number>(
      `document.querySelector('${header} .head').getBoundingClientRect().height`,
    ),
  ).toBeLessThan(40);
  await press("t c");
  await until(`!document.querySelector("#rows tr.compact")`);

  // t g picks the grouping in the palette, with the current one checked.
  await press("t g");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => (li.ariaChecked === "true" ? "✓ " : "") + li.textContent)`,
    ),
  ).toEqual(["✓ Workspace", "Swarm", "Status", "Machine", "None"]);
  await type("sta");
  await press("RET");
  await until(`location.search.includes("group=status")`);
  expect(await isOpen("palette")).toBe(false);
  await press("t g");
  await type("work");
  await press("RET");
  await until(`!location.search.includes("group=")`);
  // G toggles between workspace grouping and ungrouped (none), and from another grouping goes to workspace.
  await press("G");
  await until(`location.search.includes("group=none")`);
  await until(`document.querySelectorAll("#rows tr.group").length === 0`);
  await press("G");
  await until(`!location.search.includes("group=")`);
  await until(`document.querySelectorAll("#rows tr.group").length > 0`);
  await press("t g");
  await type("sta");
  await press("RET");
  await until(`location.search.includes("group=status")`);
  await press("G");
  await until(`!location.search.includes("group=")`);
  await until(`document.querySelectorAll("#rows tr.group").length > 0`);
  // t o picks the sort order the same way.
  await press("t o");
  expect(await text("#palette-list li[aria-checked=true]")).toBe(
    "Newest activity first",
  );
  await type("workspace order");
  await press("RET");
  await until(`location.search.includes("sort=workspace-order")`);
  await press("t o");
  await type("newest");
  await press("RET");
  await until(`!location.search.includes("sort=")`);
});

/** Opens the overview again in this tab, after `script` runs on a page without it. */
const reopen = async (script = "") => {
  const detour = new URL("/not-a-page", base).href;
  await cdp("Page.navigate", { url: detour });
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`${script};0`);
  await cdp("Page.navigate", { url: base });
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
  );
};

test("C-u h remembers a hide across reloads, h expires and H hides indefinitely", async () => {
  const row = `document.querySelector('${rowOf(pane.closable)}')`;
  const hidden = async (span: string) => {
    await until(
      `document.getElementById("echo").textContent === "Hidden agent ${span}"`,
    );
    await until(`!${row}`);
  };
  await select(agentKey(pane.closable));
  await press("C-u h");
  expect(
    await js<string>('document.getElementById("palette-input").value'),
  ).toBe("24h");
  await type("1s");
  await press("RET");
  await hidden("for 1s");
  await until(`!!${row}`);

  await reopen();
  await js(`${row}.click()`);
  await press("h");
  await hidden("for 1s");
  await until(`!!${row}`);

  await reopen();
  await js(`${row}.click()`);
  await press("H");
  await hidden("indefinitely");
  await press("M-x");
  await type("unsilence all");
  await press("RET");
  await until(`!!${row}`);
}, 15000);

test("S d sets an agent's status, S s on a workspace header silences its agents, t h shows them, and Unsilence all brings them back", async () => {
  await select(agentKey(pane.closable));
  await press("S d");
  await until(`!!document.querySelector('${rowOf(pane.closable)} .s-done')`);
  await until(
    `document.getElementById("echo").textContent === "Status set to Done"`,
  );
  await press("u");
  await press("S s");
  await until(`!document.querySelector('${rowOf(pane.closable)}')`);
  await press("t h");
  await until(
    `!!document.querySelector('${rowOf(pane.closable)} .s-silenced')`,
  );
  // Unsilence all sets no status, so the status set by hand shows again.
  await press("M-x");
  await type("unsilence all");
  await press("RET");
  await until(`!!document.querySelector('${rowOf(pane.closable)} .s-done')`);
  expect(
    await js<boolean>(`!document.querySelector("#rows .s-silenced")`),
  ).toBe(true);
});

test("an agent's ⋯ menu silences it, and Unsilence all brings it back", async () => {
  await openMenuOf(`more local/${pane.closable}`);
  expect(await menuItems()).toEqual([
    "Prompt the agent",
    "Set the status…",
    "Silence",
    "Mark unread",
    "Keep cache warm…",
    "Communication policy…",
    "MCP servers…",
    "Close",
  ]);
  await pick("Silence");
  await until(`!document.querySelector('${rowOf(pane.closable)}')`);
  await press("M-x");
  await type("unsilence all");
  await press("RET");
  await until(`!!document.querySelector('${rowOf(pane.closable)}')`);
});

test("a workspace heading's ⋯ menu silences its agents, and Unsilence all brings them back", async () => {
  await openMenuOf("workspace-more local/backend");
  expect(await menuItems()).toEqual(["Start an agent", "Silence"]);
  await pick("Silence");
  await until(`!document.querySelector('${rowOf(pane.closable)}')`);
  await press("M-x");
  await type("unsilence all");
  await press("RET");
  await until(`!!document.querySelector('${rowOf(pane.closable)}')`);
});

test("mode line unread count includes silenced unread agents only while Silenced is enabled", async () => {
  const unreadCount = () =>
    js<number>(
      `Number(document.querySelector('[data-ctl="unread"]').textContent.match(/\\d+/)?.[0] ?? -1)`,
    );
  await session.reportAgent(pane.closable, "omp", "idle");
  await until(`!document.querySelector('${rowOf(pane.closable)} .unread')`);
  const before = await unreadCount();
  await session.prompt(pane.closable, "hello");
  await until(`!!document.querySelector('${rowOf(pane.closable)} .unread')`);
  await select(agentKey(pane.closable));
  await waitFor(
    async () => (await unreadCount()) === before + 1,
    "unread count +1",
  );
  // Silencing excludes it from the unread count while Silenced is off.
  await press("S s");
  await until(`!document.querySelector('${rowOf(pane.closable)}')`);
  await waitFor(
    async () => (await unreadCount()) === before,
    "silenced unread excluded",
  );
  // Enabling Silenced (t h) includes it in the unread count again.
  await press("t h");
  await until(
    `!!document.querySelector('${rowOf(pane.closable)} .s-silenced')`,
  );
  await waitFor(
    async () => (await unreadCount()) === before + 1,
    "silenced unread included",
  );
  // Disabling Silenced excludes it again.
  await press("t h");
  await until(`!document.querySelector('${rowOf(pane.closable)}')`);
  await waitFor(
    async () => (await unreadCount()) === before,
    "silenced unread excluded again",
  );
  // Clean up: unsilence and mark read.
  await press("M-x");
  await type("unsilence all");
  await press("RET");
  await until(`!!document.querySelector('${rowOf(pane.closable)}')`);
  await session.reportAgent(pane.closable, "omp", "idle");
  await until(`!document.querySelector('${rowOf(pane.closable)} .unread')`);
});

test("l labels an agent and a workspace, M-j shows the labels, the label chip's menu and t l filter by label, and the palette renames and removes a label", async () => {
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => ("excluded" in li.dataset ? "− " : li.ariaChecked === "true" ? "✓ " : "") + li.textContent)`,
    );
  const chips = (selector: string) =>
    js<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((chip) => chip.textContent)`,
    );
  const noChip = `!document.querySelector('[data-ctl="label"]')`;
  const labelFilter = () => text('[data-ctl="label"]');
  const echoed = () => text("#echo");
  const header = "#rows tr.group.selected";
  expect(await js<boolean>(noChip)).toBe(true);

  // An agent: a typed name makes the label, in lowercase, and the picker stays.
  await js(`document.querySelector('${rowOf(pane.idle)}').click()`);
  await press("l");
  expect(await isOpen("palette")).toBe(true);
  expect(await entries()).toEqual([]);
  await type("Urgent");
  expect(await entries()).toEqual(["Create urgent"]);
  await press("RET");
  expect(await isOpen("palette")).toBe(true);
  expect(await entries()).toEqual(["✓ urgent"]);
  await until(
    `document.querySelector('${rowOf(pane.idle)} .labels')?.textContent === ":urgent:"`,
  );
  // A name with a space is no label.
  await type("a b");
  await press("RET");
  expect(await echoed()).toContain("a label holds");
  expect(await entries()).toEqual(["✓ urgent"]);
  await press("ESC");
  expect(await isOpen("palette")).toBe(false);

  // A workspace: its header shows the label, and its agents cannot drop it.
  await press("u");
  await press("l");
  expect(await entries()).toEqual(["urgent"]);
  await type("front");
  await press("RET");
  expect(await entries()).toEqual(["✓ front", "urgent"]);
  await press("C-g");
  await until(
    `document.querySelector('${header} .label-chip')?.textContent === "front"`,
  );
  expect(await chips(`${rowOf(pane.idle)} .label-chip`)).toEqual(["urgent"]);
  expect(await chips(`${rowOf(pane.blocked)} .label-chip`)).toEqual([]);
  await js(`document.querySelector('${rowOf(pane.idle)}').click()`);
  await press("l");
  expect(await entries()).toEqual(["✓ frontfrom the workspace", "✓ urgent"]);
  await press("RET");
  expect(await echoed()).toContain("The workspace gives");
  expect(await entries()).toEqual(["✓ frontfrom the workspace", "✓ urgent"]);
  await press("ESC");

  // M-j shows them as chips: the workspace's on its heading, and the
  // agent's own on its entry.
  await press("M-j");
  const listed = await js<string[][]>(
    `[...document.querySelectorAll("#palette-list li")].map((li) => [...li.querySelectorAll(".label-chip")].map((chip) => chip.textContent))`,
  );
  expect(listed).toContainEqual(["front"]);
  expect(listed).toContainEqual(["urgent"]);
  expect(listed).not.toContainEqual(["urgent", "front"]);
  await press("C-g");

  // + filter adds the label chip and opens its menu. A click on a label
  // shows only its agents, and the URL names the filter. The menu stays.
  await openMenuOf("add-filter");
  await pick("label");
  await until(MENU_OPEN);
  expect(await labelFilter()).toBe("label:any ▾");
  expect(await menuItems()).toEqual([
    "front · 2",
    "urgent · 1",
    "No label · 2",
  ]);
  await pick("urgent");
  expect(await agentPanes()).toEqual([pane.idle]);
  expect(await js<string>("location.search")).toBe("?show=all&label=urgent");
  // A second click hides the agents with the label, and a third turns it off.
  await pick("urgent");
  expect((await agentPanes()).sort()).toEqual(
    [pane.blocked, pane.other, pane.closable].sort(),
  );
  expect(await js<string>("location.search")).toBe("?show=all&label=%21urgent");
  expect(await menuItems()).toContain("− urgent · 1");
  expect(await labelFilter()).toBe("label:−urgent ▾");
  await pick("urgent");
  expect((await agentPanes()).length).toBe(4);
  await press("C-g");
  await until(`!(${MENU_OPEN})`);
  // × removes the chip.
  await clickCtl("remove-label");
  await until(noChip);
  // t l: "No label" and the labels turn each other off.
  await press("t l");
  expect(await entries()).toEqual(["front · 2", "urgent · 1", "No label · 2"]);
  await type("no");
  await press("RET");
  expect(await isOpen("palette")).toBe(true);
  expect(await labelFilter()).toBe("label:no label ▾");
  expect((await agentPanes()).sort()).toEqual(
    [pane.other, pane.closable].sort(),
  );
  await press("ESC");
  await press("t l");
  await press("RET");
  expect(await entries()).toEqual([
    "✓ front · 2",
    "urgent · 1",
    "No label · 2",
  ]);
  // M-RET hides the agents with a label, and turns that off again.
  await type("urg");
  await press("M-RET");
  expect(await isOpen("palette")).toBe(true);
  expect(await entries()).toEqual([
    "✓ front · 2",
    "− urgent · 1",
    "No label · 2",
  ]);
  expect(await agentPanes()).toEqual([pane.blocked]);
  await type("urg");
  await press("M-RET");
  expect(await entries()).toEqual([
    "✓ front · 2",
    "urgent · 1",
    "No label · 2",
  ]);
  await press("ESC");
  expect(await labelFilter()).toBe("label:front ▾");

  // A rename changes the label everywhere, and in the filter.
  await press("M-x");
  await type("label-rename");
  await press("RET");
  expect(await entries()).toEqual(["front", "urgent"]);
  await press("RET");
  await type("fe");
  expect(await entries()).toEqual(["Rename front to fe"]);
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  await until(`location.search === "?show=all&label=fe"`);
  await press("n");
  await press("u");
  await until(
    `document.querySelector('${header} .label-chip')?.textContent === "fe"`,
  );
  expect(await labelFilter()).toBe("label:fe ▾");

  // A removal asks once more, and the filter drops the label.
  for (const label of ["fe", "urgent"]) {
    await press("M-x");
    await type("label-remove");
    await press("RET");
    await type(label);
    await press("RET");
    expect(await entries()).toEqual([
      "Keep it",
      `Remove ${label} from every agent, workspace, and note`,
    ]);
    await press("C-n");
    await press("RET");
    await until(
      `![...document.querySelectorAll("#rows .label-chip")].some((chip) => chip.textContent === "${label}")`,
    );
  }
  expect(await js<string>("location.search")).toBe("?show=all");
  expect(await js<boolean>(noChip)).toBe(true);
  expect(await chips("#rows .label-chip")).toEqual([]);
});

test("a snippet file that does not parse shows in a banner, until it is fixed", async () => {
  const dir = join(session.dir, "snippets");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "broken");
  const banners = () =>
    js<string[]>(
      `[...document.querySelectorAll(".banner")].map((b) => b.textContent)`,
    );
  writeFileSync(file, "Review $1.\n${1:open");
  await waitFor(async () => (await banners()).length === 1, "the banner");
  expect(await banners()).toEqual([
    `${file}: line 2: the default of \${1:…} has no end. The dashboard skips this snippet.`,
  ]);
  writeFileSync(file, "Review $1.");
  await waitFor(async () => (await banners()).length === 0, "no banner");
  rmSync(dir, { recursive: true });
});

// ---------------------------------------------------------------------------
// The frame (src/page/frame.ts): the overview and the closed page are its
// buffers, and a switch between them loads no document.

test("the overview and the closed page switch both ways in one document, Back and Forward step through them, and the overview's keys, selection, and listeners run once after a remount", async () => {
  await js("window.sameDocument = true");
  const frames = () =>
    dashboard?.pages.list().open.filter((p) => p.page === "frame").length;
  await waitFor(() => frames() === 1, "the frame's stream");
  const nextRowInHelp = async () => {
    await press("?");
    const count = await js<number>(
      `[...document.querySelectorAll("#help dd")].filter((dd) => dd.textContent === "Select next row").length`,
    );
    await press("ESC");
    return count;
  };
  const inHelp = await nextRowInHelp();
  // A filter goes into the address.
  await js(`document.querySelector('th[data-sort="status"]').click()`);
  await until(`location.search.includes("sort=status")`);
  const overview = await js<string>("location.search");
  await press("n n");
  const before = await selected();

  await press("M-x");
  await type("recently closed");
  await press("RET");
  await until(`location.pathname === "/closed"`);
  await until(`document.querySelector(".buffer.recently-closed")`);
  // The overview's renders end with it: the address keeps no query.
  await Bun.sleep(100);
  expect(await js<string>("location.search")).toBe("");
  expect(await js<number>(`document.querySelectorAll(".buffer").length`)).toBe(
    1,
  );
  // The panel and the dialogs went with the overview's root.
  expect(await js<boolean>(`!document.getElementById("panel")`)).toBe(true);

  // q goes back to the overview, which takes the tab's view.
  await press("q");
  await until(`location.pathname === "/"`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length > 0`);
  expect(await js<string>("location.search")).toBe(overview);
  expect(await selected()).toEqual(before);
  // Back and Forward step through both. The window holds each buffer
  // once, so the closed page is its only previous buffer.
  await js("history.back()");
  await until(`location.pathname === "/closed"`);
  await until(`document.querySelector(".buffer.recently-closed")`);
  await js("history.forward()");
  await until(`location.pathname === "/"`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length > 0`);
  expect(await js<string>("location.search")).toBe(overview);
  await js("history.back()");
  await until(`location.pathname === "/closed"`);
  await js("history.forward()");
  await until(`location.pathname === "/"`);
  await until(`document.querySelectorAll("#rows tr[data-key]").length > 0`);
  expect(await js<boolean>("window.sameDocument")).toBe(true);
  expect(frames()).toBe(1);

  // Each key, listener, and selection runs once, as before the remounts.
  expect(await selected()).toEqual(before);
  const shown = await rows();
  await press("n");
  expect(await selected()).toEqual([shown[shown.indexOf(before[0] ?? "") + 1]]);
  expect(await nextRowInHelp()).toBe(inHelp);
  const pressed = `document.querySelector('[data-ctl="unread"]').ariaPressed`;
  await clickCtl("unread");
  await until(`${pressed} === "true"`);
  await Bun.sleep(100);
  expect(await js<string>(pressed)).toBe("true");
  await clickCtl("unread");
  await until(`${pressed} === "false"`);
  // The agent panel sits in the overview's root.
  expect(
    await js<boolean>(
      `document.querySelector(".buffer.overview").contains(document.getElementById("panel"))`,
    ),
  ).toBe(true);
});

test("a hash #workspace= selects the workspace's header, and leaves the address", async () => {
  const workspace = (await targetState()).agents.find(
    (a) => a.record.id === pane.other,
  )?.record.workspaceId;
  await load(new URL(`/#workspace=local:${workspace}`, base).href);
  await until(`document.querySelector("#rows tr.selected")`);
  const shown = await rows();
  const header = shown
    .slice(0, shown.indexOf(agentKey(pane.other)))
    .findLast((key) => key.startsWith("group "));
  expect(await selected()).toEqual([header]);
  expect(await js<string>("location.hash")).toBe("");
});

test("two windows on the overview each keep their own filters, folds, search, selected row, scroll, and agent panel", async () => {
  const other = await splitWindow();
  try {
    const rowsIn = (id: string) =>
      js<string[]>(
        `[...${rootIn(id)}.querySelectorAll("#rows tr[data-key]")].map((tr) => tr.dataset.key)`,
      );
    const selectedIn = (id: string) =>
      js<string[]>(
        `[...${rootIn(id)}.querySelectorAll("#rows tr.selected")].map((tr) => tr.dataset.key)`,
      );
    const inWindow = <T>(id: string, expression: string) =>
      js<T>(`((root) => ${expression})(${rootIn(id)})`);
    /** Selects a row of the active window, `id`, with n or p. */
    async function selectIn(id: string, key: string) {
      for (let i = 0; i < 8; i++) {
        const rows = await rowsIn(id);
        const at = rows.indexOf((await selectedIn(id))[0] ?? "");
        if (rows[at] === key) return;
        await press(at > rows.indexOf(key) ? "p" : "n");
      }
      throw new Error(`no ${key} selected in window ${id}`);
    }
    await until(
      `${rootIn(other)}.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
    );
    expect(await rowsIn(other)).toEqual(await rowsIn("1"));

    // Each window selects its own row.
    await selectIn("1", agentKey(pane.idle));
    await press("C-x o");
    await selectIn(other, agentKey(pane.other));
    expect(await selectedIn("1")).toEqual([agentKey(pane.idle)]);

    // A fold in one window leaves the other's rows and selection. TAB
    // folds a group on its header.
    await press("u");
    await press("TAB");
    await until(`!${rootIn(other)}.querySelector('${rowOf(pane.other)}')`);
    expect(await rowsIn("1")).toContain(agentKey(pane.other));
    expect(await selectedIn("1")).toEqual([agentKey(pane.idle)]);
    const header = (await selectedIn(other))[0] ?? "";
    expect(header).toStartWith("group ");
    await press("TAB");
    await until(`!!${rootIn(other)}.querySelector('${rowOf(pane.other)}')`);

    // So do a filter and the search, which each window's own box shows.
    const unread = (id: string) =>
      inWindow<string>(
        id,
        `root.querySelector('[data-ctl="unread"]').ariaPressed`,
      );
    const searched = (id: string) =>
      inWindow<string>(id, `root.querySelector("#q").value`);
    await press("t r");
    await waitFor(async () => (await unread(other)) === "true", "the filter");
    expect(await unread("1")).toBe("false");
    await press("t r");
    await waitFor(async () => (await unread(other)) === "false", "no filter");
    await press("/");
    await type("n");
    await waitFor(async () => (await searched(other)) === "n", "the search");
    expect(await searched("1")).toBe("");
    await press("ESC");
    await press("ESC");
    await waitFor(async () => (await searched(other)) === "", "no search");

    // Each window keeps its own scroll while it renders.
    for (const id of ["1", other])
      await inWindow(
        id,
        `root.querySelector("main").style.paddingBottom = "2000px"`,
      );
    await inWindow(other, "root.scrollTop = 500");
    await press("t r");
    await press("t r");
    await waitFor(async () => (await unread(other)) === "false", "no filter");
    expect(await inWindow<number>("1", "root.scrollTop")).toBeLessThan(500);
    expect(await inWindow<number>(other, "root.scrollTop")).toBe(500);
    for (const id of ["1", other])
      await inWindow(
        id,
        `(root.querySelector("main").style.paddingBottom = "", root.scrollTop = 0)`,
      );
    await press("C-x o");

    // Each window's agent panel works on its own window's row.
    const panelTitle = (id: string) =>
      inWindow<string>(id, `root.querySelector("#panel-title").textContent`);
    const panelOpen = (id: string) =>
      inWindow<boolean>(id, `root.querySelector("#panel").open`);
    await press("C-RET");
    await waitFor(() => panelOpen("1"), "window 1's panel");
    expect(await panelTitle("1")).toContain(` · ${pane.idle}`);
    expect(await panelOpen(other)).toBe(false);
    await press("C-x o");
    await selectIn(other, agentKey(pane.other));
    await press("C-RET");
    await waitFor(() => panelOpen(other), "the other window's panel");
    expect(await panelTitle(other)).toContain(` · ${pane.other}`);
    expect(await panelTitle("1")).toContain(` · ${pane.idle}`);
    await type("to other");
    await press("C-c C-c");
    await waitFor(
      async () => (await screen(pane.other)).includes("got: to other"),
      "the other window's prompt",
    );
    await press("C-x o");
    await press("s-n");
    await waitFor(
      () =>
        inWindow<boolean>(
          "1",
          `root.querySelector("#panel").contains(document.activeElement)`,
        ),
      "window 1's prompt box",
    );
    await type("to idle");
    await press("C-c C-c");
    await waitFor(
      async () => (await screen(pane.idle)).includes("got: to idle"),
      "window 1's prompt",
    );
    expect(await screen(pane.other)).not.toContain("to idle");
    expect(await screen(pane.idle)).not.toContain("to other");

    // A split's new window starts without the open panel.
    await press("s-p");
    const third = await splitWindow(true);
    expect(await panelOpen("1")).toBe(true);
    expect(await panelOpen(third)).toBe(false);
  } finally {
    await js("sessionStorage.clear()");
    await load(base);
  }
});

// Only asks: a confirmed cleanup would prompt the stand-in and call Codex.
test("ama live eval page/<id> runs a module against the live object of the overview, the conversation page, and the closed page", async () => {
  if (!dashboard) throw new Error("no dashboard");
  const port = dashboard.url.port;
  const stop = await serveEval(
    serverSocket(process.env, port),
    dashboard,
    process.env,
  );
  const file = join(session.dir, "page-probe.ts");
  // A page's module imports nothing but types.
  await Bun.write(
    file,
    "import type { OpenPage } from './nowhere.ts';\nexport default (live: object) => ({ path: location.pathname, names: Object.keys(live) });\n",
  );
  try {
    for (const [path, page, names] of [
      // The frame serves the overview, the conversation, and the closed page
      // as its buffers.
      ["/", "frame", ["view", "settings", "targets"]],
      [
        `/agents/local/${pane.idle}`,
        "frame",
        [
          ...["machine", "pane", "closed", "subagentId", "session"],
          ...["agentMessage", "closedEntry", "entries"],
        ],
      ],
      ["/closed", "frame", ["entries", "machines", "filters"]],
    ] as const) {
      const since = Date.now();
      await load(new URL(path, base).href);
      // The newest page of its kind, since the page before may still list.
      let id = "";
      await waitFor(async () => {
        const { open } = (await (
          await fetch(new URL("api/pages", base))
        ).json()) as { open: OpenPage[] };
        id =
          open.findLast((p) => p.page === page && p.since >= since)?.id ?? "";
        return id !== "";
      }, `the open ${page} page`);
      const lines: string[] = [];
      const code = await evalCommand(
        `page/${id}`,
        file,
        { unit: "", url: base },
        process.env,
        (line) => lines.push(line),
      );
      expect(code, lines.join("\n")).toBe(0);
      expect(JSON.parse(lines.join("\n"))).toEqual({ path, names });
    }
  } finally {
    stop();
    await load(base);
  }
});

test("restart-all restarts the agents that offer Restart, and asks first when one of them works", async () => {
  if (!dashboard) throw new Error("no dashboard");
  const { store } = dashboard;
  const agentOf = async (id: string) => {
    const agent = (await targetState()).agents.find((a) => a.record.id === id);
    if (!agent) throw new Error(`no agent ${id}`);
    return agent;
  };
  const pid = async (id: string) => (await agentOf(id)).record.runner.run?.pid;
  const offer = async (id: string, reason: string | null) =>
    store.offerRestart("local", (await agentOf(id)).record, reason);
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    );
  await session.reportAgent(pane.other, "omp", "working");
  await until(`!!document.querySelector('${rowOf(pane.other)} .s-working')`);
  const [idleBefore, otherBefore] = [
    await pid(pane.idle),
    await pid(pane.other),
  ];
  try {
    await offer(pane.idle, "Test needs a Restart.");
    await offer(pane.other, "Test needs a Restart.");
    await until(
      `document.querySelectorAll('#rows [data-act="restart"]').length === 2`,
    );
    await press("M-x");
    await type("agent-restart-all");
    await press("RET");
    await until(
      `document.getElementById("palette-input").placeholder.startsWith("1 of the 2 agents")`,
    );
    const shown = await entries();
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain("Restart all 2, also the working ones");
    expect(shown[0]).toContain(`cuts the turns of ${pane.other}`);
    expect(shown[1]).toContain("Restart only the 1 that do not work");
    await press("C-n");
    await press("RET");
    await until(
      `document.getElementById("echo").textContent === "Restarted 1 agent"`,
    );
    await waitFor(
      async () => (await pid(pane.idle)) !== idleBefore,
      "the idle agent's new runner",
    );
    expect(await pid(pane.other)).toBe(otherBefore);
  } finally {
    await offer(pane.other, null);
    await session.reportAgent(pane.other, "omp", "idle");
  }
});

test("config.yaml's overview.show-cache starts the prompt cache's pill on idle agents, t C switches it in the window, which keeps that across a reload, and M-x checks view-toggle-cache while it is on", async () => {
  // A turn gives the record its last model call, from an hour's cache
  // (src/runner/fake.ts).
  await session.reportAgent(pane.other, "omp", "working");
  await session.reportAgent(pane.other, "omp", "idle");
  const pill = `document.querySelector('${rowOf(pane.other)} td.when .cache-pill')`;
  const checked = async () => {
    await press("M-x");
    await type("view-toggle-cache");
    const mark = await js<string | null>(
      `[...document.querySelectorAll('#palette-list li[role="option"]')].find((li) => li.textContent.includes("view-toggle-cache"))?.getAttribute("aria-checked") ?? null`,
    );
    await press("C-g");
    return mark;
  };
  const saved = `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}")`;

  // On by default.
  await until(`${pill}?.textContent === "cache 60m"`);
  expect(await js<string>(`${pill}.title`)).toMatch(
    /^Prompt cache warm until \d\d:\d\d\. Click or press W to keep warm$/,
  );
  // The blocked agent's turn made no call yet.
  expect(
    await js<boolean>(
      `!document.querySelector('${rowOf(pane.blocked)} .cache-pill')`,
    ),
  ).toBe(true);
  // The compact line keeps it before the age.
  await press("t c");
  await until(
    `document.querySelector('${rowOf(pane.other)} .line .age .cache-pill')?.textContent === "cache 60m"`,
  );
  await press("t c");
  expect(await checked()).toBe("true");
  await press("t C");
  await until(`!document.querySelector(".cache-pill")`);
  expect(await checked()).toBe("false");
  // localStorage keeps no switch: the window's memory does.
  expect(await js<unknown>(`${saved}.showCache ?? null`)).toBe(null);
  await reopen();
  expect(await checked()).toBe("false");
  expect(await js<boolean>(`!document.querySelector(".cache-pill")`)).toBe(
    true,
  );

  // With show-cache: false, a new tab starts without the pill, also over a
  // switch that an older page saved in localStorage.
  await Bun.write(
    CONFIG_FILE,
    `${AGENT_COMMANDS}overview: {show-cache: false}\n`,
  );
  try {
    await until(`${saved}.overview?.showCache === false`);
    await reopen(
      `sessionStorage.clear(); localStorage.setItem("herdr-dashboard-view", JSON.stringify({ ...${saved}, showCache: true }))`,
    );
    expect(await checked()).toBe("false");
    expect(await js<boolean>(`!document.querySelector(".cache-pill")`)).toBe(
      true,
    );
    await press("t C");
    await until(`${pill}?.textContent === "cache 60m"`);
  } finally {
    await Bun.write(CONFIG_FILE, AGENT_COMMANDS);
  }
});

test("non-compact rows show agent age, compact rows do not", async () => {
  const created = await js<{ text: string; title: string }[]>(
    `[...document.querySelectorAll('#rows tr.agent td.when .meta.created')].map((el) => ({ text: el.textContent, title: el.getAttribute("title") ?? "" }))`,
  );
  expect(created).toHaveLength(4);
  for (const item of created) {
    expect(item.text).toMatch(/^age (<1 min|\d+ (min|h|d))$/);
    expect(item.title).toMatch(/^Created /);
  }
  // Compact mode leaves out the agent age.
  await press("t");
  await press("c");
  await until(
    `document.querySelectorAll('#rows tr.agent.compact').length === 4`,
  );
  expect(
    await js<number>(
      `document.querySelectorAll('#rows tr.agent .meta.created').length`,
    ),
  ).toBe(0);
  await press("t");
  await press("c");
  await until(
    `document.querySelectorAll('#rows tr.agent:not(.compact)').length === 4`,
  );
});

test("k, C-u k, and K on a workspace header ask before acting on all its agents, and n cancels", async () => {
  const header = (await rows()).find(
    (k) => k === "group workspace local backend",
  );
  expect(header).toBe("group workspace local backend");
  await select("group workspace local backend");

  // k asks to close all agents in the workspace, listing them.
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe('Close all 2 agents in "backend"?');
  expect(await text("#close-confirm")).toBe("Close");
  const list = await js<string[]>(
    `[...document.querySelectorAll("#close-list li")].map((li) => li.textContent)`,
  );
  expect(list).toHaveLength(2);
  expect(list.join(" ")).toContain(pane.other);
  expect(list.join(" ")).toContain(pane.closable);
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);

  // C-u k asks to close and forget all agents in the workspace.
  await press("C-u");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe(
    'Close and forget all 2 agents in "backend"?',
  );
  expect(await text("#close-confirm")).toBe("Close and forget");
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);

  // K asks to clean up and close all agents in the workspace.
  await press("K");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe(
    'Clean up and close all 2 agents in "backend"?',
  );
  expect(await text("#close-confirm")).toBe("Clean up and close");
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
});

test("k on a workspace header closes all agents in the workspace when confirmed", async () => {
  await session.workspace("temp-close", "temp-close", "/tmp");
  await session.agent("temp-a", "temp-close", { folder: "/tmp" });
  await session.agent("temp-b", "temp-close", { folder: "/tmp" });
  try {
    await until(
      `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 6`,
    );
    await select("group workspace local temp-close");
    await press("k");
    await until(`document.getElementById("close-dialog").open`);
    expect(await text("#close-title")).toBe(
      'Close all 2 agents in "temp-close"?',
    );
    await press("y");
    await waitFor(
      () =>
        js<boolean>(
          `!document.querySelector('${rowOf("temp-a")}') && !document.querySelector('${rowOf("temp-b")}')`,
        ),
      "both workspace agents to leave the page",
    );
    await until(
      `document.querySelectorAll('#rows tr[data-key^="agent "]').length === 4`,
    );
  } finally {
    await session.ama(["agent", "close", "--forget", "temp-a"]).catch(() => {});
    await session.ama(["agent", "close", "--forget", "temp-b"]).catch(() => {});
  }
});

test("K asks before it cleans up and closes an agent, and n cancels", async () => {
  await select(agentKey(pane.closable));
  await press("K");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Clean up and close this agent?");
  expect(await text("#close-confirm")).toBe("Clean up and close");
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
});

test("C-u k asks before it closes and forgets an agent, and n cancels", async () => {
  await select(agentKey(pane.closable));
  await press("C-u");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Close and forget this agent?");
  expect(await text("#close-confirm")).toBe("Close and forget");
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
});

test("prefix arguments repeat self-insert, edits, kills, moves, multi-cursor, palette, and modal text while keeping one-shot actions safe", async () => {
  const box = `document.querySelector("${PROMPT}")`;
  const value = () => js<string>(`${box}.value`);
  const cursor = () => js<number>(`${box}.selectionStart`);
  const write = (content: string) =>
    js(
      `${box}.select(); document.execCommand("insertText", false, ${JSON.stringify(content)})`,
    );

  // Counted list navigation on the overview: C-2 n steps 2 rows, C-u - 2 n steps 2 rows back.
  const allRows = await js<string[]>(
    `[...document.querySelectorAll("#rows tr[data-key]")].map((r) => r.dataset.key)`,
  );
  await press("M-<");
  expect(await selected()).toEqual([allRows[0]]);
  await press("C-2 n");
  expect(await selected()).toEqual([allRows[2]]);
  await press("C-u - 2 n");
  expect(await selected()).toEqual([allRows[0]]);
  const idleIdx = allRows.indexOf(agentKey(pane.idle));
  for (let i = 0; i < idleIdx; i++) await press("n");
  expect(await selected()).toEqual([agentKey(pane.idle)]);

  // Open the agent panel and test text insertion, termination, dashes, zero, negative, and limit.
  await press("C-RET");
  await write("");
  await press("C-3 x");
  expect(await value()).toBe("xxx");
  // C-u after digits terminates reading so C-3 C-u 5 inserts "555".
  await press("C-3 C-u 5");
  expect(await value()).toBe("xxx555");
  // Plain '-' after digits ends reading and inserts "---".
  await press("C-3 -");
  expect(await value()).toBe("xxx555---");
  // Zero inserts nothing and leaves selection intact.
  await js(`${box}.setSelectionRange(0, 3)`);
  await press("C-u 0 z");
  expect(await value()).toBe("xxx555---");
  // Negative count rejects insertion with an echo message and changes nothing.
  await press("M-- z");
  expect(await value()).toBe("xxx555---");
  expect(await text("#echo")).toContain("nonnegative");
  // Exceeding MAX_PREFIX_COUNT rejects before changing anything.
  await press("C-1 0 0 1 z");
  expect(await value()).toBe("xxx555---");
  expect(await text("#echo")).toContain("1000");

  // Counted movement (C-f, arrow →, negative C-f) and counted delete/backspace.
  await write("abcdefg");
  await js(`${box}.setSelectionRange(0, 0)`);
  await press("C-3 C-f");
  expect(await cursor()).toBe(3);
  await press("C-2 <right>");
  expect(await cursor()).toBe(5);
  await press("C-u - 2 C-f");
  expect(await cursor()).toBe(3);
  await press("C-2 C-d");
  expect(await value()).toBe("abcfg");
  await press("C-2 Backspace");
  expect(await value()).toBe("afg");

  // Single-range kills: C-3 C-k kills 3 lines as one kill; C-0 C-k kills back to BOL; C-2 M-d kills 2 words.
  await write("l1\nl2\nl3\nl4");
  await js(`${box}.setSelectionRange(0, 0)`);
  await press("C-3 C-k");
  expect(await value()).toBe("l4");
  await press("C-y");
  await until(`${box}.value === "l1\\nl2\\nl3\\nl4"`);
  await js(`${box}.setSelectionRange(2, 2)`);
  await press("C-u 0 C-k");
  expect(await value()).toBe("\nl2\nl3\nl4");
  await write("one two three four");
  await js(`${box}.setSelectionRange(0, 0)`);
  await press("C-2 M-d");
  expect(await value()).toBe(" three four");

  // Counted open-line (C-2 C-o) and explicit counted newline (C-2 C-j).
  await write("ab");
  await js(`${box}.setSelectionRange(1, 1)`);
  await press("C-2 C-o");
  expect(await value()).toBe("a\n\nb");
  expect(await cursor()).toBe(1);
  await write("ab");
  await js(`${box}.setSelectionRange(1, 1)`);
  await press("S-SPC");
  expect(await value()).toBe("a b");
  expect(await cursor()).toBe(1);
  await write("- item");
  await js(`${box}.setSelectionRange(6, 6)`);
  await press("C-2 C-j");
  expect(await value()).toBe("- item\n\n");

  // Multiple cursors: C-2 C-M-n adds 2 cursors, then C-2 ! inserts "!!" at each cursor.
  await write("a\nb\nc");
  await js(`${box}.setSelectionRange(1, 1)`);
  await press("C-2 C-M-n");
  await press("C-2 !");
  expect(await value()).toBe("a!!\nb!!\nc!!");
  await press("C-g");

  // Palette forwarding (C-3 M-x) and modal editing prefix (C-3 x inside palette search box).
  await write("abcdef");
  await js(`${box}.setSelectionRange(0, 0)`);
  await press("C-3 M-x");
  await until(`document.getElementById("palette").open`);
  await press("C-3 z");
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("zzz");
  await press("C-3 Backspace");
  await type("Move forward one character");
  await press("RET");
  expect(await cursor()).toBe(3);

  // Clean up box and close panel.
  await write("");
  await press("ESC");

  // Safety: C-3 k opens one close-and-forget dialog, and C-u z in list echoes undefined.
  await press("C-3 k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Close and forget this agent?");
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
  await press("C-u z");
  expect(await text("#echo")).toBe("C-u z is undefined");
});

test("M-w copies from text displays, modal dialogs, and palette input, a field's line without a selection, and C-w/C-y/M-y use the kill ring in palette and dialog inputs", async () => {
  await js(`navigator.clipboard.writeText("")`);
  await js(`localStorage.removeItem("kill-ring")`);

  // 1. Text display on the overview page: selecting DOM text and pressing M-w copies it to clipboard and kill ring.
  const overviewText = await js<string>(`(() => {
    const el = document.querySelector("#rows tr[data-key] td") ?? document.querySelector(".mode-line");
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.textContent && node.textContent.trim().length >= 3) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = document.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return String(sel);
      }
    }
    return "";
  })()`);
  expect(overviewText.length).toBeGreaterThanOrEqual(3);
  await press("M-w");
  await untilClipboard(overviewText);
  expect(await js<boolean>(`document.getSelection().isCollapsed`)).toBe(true);

  // 2. Modal dialog static text (Help): M-w copies selected text even when focus is on #help-body (not a text field).
  await press("?");
  await until(`document.getElementById("help").open`);
  const helpText = await js<string>(`(() => {
    const body = document.getElementById("help-body");
    body.focus();
    const el = body.querySelector("dd");
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return String(sel);
  })()`);
  expect(helpText.length).toBeGreaterThan(0);
  await press("M-w");
  await untilClipboard(helpText);
  await press("ESC");
  await until(`!document.getElementById("help").open`);

  // 3. Palette input (M-x): C-x h selects all, M-w copies, C-w kills, C-y yanks, M-y cycles and opens nested kill-ring picker.
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  const palVal = () =>
    js<string>(`document.getElementById("palette-input").value`);
  await type("alpha beta");
  expect(await palVal()).toBe("alpha beta");
  // Select all with C-x h (not swallowed by mark-all-entries on non-acting M-x) and copy with M-w.
  await press("C-x h");
  await press("M-w");
  await untilClipboard("alpha beta");
  expect(await isOpen("palette")).toBe(true);
  // Select "beta" and kill with C-w.
  await js(`document.getElementById("palette-input").setSelectionRange(6, 10)`);
  await press("C-w");
  expect(await palVal()).toBe("alpha ");
  await untilClipboard("beta");
  // Yank with C-y, then cycle with M-y through the kill ring in place.
  await press("C-y");
  await until(
    `document.getElementById("palette-input").value === "alpha beta"`,
  );
  await press("M-y");
  await until(
    `document.getElementById("palette-input").value === "alpha alpha beta"`,
  );
  await press("M-y");
  await until(
    `document.getElementById("palette-input").value === ${JSON.stringify(`alpha ${helpText}`)}`,
  );
  // Moving in the palette resets consecutive yank; M-y now opens the nested kill-ring picker inside the palette.
  await press("C-x h Backspace");
  await type("pick:");
  await press("M-y");
  await until(
    `document.getElementById("palette-input").placeholder === "Yank from the kill ring"`,
  );
  // Cancelling the sub-picker with C-g restores the parent M-x palette and its typed text.
  await press("C-g");
  await until(`document.getElementById("palette-input").placeholder === "M-x"`);
  expect(await palVal()).toBe("pick:");
  // Opening the sub-picker again and picking a kill inserts it into the restored M-x input.
  await press("M-y");
  await until(
    `document.getElementById("palette-input").placeholder === "Yank from the kill ring"`,
  );
  await type("alpha beta");
  await press("RET");
  await until(`document.getElementById("palette-input").placeholder === "M-x"`);
  await until(
    `document.getElementById("palette-input").value === "pick:alpha beta"`,
  );
  await press("ESC");
  await until(`!document.getElementById("palette").open`);

  // 4. Another modal dialog (Start dialog): M-y stacks paletteDialog above startDialog and inserts back into the input.
  await press("a");
  await until(`document.getElementById("start-dialog").open`);
  await js(`(() => {
    const f = document.getElementById("start-tab");
    f.value = "  ws:";
    f.focus();
    f.setSelectionRange(5, 5);
  })()`);
  // Without a selection, M-w copies the field's line from its first
  // character that is no space, and the cursor stays.
  await press("M-w");
  await untilClipboard("ws:");
  expect(
    await js<number>(`document.getElementById("start-tab").selectionStart`),
  ).toBe(5);
  await js(`(() => {
    const f = document.getElementById("start-tab");
    f.value = "ws:";
    f.setSelectionRange(3, 3);
  })()`);
  await press("M-y");
  await until(`document.getElementById("palette").open`);
  await type("beta");
  await press("RET");
  await until(`!document.getElementById("palette").open`);
  await until(
    `document.getElementById("start-tab").value === "ws:beta" || document.getElementById("start-tab").value === "ws:alpha beta"`,
  );
  await press("C-g");
  await until(`!document.getElementById("start-dialog").open`);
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
