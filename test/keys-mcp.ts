// Browser check of the MCP dialogs (src/page/mcp-dialog.ts) from end to
// end: a fake agent as a real unit, the dashboard's MCP routes, and the
// page. Run it with `just keys ./test/keys-mcp.ts`.
//
// The fake agent names three MCP servers in AMA_FAKE_MCP (src/runner/
// fake.ts): docs needs a sign-in, broken failed, and search is connected
// with two tools. The server takes a fake agent for Codex, and its
// stand-in of `ama mcp` (testMcpBackend) writes the harnesses' config
// files under the session's mcp-home, which the check reads. A change of
// the agent's config reloads its servers, which connects broken again, so
// the badge drops from two issues to one, and the sign-in of docs, which
// the fake ends by itself, drops the last. The global dialog's sign-in
// runs the stand-in's bridge, which takes a pasted callback. It stops only
// its own units. The checks run in order, each on the state that the one
// before it left, so run the whole file.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  isOpen,
  js,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeProfile, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys-mcp");
setDefaultTimeout(CHECK_MS);

const HOME = join(session.dir, "mcp-home");
const CODEX = join(HOME, ".codex", "config.toml");
const CLAUDE = join(HOME, ".claude.json");
const PI = join(HOME, ".pi", "agent", "mcp.json");
const AGY = join(HOME, ".gemini", "config", "mcp_config.json");
const read = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8") : "";
/** The servers of a JSON config, as the harness keeps them under mcpServers. */
const jsonServers = (file: string): Record<string, Record<string, unknown>> =>
  existsSync(file) ? (JSON.parse(read(file)).mcpServers ?? {}) : {};

const SERVERS = [
  {
    name: "docs",
    status: "needs-auth",
    authStatus: "not-logged-in",
    // Long enough for the check to see the sign-in's link.
    loginMs: 2_500,
  },
  { name: "broken", status: "failed", error: "spawn docs-mcp ENOENT" },
  {
    name: "search",
    status: "connected",
    serverInfo: { name: "search-mcp", version: "1.2.0" },
    tools: [
      { name: "query", description: "Search the docs", readOnly: true },
      { name: "drop_index", destructive: true },
    ],
  },
];

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let overview = "";
let conversation = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("mcp", "mcp");
  await session.ama(
    [
      "agent",
      "start",
      "--id",
      "tooler",
      "--name",
      "tooler",
      "--profile",
      "-",
      "--folder",
      session.dir,
      "--workspace",
      workspace,
    ],
    JSON.stringify({
      ...fakeProfile(),
      env: { AMA_FAKE_MCP: JSON.stringify(SERVERS) },
    }),
  );
  dashboard = await startTestDashboard(session);
  overview = dashboard.url.href;
  conversation = new URL("agents/local/tooler", dashboard.url).href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

// ---------------------------------------------------------------------------
// The dialog

const DIALOG = `document.getElementById("mcp-dialog")`;
/** The card of a server, by the name of its heading, as a JS expression. */
const card = (name: string) =>
  `[...${DIALOG}.querySelectorAll(".mcp-server")].find((c) => c.querySelector(".mcp-name").textContent === ${JSON.stringify(name)})`;
/** The global dialog's row of a server, as a JS expression. */
const row = (name: string) =>
  `[...${DIALOG}.querySelectorAll(".mcp-row")].find((r) => r.querySelector(":scope > .mcp-line .mcp-name").textContent === ${JSON.stringify(name)})`;
/** The texts of the action buttons of the card that `scope` names. */
const buttonsIn = (scope: string) =>
  js<string[]>(
    `[...${scope}.querySelectorAll(".mcp-actions > button")].map((b) => b.textContent)`,
  );
/** Clicks the button of `scope` whose text is `label`. */
const click = (scope: string, label: string) =>
  js(
    `[...${scope}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`,
  );
const message = () => text("#mcp-dialog .mcp-message");
const untilMessage = (words: string) =>
  waitFor(
    async () => (await message())?.includes(words) ?? false,
    `the message "${words}"`,
  );
/** Sets a field of the form that shows, by its name, as typing does. */
const fill = (name: string, value: string) =>
  js(`(() => {
    const field = ${DIALOG}.querySelector("form.mcp-form [name=${name}]");
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  })()`);
/** Ticks the box of `harness` in the dialog's checks that `scope` holds. */
const tick = (scope: string, harness: string) =>
  js(`${scope}.querySelector('.mcp-checks input[value="${harness}"]').click()`);
/** The status chip of a server's card. */
const chip = (name: string) =>
  js<string>(`${card(name)}?.querySelector(".mcp-chip").textContent ?? ""`);
const untilChip = (name: string, status: string) =>
  waitFor(async () => (await chip(name)) === status, `${name} ${status}`);
/**
 * Whether the dialog fits the window, and its parts fit it. A dialog sits
 * in the top layer, so the page's own width does not show it.
 */
const dialogFits = () =>
  js<boolean>(`(() => {
    const d = ${DIALOG};
    const box = d.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && [d, ...d.querySelectorAll(".mcp-body, .mcp-server, .mcp-row, form")].every(
      (el) => el.scrollWidth <= el.clientWidth + 1,
    );
  })()`);

/** Whether the conversation page's MCP segment shows, its words after "MCP", its title, and its kind. */
const segment = () =>
  js<{ hidden: boolean; detail: string; title: string; kind: string }>(`(() => {
    const mcp = document.getElementById("mcp");
    return {
      hidden: mcp.hidden,
      detail: mcp.querySelector(".mcp-detail").textContent,
      title: mcp.title,
      kind: mcp.classList.contains("failed") ? "failed" : mcp.classList.contains("needs-auth") ? "needs-auth" : "",
    };
  })()`);

/** Opens the agent's dialog from the conversation page's palette. */
async function openAgentDialog() {
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("Manage MCP servers for this");
  await press("RET");
  await until(`${DIALOG}.open`);
  await waitFor(async () => !!(await js(`!!${card("search")}`)), "the cards");
}

// ---------------------------------------------------------------------------
// The badges

test("the overview's row and agent panel show the agent's MCP issues", async () => {
  await load(overview);
  const badge = `document.querySelector('button.mcp-issues[data-act="mcp"]')`;
  await waitFor(
    async () =>
      (await js<string>(`${badge}?.textContent ?? ""`)) === "MCP: 2 issues",
    "the row's badge",
  );
  expect(await js<boolean>(`${badge}.classList.contains("failed")`)).toBe(true);

  await waitFor(async () => {
    await press("n");
    return (await selected())[0] === "agent local/tooler";
  }, "the agent's row");
  await press("C-RET");
  expect(await isOpen("panel")).toBe(true);
  await until(`!document.getElementById("panel-mcp").hidden`);
  expect(await text("#panel-mcp")).toBe("MCP: 2 issues");
  expect(
    await js<boolean>(
      `document.getElementById("panel-mcp").classList.contains("failed")`,
    ),
  ).toBe(true);
  // The panel's button opens the agent's dialog.
  await js(`document.getElementById("panel-mcp").click()`);
  await until(`${DIALOG}.open`);
  expect(await text("#mcp-title")).toBe("MCP servers · tooler");
  await press("C-g");
  await until(`!${DIALOG}.open`);
  await press("ESC");

  // The row's menu has the dialog too.
  await js(`document.querySelector('button[data-act="more"]').click()`);
  await until(`document.querySelector(".menu") !== null`);
  const item = `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.textContent.startsWith("MCP servers…"))`;
  expect(await js<boolean>(`${item}.disabled`)).toBe(false);
  await js(`${item}.click()`);
  await until(`${DIALOG}.open`);
  await press("C-g");
  await until(`!${DIALOG}.open`);
});

test("the conversation page's mode line shows the issues", async () => {
  await load(conversation);
  await waitFor(async () => !(await segment()).hidden, "the MCP segment");
  await waitFor(
    async () => (await segment()).title.startsWith("MCP: 2 issues."),
    "the segment's issues",
  );
  expect((await segment()).kind).toBe("failed");
});

// ---------------------------------------------------------------------------
// The agent's dialog

test("the agent's dialog lists the servers with their state, tools, and errors", async () => {
  await openAgentDialog();
  expect(await text("#mcp-dialog .mcp-sub")).toContain("Codex · local:");
  expect(await chip("docs")).toBe("needs auth");
  expect(await chip("broken")).toBe("failed");
  expect(await chip("search")).toBe("connected");
  expect(
    await js<string>(
      `${card("broken")}.querySelector(".mcp-error").textContent`,
    ),
  ).toBe("spawn docs-mcp ENOENT");
  // No config file of ama's holds them.
  expect(
    await js<string[]>(
      `[...${card("search")}.querySelectorAll(".mcp-line .mcp-badge")].map((b) => b.textContent)`,
    ),
  ).toEqual(["unknown", "2 tools", "read-only"]);
  expect(await buttonsIn(card("docs"))).toEqual(["Sign in", "Reset auth"]);

  // The tools unfold.
  const tools = `${card("search")}.querySelector("details")`;
  expect(
    await js<string>(`${tools}.querySelector("summary").textContent`),
  ).toBe("Tools (2)");
  await js(`${tools}.querySelector("summary").click()`);
  await until(`${tools}.open`);
  expect(
    await js<string[]>(
      `[...${tools}.querySelectorAll(".mcp-tools li")].map((li) => li.textContent)`,
    ),
  ).toEqual(["queryread-onlySearch the docs", "drop_indexdestructive"]);
});

test("Add writes the server and its copy, and the reload fixes the failed one", async () => {
  await click(DIALOG, "+ Add server");
  await until(`!!${DIALOG}.querySelector("form.mcp-form")`);
  expect(
    await js<string[]>(
      `[...${DIALOG}.querySelectorAll("form.mcp-form [name=scope] option")].map((o) => o.value)`,
    ),
  ).toEqual(["user", "project"]);
  await fill("name", "github");
  await fill("url", "https://example.com/mcp");
  const form = `${DIALOG}.querySelector("form.mcp-form")`;
  await tick(form, "claude");
  await js(`${form}.querySelector("button[type=submit]").click()`);
  await untilMessage("Added to Codex; synced to Claude Code");
  await waitFor(
    async () => !!(await js(`!!${card("github")}`)),
    "github's card",
  );

  expect(read(CODEX)).toContain("[mcp_servers.github]");
  expect(read(CODEX)).toContain('url = "https://example.com/mcp"');
  expect(jsonServers(CLAUDE).github).toMatchObject({
    url: "https://example.com/mcp",
  });

  // The add reloaded the agent's servers, which connected broken.
  await untilChip("broken", "connected");
  await waitFor(
    async () => (await segment()).title.startsWith("MCP: 1 needs auth."),
    "the segment's one issue",
  );
  expect((await segment()).kind).toBe("needs-auth");
});

test("Disable and Enable turn the server in its config", async () => {
  expect(await buttonsIn(card("github"))).toEqual([
    "Sign in",
    "Sign out",
    "Disable",
    "Sync…",
    "Edit",
    "Remove",
  ]);
  await click(card("github"), "Disable");
  await untilMessage("Done");
  await waitFor(
    async () => (await buttonsIn(card("github"))).includes("Enable"),
    "the Enable button",
  );
  expect(read(CODEX)).toContain("enabled = false");
  expect(await chip("github")).toBe("disabled");

  await click(card("github"), "Enable");
  await waitFor(
    async () => (await buttonsIn(card("github"))).includes("Disable"),
    "the Disable button",
  );
  expect(read(CODEX)).not.toContain("enabled = false");
});

test("Edit saves the server anew, and Sync copies it to another harness", async () => {
  await click(card("github"), "Edit");
  await until(`!!${DIALOG}.querySelector("form.mcp-form")`);
  const form = `${DIALOG}.querySelector("form.mcp-form")`;
  expect(
    await js<boolean>(`${form}.querySelector("[name=name]").disabled`),
  ).toBe(true);
  expect(await js<string>(`${form}.querySelector("[name=url]").value`)).toBe(
    "https://example.com/mcp",
  );
  await fill("url", "https://example.com/mcp2");
  await js(`${form}.querySelector("button[type=submit]").click()`);
  await untilMessage("Saved in Codex");
  expect(read(CODEX)).toContain('url = "https://example.com/mcp2"');
  // The copy keeps its own.
  expect(jsonServers(CLAUDE).github?.url).toBe("https://example.com/mcp");

  await waitFor(
    async () => !!(await js(`!!${card("github")}`)),
    "github's card",
  );
  await click(card("github"), "Sync…");
  const inline = `${card("github")}.querySelector(".mcp-inline")`;
  await until(`${inline}.dataset.kind === "sync"`);
  await tick(inline, "pi");
  await click(inline, "Copy");
  await untilMessage("Copied to Pi");
  expect(jsonServers(PI).github).toMatchObject({
    url: "https://example.com/mcp2",
  });
});

test("the sign-in shows the link and ends, and the badge goes", async () => {
  await waitFor(async () => !!(await js(`!!${card("docs")}`)), "docs' card");
  await click(card("docs"), "Sign in");
  const login = `${DIALOG}.querySelector(".mcp-login")`;
  await until(`!!${login}`);
  expect(await js<string>(`${login}.querySelector("strong").textContent`)).toBe(
    "Sign in to docs (Codex)",
  );
  const link = `${login}.querySelector("a.button")`;
  await until(`!${link}.hidden`);
  expect(await js<string>(`${link}.href`)).toStartWith(
    "https://auth.example/fake-mcp/docs?login=",
  );
  expect(await js<string>(`${login}.querySelector(".mcp-url").value`)).toBe(
    await js<string>(`${link}.href`),
  );
  // Codex's own sign-in takes no pasted address.
  expect(await js<boolean>(`${login}.querySelector(".mcp-paste").hidden`)).toBe(
    true,
  );
  expect(await text("#mcp-dialog .mcp-state")).toContain(
    "Waiting for the browser's callback",
  );

  // The fake ends the sign-in by itself; the server and the page poll.
  await untilMessage("Signed in to docs. The agent reconnected it.");
  await untilChip("docs", "connected");
  await waitFor(async () => (await segment()).kind === "", "no issue");
  expect(await segment()).toMatchObject({ detail: "", kind: "" });
  expect((await segment()).title).toBe("Manage the agent's MCP servers");
});

test("Remove asks first and removes the server and its copy", async () => {
  await click(card("github"), "Remove");
  const inline = `${card("github")}.querySelector(".mcp-inline")`;
  await until(`${inline}.dataset.kind === "remove"`);
  expect(
    await js<string>(`${inline}.querySelector("strong").textContent`),
  ).toBe("Remove github from Codex (global)?");
  // Nothing goes before the confirmation.
  expect(read(CODEX)).toContain("[mcp_servers.github]");
  await tick(inline, "claude");
  await js(`${inline}.querySelector("button.danger").click()`);
  await untilMessage("Removed from Codex; also from Claude Code");
  await waitFor(async () => !(await js(`!!${card("github")}`)), "no github");
  expect(read(CODEX)).not.toContain("github");
  expect(jsonServers(CLAUDE).github).toBeUndefined();
  // Pi keeps its copy.
  expect(jsonServers(PI).github).toBeDefined();
});

test("C-g closes the dialog without passing the key to the page, and ESC closes it", async () => {
  /** Notes each keydown that reaches the window, after the page's own listeners. */
  const watch = () =>
    js(`window.leaked = [];
      window.addEventListener("keydown", (e) => window.leaked.push(e.key), { once: true });`);
  await watch();
  await press("C-g");
  await until(`!${DIALOG}.open`);
  expect(await js<string[]>("window.leaked")).toEqual([]);

  await openAgentDialog();
  // A field of the form has the focus.
  await click(DIALOG, "+ Add server");
  await until(`!!${DIALOG}.querySelector("form.mcp-form")`);
  await js(`${DIALOG}.querySelector("form.mcp-form [name=name]").focus()`);
  await press("ESC");
  await until(`!${DIALOG}.open`);
  expect(await js<string>("location.href")).toBe(conversation);
  // The closed dialog's form has gone with its next opening.
  await openAgentDialog();
  expect(await js<boolean>(`!!${DIALOG}.querySelector("form.mcp-form")`)).toBe(
    false,
  );
  await press("C-g");
  await until(`!${DIALOG}.open`);
});

// ---------------------------------------------------------------------------
// The global dialog

test("the global dialog lists the servers across the harnesses, and syncs the missing ones", async () => {
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("Manage global MCP");
  await press("RET");
  await until(`${DIALOG}.open`);
  expect(await text("#mcp-title")).toBe("Global MCP servers");
  await waitFor(async () => !!(await js(`!!${row("github")}`)), "github's row");
  const chips = () =>
    js<string[]>(
      `[...${row("github")}.querySelectorAll(":scope > .mcp-line .mcp-chip")].map((c) => c.className.replace("mcp-chip status-", "") + " " + c.textContent)`,
    );
  expect(await chips()).toEqual([
    "missing Claude Code",
    "missing Codex",
    "unknown Pi",
    "missing Antigravity",
  ]);
  await click(row("github"), "Sync to missing");
  await untilMessage("Copied to Claude Code, Codex, Antigravity");
  await waitFor(
    async () => !(await chips()).some((c) => c.startsWith("missing")),
    "no missing chip",
  );
  expect(read(CODEX)).toContain("[mcp_servers.github]");
  expect(jsonServers(CLAUDE).github).toBeDefined();
  expect(jsonServers(AGY).github).toBeDefined();
});

test("the global dialog adds a server with a copy, and removes it", async () => {
  await click(DIALOG, "+ Add global server");
  const form = `${DIALOG}.querySelector("form.mcp-form")`;
  await until(`!!${form}`);
  expect(
    await js<string>(`${form}.querySelector("[name=harness]").value`),
  ).toBe("claude");
  await fill("name", "notes");
  await fill("transport", "stdio");
  await fill("command", "npx");
  await fill("args", "-y notes-mcp");
  await tick(form, "codex");
  await js(`${form}.querySelector("button[type=submit]").click()`);
  await untilMessage("Added to Claude Code; synced to Codex");
  await waitFor(async () => !!(await js(`!!${row("notes")}`)), "notes' row");
  expect(jsonServers(CLAUDE).notes).toMatchObject({
    command: "npx",
    args: ["-y", "notes-mcp"],
  });
  expect(read(CODEX)).toContain("[mcp_servers.notes]");

  const claudeCard = `[...${row("notes")}.querySelectorAll(".mcp-server")].find((c) => c.querySelector(".mcp-name").textContent === "Claude Code")`;
  await click(claudeCard, "Remove");
  const inline = `${claudeCard}.querySelector(".mcp-inline")`;
  await until(`${inline}.dataset.kind === "remove"`);
  await tick(inline, "codex");
  await js(`${inline}.querySelector("button.danger").click()`);
  await untilMessage("Removed from Claude Code; also from Codex");
  await waitFor(async () => !(await js(`!!${row("notes")}`)), "no notes row");
  expect(jsonServers(CLAUDE).notes).toBeUndefined();
  expect(read(CODEX)).not.toContain("notes");
});

test("the global sign-in takes a pasted callback", async () => {
  const claudeCard = `[...${row("github")}.querySelectorAll(".mcp-server")].find((c) => c.querySelector(".mcp-name").textContent === "Claude Code")`;
  await click(claudeCard, "Sign in");
  const login = `${DIALOG}.querySelector(".mcp-login")`;
  await until(`!!${login} && !${login}.querySelector(".mcp-paste").hidden`);
  expect(
    await js<string>(`${login}.querySelector("a.button").href`),
  ).toStartWith("https://auth.example/authorize?");
  await js(`(() => {
    const field = ${login}.querySelector(".mcp-paste input");
    field.value = "http://127.0.0.1:47913/callback?code=ok&state=s";
    ${login}.querySelector(".mcp-paste button[type=submit]").click();
  })()`);
  await untilMessage("Signed in to github");
  await until(`!!${row("github")}`);
  await press("C-g");
  await until(`!${DIALOG}.open`);
});

test("the overview's ama menu opens the global dialog", async () => {
  await load(overview);
  await until(`!!document.querySelector('[data-ctl="app"]')`);
  await js(`document.querySelector('[data-ctl="app"]').click()`);
  const item = `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.textContent.startsWith("Global MCP servers…"))`;
  await until(`!!${item}`);
  await js(`${item}.click()`);
  await until(`${DIALOG}.open`);
  expect(await text("#mcp-title")).toBe("Global MCP servers");
  await waitFor(async () => !!(await js(`!!${row("github")}`)), "github's row");
  await press("C-g");
  await until(`!${DIALOG}.open`);
});

// ---------------------------------------------------------------------------
// Widths

test("both dialogs fit at 1280 and 390 px", async () => {
  try {
    for (const width of [1280, 390]) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await load(conversation);
      await waitFor(async () => !(await segment()).hidden, "the MCP segment");
      await openAgentDialog();
      await js(`${card("search")}.querySelector("details summary").click()`);
      expect(await dialogFits()).toBe(true);
      await click(DIALOG, "+ Add server");
      await until(`!!${DIALOG}.querySelector("form.mcp-form")`);
      expect(await dialogFits()).toBe(true);
      await press("C-g");
      await until(`!${DIALOG}.open`);

      await press("M-x");
      await until(`document.getElementById("palette").open`);
      await type("Manage global MCP");
      await press("RET");
      await until(`${DIALOG}.open`);
      await waitFor(async () => !!(await js(`!!${row("github")}`)), "the rows");
      expect(await dialogFits()).toBe(true);
      await click(DIALOG, "+ Add global server");
      await until(`!!${DIALOG}.querySelector("form.mcp-form")`);
      expect(await dialogFits()).toBe(true);
      await press("C-g");
      await until(`!${DIALOG}.open`);
    }
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("tapping or clicking the backdrop dismisses a modal dialog without clicking through", async () => {
  const mouse = async (type: string, x: number, y: number) =>
    cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  const tap = async (x: number, y: number) => {
    await cdp("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, id: 1 }],
    });
    await cdp("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  };
  const boxOf = (id: string) =>
    js<{ left: number; right: number; top: number; bottom: number }>(
      `(() => {
        const { left, right, top, bottom } = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
        return { left, right, top, bottom };
      })()`,
    );

  try {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 900,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 5,
    });
    await load(conversation);
    await waitFor(async () => !(await segment()).hidden, "the MCP segment");
    await openAgentDialog();

    const box = await boxOf("mcp-dialog");
    // A tap inside the dialog's own padding does not close it.
    await tap(Math.round(box.left + 4), Math.round(box.top + 4));
    expect(await isOpen("mcp-dialog")).toBe(true);

    // Dragging from inside the dialog onto the backdrop does not close it.
    const outsideY = Math.max(4, Math.round(box.top / 2));
    await mouse(
      "mousePressed",
      Math.round(box.left + 20),
      Math.round(box.top + 20),
    );
    await mouse("mouseMoved", Math.round(box.left + 20), outsideY);
    await mouse("mouseReleased", Math.round(box.left + 20), outsideY);
    expect(await isOpen("mcp-dialog")).toBe(true);

    // A tap on the backdrop above the dialog closes it and does not click the page underneath.
    await js(
      `window.__underClicks = 0; document.querySelector(".mode-line")?.addEventListener("click", () => { window.__underClicks++; }, { once: true });`,
    );
    await tap(Math.round((box.left + box.right) / 2), outsideY);
    await until(`!${DIALOG}.open`);
    expect(await js<number>("window.__underClicks")).toBe(0);

    // The palette closes on a backdrop tap too.
    await press("M-x");
    await until(`document.getElementById("palette").open`);
    const paletteBox = await boxOf("palette");
    await tap(
      Math.round((paletteBox.left + paletteBox.right) / 2),
      Math.min(896, Math.round((paletteBox.bottom + 900) / 2)),
    );
    await until(`!document.getElementById("palette").open`);
  } finally {
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});
