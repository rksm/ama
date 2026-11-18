import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { CleanupState } from "../ai/summary.ts";
import {
  type HerdrAgent,
  HerdrError,
  type LayoutSnapshot,
  type Target,
} from "../herdr/client.ts";
import {
  type ActionClient,
  closePlan,
  handleAgentRequest,
  handleStartRequest,
  modelArgs,
} from "./actions.ts";
import { Cleaner } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { Store, summaryKey } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const machine: Target = {
  id: "m1",
  label: "agent-1",
  session: "agent-1",
  ssh: ["ssh", "agent-1"],
};

function agent(pane_id: string, tab_id: string, session: string): HerdrAgent {
  return {
    pane_id,
    workspace_id: pane_id.split(":")[0] ?? "",
    tab_id,
    agent: "claude",
    agent_status: "idle",
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: session,
    },
    state_change_seq: 1,
  };
}

/**
 * This machine: workspace w1 with tab w1:t1 (agent w1:p1 next to shell
 * w1:p3) and tab w1:t2 (agent w1:p2 alone). Machine m1: workspace wJ with
 * one tab and one pane, agent wJ:pK.
 */
function layouts(): Record<string, LayoutSnapshot> {
  return {
    local: {
      workspaces: [{ workspace_id: "w1", label: "herdr", number: 1 }],
      tabs: [
        { tab_id: "w1:t1", workspace_id: "w1", label: "1" },
        { tab_id: "w1:t2", workspace_id: "w1", label: "review" },
      ],
      panes: [
        { pane_id: "w1:p1", tab_id: "w1:t1" },
        { pane_id: "w1:p3", tab_id: "w1:t1" },
        { pane_id: "w1:p2", tab_id: "w1:t2" },
      ],
      agents: [agent("w1:p1", "w1:t1", "s1"), agent("w1:p2", "w1:t2", "s2")],
    },
    m1: {
      workspaces: [{ workspace_id: "wJ", label: "remote", number: 1 }],
      tabs: [{ tab_id: "wJ:t1", workspace_id: "wJ", label: "1" }],
      panes: [{ pane_id: "wJ:pK", tab_id: "wJ:t1" }],
      agents: [agent("wJ:pK", "wJ:t1", "sK")],
    },
  };
}

function setup() {
  const closed = new ClosedList([]);
  const store = new Store(7, [local, machine], undefined, closed);
  // What Herdr holds now. A test changes it to play a takeover.
  const live = layouts();
  store.applySnapshot("local", layouts().local as LayoutSnapshot);
  store.applySnapshot("m1", layouts().m1 as LayoutSnapshot);

  const calls: unknown[][] = [];
  const client: ActionClient = {
    async readPane(target, pane, source) {
      calls.push(["screen", target.id, pane, source]);
      return "Allow this command? (y/n)";
    },
    async promptAgent(target, pane, text) {
      calls.push(["prompt", target.id, pane, text]);
    },
    async sendKeys(target, pane, keys) {
      calls.push(["keys", target.id, pane, keys]);
    },
    async reportSession(target, pane, agent, session) {
      calls.push(["report", target.id, pane, agent, session]);
    },
    async pasteText(target, pane, text) {
      calls.push(["paste", target.id, pane, text]);
    },
    async focusAgent(target, pane) {
      calls.push(["focus", target.id, pane]);
    },
    async revealAgent(target, pane) {
      calls.push(["reveal", target.id, pane]);
    },
    async markUnread(target, pane) {
      calls.push(["unread", target.id, pane]);
    },
    async snapshot(target) {
      return live[target.id] as LayoutSnapshot;
    },
    async closePane(target, pane) {
      calls.push(["close", target.id, pane]);
    },
    // Herdr puts a new workspace at the end here, as its setting "end" does.
    async createWorkspace(target, cwd, label) {
      calls.push(["workspace", target.id, cwd, label]);
      const workspaces = (live[target.id] as LayoutSnapshot).workspaces;
      const number = workspaces.length + 1;
      workspaces.push({ workspace_id: "w9", label: "new", number });
      return { workspace: "w9", tab: "w9:t1", pane: "w9:p1" };
    },
    async createTab(target, workspace, cwd, label) {
      calls.push(["tab", target.id, workspace, cwd, label]);
      return `${workspace}:p9`;
    },
    async renameTab(target, tab, label) {
      calls.push(["rename tab", target.id, tab, label]);
    },
    async moveWorkspace(target, workspace, index) {
      calls.push(["move", target.id, workspace, index]);
    },
    async typeLine(target, pane, line) {
      calls.push(["type", target.id, pane, line]);
    },
  };
  // What the cleanup checks answer, in order, and what happens during one.
  const checks = {
    answers: [] as CleanupState[],
    during: () => {},
  };
  const cleaner = new Cleaner(store, client, {
    readTranscript: async () => ({
      lastActivity: null,
      excerpt: "User:\n/cleanup",
      firstPrompt: null,
      context: null,
    }),
    readRecent: async () => "",
    async classifyCleanup(input) {
      calls.push(["check", input.agent.pane_id, input.text]);
      checks.during();
      return checks.answers.shift() ?? "CLEANUP_IN_PROGRESS";
    },
  });

  async function send(url: string, body?: unknown, method = "POST") {
    const [where = ""] = url.split("?");
    const [machineId = "", pane = "", action = ""] = where.split("/");
    const req = new Request(`http://127.0.0.1:4780/api/agents/${url}`, {
      method,
      headers: {
        host: "127.0.0.1:4780",
        origin: "http://127.0.0.1:4780",
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const path = { machine: machineId, pane, action };
    const targets = [local, machine];
    const res = await handleAgentRequest(
      req,
      path,
      store,
      targets,
      client,
      cleaner,
    );
    return { status: res.status, json: await res.json() };
  }

  /** Sends a start request to /api/workspaces/<url>. */
  async function start(url: string, body: unknown) {
    const [machineId = "", workspace] = url.split("/");
    const req = new Request(`http://127.0.0.1:4780/api/workspaces/${url}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const path = { machine: machineId, workspace };
    const res = await handleStartRequest(
      req,
      path,
      store,
      [local, machine],
      client,
      () => {},
    );
    return { status: res.status, json: await res.json() };
  }
  return { calls, client, cleaner, checks, send, start, store, live, closed };
}

test("a focus runs the focus hook, with the agent's session", async () => {
  const { send, store } = setup();
  const dir = mkdtempSync(join(tmpdir(), "focus-hook-"));
  const out = join(dir, "out");
  const hook = (script: string) =>
    store.setConfig(
      { ...DEFAULT_CONFIG, focusHook: ["sh", "-c", script, out] },
      null,
    );
  hook(
    `printf '%s|%s' "$HERDR_DASHBOARD_SESSION" "$HERDR_DASHBOARD_SSH_TARGET" > "$0"`,
  );
  expect((await send("agent-1/wJ:pK/focus", {})).status).toBe(200);
  expect(readFileSync(out, "utf8")).toBe("agent-1|agent-1");
  // This machine's target follows Herdr's own choice of session here.
  expect((await send("local/w1:p1/focus", {})).status).toBe(200);
  expect(readFileSync(out, "utf8")).toBe("|");

  hook("echo 'no terminal shows the session' >&2; exit 1");
  const failed = await send("local/w1:p1/focus", {});
  expect(failed).toEqual({
    status: 502,
    json: { error: "the focus hook failed: no terminal shows the session" },
  });
  rmSync(dir, { recursive: true });
});

test("read focuses only an unread agent, without the hook; unread marks only an idle one", async () => {
  const { calls, send, store } = setup();
  const dir = mkdtempSync(join(tmpdir(), "focus-hook-"));
  const out = join(dir, "out");
  store.setConfig(
    { ...DEFAULT_CONFIG, focusHook: ["sh", "-c", 'touch "$0"', out] },
    null,
  );
  const herdrSays = (agent_status: HerdrAgent["agent_status"]) => {
    const layout = layouts().local as LayoutSnapshot;
    layout.agents = layout.agents.map((a) =>
      a.pane_id === "w1:p1" ? { ...a, agent_status } : a,
    );
    store.applySnapshot("local", layout);
  };

  // A read agent needs no focus, so Herdr's view stays.
  expect((await send("local/w1:p1/read", {})).status).toBe(200);
  expect(calls).toEqual([]);
  expect((await send("local/w1:p1/unread", {})).status).toBe(200);
  expect(calls).toEqual([["unread", "local", "w1:p1"]]);

  herdrSays("done");
  expect((await send("local/w1:p1/read", {})).status).toBe(200);
  expect(calls.at(-1)).toEqual(["focus", "local", "w1:p1"]);
  expect(existsSync(out)).toBe(false);
  // An unread agent is unread already.
  expect((await send("local/w1:p1/unread", {})).status).toBe(200);
  expect(calls).toHaveLength(2);

  herdrSays("working");
  expect(await send("local/w1:p1/unread", {})).toEqual({
    status: 409,
    json: {
      error: "only an idle agent can be marked unread; this one is working",
    },
  });
  expect(calls).toHaveLength(2);
  rmSync(dir, { recursive: true });
});

test("keys, focus, and the screen reach the agent", async () => {
  const { calls, send } = setup();
  const keys = [
    "enter",
    "Esc",
    "y",
    "N",
    "1",
    "up",
    "ctrl+c",
    "shift+tab",
    "f5",
    "minus",
    "?",
  ];
  expect((await send("local/w1:p1/keys", { keys })).status).toBe(200);
  expect((await send("local/w1:p1/focus", {})).status).toBe(200);
  const screen = await send("local/w1:p1/screen", undefined, "GET");
  expect(screen.json).toEqual({ text: "Allow this command? (y/n)" });
  // Focus asks Herdr to reveal the agent; only a read uses a plain focus.
  expect(calls.map((c) => c[0])).toEqual(["keys", "reveal", "screen"]);
  expect(calls[1]).toEqual(["reveal", "local", "w1:p1"]);
  expect(calls.at(-1)).toEqual(["screen", "local", "w1:p1", "visible"]);
  await send("local/w1:p1/screen?source=recent", undefined, "GET");
  expect(calls.at(-1)?.[3]).toBe("recent");
  const bad = await send("local/w1:p1/screen?source=all", undefined, "GET");
  expect(bad.status).toBe(400);
});

test("only agents that the page lists can be reached", async () => {
  const { calls, send } = setup();
  for (const path of [
    "local/w9:p9/focus", // not an agent
    "local/claude/focus", // an agent name, which Herdr would also accept
    "m1/w1:p1/focus", // a pane of another machine
    "nope/w1:p1/focus",
    "local/w1:p1/kill",
  ]) {
    expect((await send(path, {})).status).toBe(404);
  }
  expect(calls).toEqual([]);
});

test("a start line ends with each program's own arguments for a model and an effort", () => {
  const both = { model: "opus[1m]", effort: "high" };
  expect(modelArgs("claude", both)).toBe(" --model 'opus[1m]' --effort 'high'");
  expect(modelArgs("codex", both)).toBe(
    " -m 'opus[1m]' -c model_reasoning_effort='high'",
  );
  expect(modelArgs("pi", both)).toBe(" --model 'opus[1m]' --thinking 'high'");
  expect(modelArgs("codex", { model: null, effort: "low" })).toBe(
    " -c model_reasoning_effort='low'",
  );
  expect(modelArgs("claude", { model: null, effort: null })).toBe("");
});

test("an agent starts in a new tab of a listed workspace, in its folder, with config.yaml's command line and its model and effort", async () => {
  const { calls, start, store } = setup();
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      agentCommands: { claude: "cl", codex: "cx", pi: "pi" },
      // codex keeps its own model and effort.
      agentModels: {
        ...DEFAULT_CONFIG.agentModels,
        claude: { model: "opus", effort: "high" },
      },
    },
    null,
  );
  const dir = mkdtempSync(join(tmpdir(), "new-tab-"));
  const started = await start("local/w1/agents", {
    agent: "claude",
    folder: dir,
    tabLabel: " review ",
  });
  expect(started).toEqual({
    status: 200,
    json: { workspace: "w1", pane: "w1:p9" },
  });
  // An empty name, or none, leaves Herdr's. ~ is the home folder.
  for (const tabLabel of [" ", undefined]) {
    const res = await start("local/w1/agents", {
      agent: "codex",
      folder: "~",
      tabLabel,
    });
    expect(res.status).toBe(200);
  }
  expect(calls).toEqual([
    ["tab", "local", "w1", dir, "review"],
    ["type", "local", "w1:p9", "cl --model 'opus' --effort 'high'"],
    ["tab", "local", "w1", homedir(), null],
    ["type", "local", "w1:p9", "cx"],
    ["tab", "local", "w1", homedir(), null],
    ["type", "local", "w1:p9", "cx"],
  ]);

  calls.length = 0;
  const pi = { agent: "pi", folder: dir };
  expect((await start("local/wJ/agents", pi)).status).toBe(404);
  expect((await start("nope/w1/agents", pi)).status).toBe(404);
  expect(
    (await start("local/w1/agents", { ...pi, agent: "grok" })).status,
  ).toBe(400);
  expect((await start("local/w1/agents", {})).status).toBe(400);
  for (const tabLabel of ["a\nb", 7, null, "x".repeat(101)]) {
    const res = await start("local/w1/agents", { ...pi, tabLabel });
    expect(res.status).toBe(400);
  }
  for (const labels of ["herdr", ["Herdr"], ["none"], [7]]) {
    const res = await start("local/w1/agents", { ...pi, labels });
    expect(res.status).toBe(400);
  }
  for (const folder of [`${dir}/missing`, "relative/path", undefined]) {
    const res = await start("local/w1/agents", { ...pi, folder });
    expect(res.status).toBe(400);
  }
  expect(calls).toEqual([]);
  rmSync(dir, { recursive: true });
});

test("a new workspace starts in its folder, right after the selected workspace or at the end", async () => {
  const { calls, start } = setup();
  const dir = mkdtempSync(join(tmpdir(), "new-workspace-"));
  const after = await start("local", {
    agent: "pi",
    folder: dir,
    after: "w1",
    workspaceLabel: "docs",
    tabLabel: "plan",
  });
  expect(after).toEqual({
    status: 200,
    json: { workspace: "w9", pane: "w9:p1" },
  });
  // w1 is first, so place 1 is right after it. Herdr names the workspace
  // when it creates it, and its first tab only by a rename.
  expect(calls).toEqual([
    ["workspace", "local", dir, "docs"],
    ["move", "local", "w9", 1],
    ["rename tab", "local", "w9:t1", "plan"],
    ["type", "local", "w9:p1", "pi"],
  ]);

  // ~ is the home folder. Without a workspace before it, or with one that
  // is gone, the new workspace goes to the end: after w1 and itself.
  for (const before of [null, "gone"]) {
    const fresh = setup();
    await fresh.start("local", { agent: "pi", folder: "~", after: before });
    expect(fresh.calls).toEqual([
      ["workspace", "local", homedir(), null],
      ["move", "local", "w9", 2],
      ["type", "local", "w9:p1", "pi"],
    ]);
  }

  calls.length = 0;
  for (const folder of [`${dir}/missing`, "relative/path", "~robert", 7]) {
    const refused = await start("local", { agent: "pi", folder, after: null });
    expect(refused.status).toBe(400);
  }
  const missing = await start("local", {
    agent: "pi",
    folder: `${dir}/missing`,
    after: null,
  });
  expect(missing.json).toEqual({ error: `storm has no folder ${dir}/missing` });
  const badName = await start("local", {
    agent: "pi",
    folder: dir,
    after: null,
    workspaceLabel: "a\tb",
  });
  expect(badName.status).toBe(400);
  expect(calls).toEqual([]);
  rmSync(dir, { recursive: true });
});

test("a start's labels go on the new workspace, or in a new tab on the agent once Herdr lists it", async () => {
  const { start, store, live } = setup();
  const labels = ["urgent", "herdr"];
  await start("local", { agent: "pi", folder: "~", after: null, labels });
  expect(store.saved().labels).toEqual({
    "local workspace w9": ["herdr", "urgent"],
  });

  // The new tab's pane holds a shell first, and no agent.
  await start("local/w1/agents", { agent: "pi", folder: "~", labels });
  const { agents } = live.local as LayoutSnapshot;
  store.applyAgents("local", agents);
  const started = { ...(agents[0] as HerdrAgent), pane_id: "w1:p9" };
  store.applyAgents("local", [...agents, started]);
  const shown = store
    .state()
    .targets.find((t) => t.id === "local")
    ?.agents.find((a) => a.herdr.pane_id === "w1:p9");
  expect(shown?.labels).toEqual(["herdr", "urgent"]);
});

test("unknown or unsafe keys are refused", async () => {
  const { calls, send } = setup();
  for (const keys of [
    [],
    "enter",
    ["home"], // Herdr does not know it
    ["\u001b"], // a control character as a key
    [" "],
    ["ab"],
    ["ctrl+"],
    ["hyper+x"],
    ["enter; rm -rf ~"],
    ["f13"],
    [42],
    Array(21).fill("y"),
  ]) {
    expect((await send("local/w1:p1/keys", { keys })).status).toBe(400);
  }
  expect(calls).toEqual([]);
});

test("a Herdr error comes back with its message", async () => {
  const { client, send } = setup();
  client.sendKeys = async () => {
    throw new HerdrError("agent_not_found", "agent w1:p1 not found");
  };
  const res = await send("local/w1:p1/keys", { keys: ["enter"] });
  expect(res.status).toBe(502);
  expect(res.json.error).toBe("agent_not_found: agent w1:p1 not found");
});

test("a hidden sub-agent cannot be reached", async () => {
  const { calls, send, store } = setup();
  const tabs = [{ tab_id: "w1:t1", label: "[sub cl] worker" }];
  store.applySnapshot("local", { workspaces: [], tabs, agents: [] });
  store.applyAgents("local", [agent("w1:p1", "w1:t1", "s1")]);
  expect((await send("local/w1:p1/focus", {})).status).toBe(404);
  expect((await send("local/w1:p1/close", undefined, "GET")).status).toBe(404);
  const close = await send("local/w1:p1/close", {
    agent: "claude",
    session: "s1",
    tab: null,
    workspace: null,
  });
  expect(close.status).toBe(404);
  expect(calls).toEqual([]);
});

test("the close plan names the tab and the workspace that close with the pane", () => {
  const { local: here, m1 } = layouts() as Record<string, LayoutSnapshot>;
  // Next to a shell: only the pane goes.
  expect(closePlan(here as LayoutSnapshot, "w1:p1", null)).toEqual({
    agent: "claude",
    session: "s1",
    tab: null,
    workspace: null,
    pane: "w1:p1",
    name: null,
    work: null,
    title: null,
    tabLabel: "1",
    workspaceLabel: "herdr",
  });
  // Alone in its tab, with another tab left: the tab goes too.
  expect(closePlan(here as LayoutSnapshot, "w1:p2", null)).toMatchObject({
    tab: "w1:t2",
    workspace: null,
    tabLabel: "review",
  });
  // Alone in the last tab: the workspace goes too.
  expect(closePlan(m1 as LayoutSnapshot, "wJ:pK", null)).toMatchObject({
    session: "sK",
    tab: "wJ:t1",
    workspace: "wJ",
    workspaceLabel: "remote",
  });
  // A shell or an unknown pane holds no agent.
  expect(closePlan(here as LayoutSnapshot, "w1:p3", null)).toBeUndefined();
  expect(closePlan(here as LayoutSnapshot, "w9:p9", null)).toBeUndefined();
});

/** What GET close returned for the pane: the body of the close request. */
const confirmed = {
  "w1:p1": { agent: "claude", session: "s1", tab: null, workspace: null },
  "wJ:pK": { agent: "claude", session: "sK", tab: "wJ:t1", workspace: "wJ" },
};

test("GET close tells who the agent is and what goes with it, here and on a saved machine", async () => {
  const { calls, send, store } = setup();
  store.setSummary(summaryKey("local", agent("w1:p2", "w1:t2", "s2")), {
    summary: { work: "Review PR 12", status: "done", next: "", links: [] },
    ranAt: 0,
    lastActivity: null,
    stateChangeSeq: 1,
    effort: "low",
    runMs: 1,
  });
  const here = await send("local/w1:p2/close", undefined, "GET");
  expect(here.status).toBe(200);
  expect([here.json.tab, here.json.tabLabel, here.json.work]).toEqual([
    "w1:t2",
    "review",
    "Review PR 12",
  ]);
  const remote = await send("m1/wJ:pK/close", undefined, "GET");
  expect(remote.json).toMatchObject(confirmed["wJ:pK"]);
  // Reading closes nothing.
  expect(calls).toEqual([]);
});

test("GET close refuses when the pane holds another agent than the page lists", async () => {
  const { live, send } = setup();
  (live.local as LayoutSnapshot).agents[0] = agent("w1:p1", "w1:t1", "new");
  const res = await send("local/w1:p1/close", undefined, "GET");
  expect(res.status).toBe(409);
  expect(res.json.error).toBe(
    "pane w1:p1 on storm holds another agent than the page shows, or none",
  );
});

test("POST close closes the pane on its own machine, when nothing changed since the confirmation", async () => {
  const { calls, send } = setup();
  const res = await send("m1/wJ:pK/close", confirmed["wJ:pK"]);
  expect([res.status, res.json]).toEqual([200, { ok: true }]);
  expect(calls).toEqual([["close", "m1", "wJ:pK"]]);
});

test("the closed list notes a close by the dashboard, but not one that failed", async () => {
  const { client, closed, send, store } = setup();
  expect((await send("m1/wJ:pK/close", confirmed["wJ:pK"])).status).toBe(200);
  client.closePane = async () => {
    throw new HerdrError("pane_not_found", "no pane w1:p2");
  };
  const lone = {
    agent: "claude",
    session: "s2",
    tab: "w1:t2",
    workspace: null,
  };
  expect((await send("local/w1:p2/close", lone)).status).toBe(502);
  // The next polls miss both agents.
  store.applyAgents("m1", []);
  store.applyAgents("local", [agent("w1:p1", "w1:t1", "s1")]);
  expect(closed.saved().map((e) => [e.herdr.pane_id, e.closedBy])).toEqual([
    ["wJ:pK", "dashboard"],
    ["w1:p2", "herdr"],
  ]);
});

test("POST close refuses when the agent or what goes with the pane changed", async () => {
  const { calls, live, send } = setup();
  const sent = confirmed["w1:p1"];
  const refused = async (body: object) => {
    const res = await send("local/w1:p1/close", body);
    expect(res.status).toBe(409);
    return res.json.error;
  };
  // Another session, or another program.
  expect(await refused({ ...sent, session: "s0" })).toBe(
    "pane w1:p1 on storm changed since the confirmation; nothing was closed",
  );
  await refused({ ...sent, agent: "codex" });
  // The shell next to the agent exited, so the tab would close too.
  const layout = live.local as LayoutSnapshot;
  layout.panes = layout.panes.filter((p) => p.pane_id !== "w1:p3");
  await refused(sent);
  // The agent left the pane.
  layout.agents.splice(0, 1);
  await refused({ ...sent, tab: "w1:t1" });
  expect(calls).toEqual([]);
});

test("POST close needs the whole close target, and the request checks of every action", async () => {
  const { calls, client, cleaner, send, store } = setup();
  for (const body of [
    {},
    { agent: "claude", session: "s1" },
    { ...confirmed["w1:p1"], tab: 1 },
    null,
  ]) {
    expect((await send("local/w1:p1/close", body)).status).toBe(400);
  }
  const fromElsewhere = new Request(
    "http://127.0.0.1:4780/api/agents/local/w1:p1/close",
    {
      method: "POST",
      headers: {
        host: "127.0.0.1:4780",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(confirmed["w1:p1"]),
    },
  );
  const path = { machine: "local", pane: "w1:p1", action: "close" };
  const res = await handleAgentRequest(
    fromElsewhere,
    path,
    store,
    [local],
    client,
    cleaner,
  );
  expect(res.status).toBe(403);
  expect(calls).toEqual([]);
});

// Close-and-cleanup. w1:p2 is alone in tab w1:t2, next to tab w1:t1 with the
// agent w1:p1, its worker.

const cleanupPlan = {
  agent: "claude",
  session: "s2",
  tab: "w1:t2",
  workspace: null,
};

/** Lets the cleanup checks run: they wait only on the fakes. */
const settle = () => Bun.sleep(1);

/** Herdr's poll of this machine: w1:p2 in `status` at status count `seq`, next to `others`. */
function poll(
  store: Store,
  status: HerdrAgent["agent_status"],
  seq: number,
  others = [agent("w1:p1", "w1:t1", "s1")],
) {
  store.applyAgents("local", [
    ...others,
    {
      ...agent("w1:p2", "w1:t2", "s2"),
      agent_status: status,
      state_change_seq: seq,
    },
  ]);
}

const closes = (calls: unknown[][]) => calls.filter((c) => c[0] === "close");

test("close-and-cleanup sends /cleanup, checks at each end of a turn, and closes once the cleanup is done", async () => {
  const { calls, checks, live, send, store } = setup();
  expect((await send("local/w1:p2/cleanup", cleanupPlan)).status).toBe(200);
  expect(calls).toEqual([["prompt", "local", "w1:p2", "/cleanup"]]);
  expect(store.agent("local", "w1:p2")?.cleanup).toEqual({
    checking: false,
    error: null,
  });

  // Idle while the worker cleans up: the check says it is not done.
  poll(store, "working", 2);
  expect(calls).toHaveLength(1);
  poll(store, "idle", 3);
  await settle();
  expect(calls.at(-1)).toEqual(["check", "w1:p2", "User:\n/cleanup"]);
  expect(closes(calls)).toEqual([]);

  // The cleanup closed the worker's tab, so the workspace now closes with
  // the pane, which the confirmation did not name.
  const layout = live.local as LayoutSnapshot;
  live.local = {
    ...layout,
    tabs: layout.tabs.filter((tab) => tab.tab_id === "w1:t2"),
    panes: layout.panes.filter((pane) => pane.tab_id === "w1:t2"),
    agents: layout.agents.filter((a) => a.pane_id === "w1:p2"),
  };
  checks.answers.push("CLEANUP_DONE");
  poll(store, "working", 4, []);
  poll(store, "done", 5, []);
  await settle();
  expect(calls.at(-1)).toEqual(["close", "local", "w1:p2"]);
  expect(store.agent("local", "w1:p2")?.cleanup).toBeNull();
});

test("a status change during the check keeps the agent open until the next end of a turn", async () => {
  const { calls, checks, send, store } = setup();
  await send("local/w1:p2/cleanup", cleanupPlan);
  // A worker's report starts a turn while Codex reads the agent.
  checks.answers.push("CLEANUP_DONE");
  checks.during = () => {
    checks.during = () => {};
    poll(store, "working", 4);
  };
  poll(store, "working", 2);
  poll(store, "idle", 3);
  await settle();
  expect(closes(calls)).toEqual([]);
  expect(store.agent("local", "w1:p2")?.cleanup).toEqual({
    checking: false,
    error: null,
  });

  checks.answers.push("CLEANUP_DONE");
  poll(store, "idle", 5);
  await settle();
  expect(closes(calls)).toEqual([["close", "local", "w1:p2"]]);
});

test("Cancel ends the wait, and close-and-cleanup is refused after a change or while the summaries are off", async () => {
  const { calls, send, store } = setup();
  expect((await send("local/w1:p2/cleanup", cleanupPlan)).status).toBe(200);
  expect((await send("local/w1:p2/cleanup", cleanupPlan)).status).toBe(409);
  expect((await send("local/w1:p2/cancel-cleanup", {})).status).toBe(200);
  expect(store.agent("local", "w1:p2")?.cleanup).toBeNull();
  poll(store, "working", 2);
  poll(store, "idle", 3);
  await settle();
  expect(calls.filter((c) => c[0] === "check")).toEqual([]);

  // w1:p1 shares its tab with a shell, so its tab does not close.
  const changed = { ...confirmed["w1:p1"], tab: "w1:t1" };
  expect((await send("local/w1:p1/cleanup", changed)).status).toBe(409);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      summaries: { ...DEFAULT_CONFIG.summaries, provider: "none" },
    },
    null,
  );
  expect((await send("local/w1:p2/cleanup", cleanupPlan)).status).toBe(409);
  expect(calls.filter((c) => c[0] === "prompt")).toHaveLength(1);
});
