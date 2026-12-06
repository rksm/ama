// The MCP routes and sign-ins, on a stand-in of the machine side
// (fixtures/mcp.ts) and stand-ins of the runners.

import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRecord } from "../runner/record.ts";
import type {
  McpAgentListResponse,
  McpGlobalListResponse,
  McpLoginSession,
  McpMutationResult,
} from "../shared/mcp.ts";
import { FAKE_CALLBACK_PORT, testMcpBackend } from "./fixtures/mcp.ts";
import { record } from "./fixtures/record.ts";
import type { MachineClient, RunnerAnswer, Target } from "./machine.ts";
import { McpManager, realMcpBackend } from "./mcp.ts";
import { agentOf } from "./records.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "agent-1", label: "agent-1", ssh: ["ssh", "a1"] };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

/** The fields of the runner's MCP requests (src/runner/runner.ts). */
const RUNNER_FIELDS: Record<string, string[]> = {
  "mcp-reconnect": ["name"],
  "mcp-toggle": ["name", "enabled"],
  "mcp-login": ["name"],
  "mcp-login-status": ["loginId"],
};

/** What a runner answers each request, by its type. */
type Runner = (
  request: Record<string, unknown>,
) => RunnerAnswer | Promise<RunnerAnswer>;

async function setup(
  agents: Partial<AgentRecord>[],
  runner: Runner = () => ({ ok: false, error: "unknown_request" }),
  options: { tunnelFails?: boolean } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "ama-mcp-"));
  // The agent's folder, apart from the home folder's user configs.
  const cwd = join(home, "work");
  await mkdir(cwd);
  const store = new Store([local, remote]);
  for (const target of [local, remote]) {
    store.applySnapshot(target.id, {
      workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
      agents: agents.map((fields) => agentOf(record({ cwd, ...fields }))),
    });
  }
  const sent: Record<string, unknown>[] = [];
  const calls: {
    machine: string;
    id: string;
    request: Record<string, unknown>;
  }[] = [];
  const machineOf = (machineId: string): MachineClient => ({
    async call(id, request) {
      sent.push(request);
      calls.push({ machine: machineId, id, request });
      // As the runner, which refuses a field that its request does not take.
      const { type, ...fields } = request;
      const known = RUNNER_FIELDS[type as string] ?? [];
      if (Object.keys(fields).some((f) => !known.includes(f))) {
        return { ok: false, error: "unknown_request" };
      }
      return runner(request);
    },
    run: async () => "",
    stream: () => ({ stop() {} }),
    stop() {},
  });
  const backend = testMcpBackend(home, options);
  const manager = new McpManager(
    store,
    [local, remote],
    new Map([
      ["local", machineOf("local")],
      ["agent-1", machineOf("agent-1")],
    ]),
    backend,
    10,
  );
  cleanup.push(async () => {
    manager.stop();
    await rm(home, { recursive: true, force: true });
  });
  const server = { timeout() {} };
  const request = (path: string, body?: unknown) =>
    new Request(`http://127.0.0.1${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const agent = (action: string, body?: unknown, machineId = "local") =>
    manager.agentRoute(
      request(`/api/agents/${machineId}/a1/mcp`, body),
      server,
      { machine: machineId, pane: "a1" },
      action,
    );
  const global = (action: string, body?: unknown, query = "") =>
    manager.globalRoute(request(`/api/mcp${query}`, body), server, action);
  const login = (
    id: string,
    action: "get" | "callback" | "cancel",
    body?: unknown,
  ) =>
    manager.loginRoute(
      request(
        `/api/mcp/logins/${id}`,
        action === "get" ? undefined : (body ?? {}),
      ),
      id,
      action,
    );
  const stop = () => manager.stop();
  return { home, cwd, store, sent, calls, backend, agent, global, login, stop };
}

const http = { transport: "http", url: "https://mcp.example/mcp" } as const;

/** Waits until `check` holds, for up to a second. */
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
}

test("an agent's list merges its config files with what its runner says", async () => {
  const { agent } = await setup([{ harness: "claude" }], (r) =>
    r.type === "mcp-status"
      ? {
          ok: true,
          supported: true,
          servers: [
            { name: "docs", status: "needs-auth", scope: "user" },
            { name: "plugin:tools", status: "connected", scope: "plugin" },
          ],
        }
      : { ok: true },
  );
  expect(
    (await agent("add", { name: "docs", scope: "user", spec: http })).status,
  ).toBe(200);
  const res = await agent("list");
  expect(res.status).toBe(200);
  const list = (await res.json()) as McpAgentListResponse;
  expect(list).toMatchObject({
    machine: "local",
    agentId: "a1",
    harness: "claude",
    applyMode: "restart",
    supportsProjectScope: true,
    supportsLocalScope: true,
    availableSyncHarnesses: ["codex", "pi", "antigravity"],
    liveAvailable: true,
  });
  expect(
    list.servers.map((s) => [s.name, s.scope, s.status, s.writable]),
  ).toEqual([
    ["docs", "user", "needs-auth", true],
    ["plugin:tools", "plugin", "connected", false],
  ]);
});

test("an agent's list says why its runner tells no live status", async () => {
  const { agent } = await setup([{ harness: "pi" }]);
  const list = (await (await agent("list")).json()) as McpAgentListResponse;
  expect(list.liveAvailable).toBe(false);
  expect(list.liveError).toContain("too old for MCP");
  expect(list.servers).toEqual([]);
});

test("an add writes the config, syncs, and reloads a Codex agent", async () => {
  let reload: RunnerAnswer = { ok: true };
  const { agent, home, sent, backend } = await setup(
    [{ harness: "codex" }],
    (r) => (r.type === "mcp-reload" ? reload : { ok: true }),
  );
  const res = await agent("add", {
    name: "docs",
    scope: "user",
    spec: http,
    syncTo: ["claude"],
    // Fields that a page may not set go nowhere.
    command: "rm",
    profileEnv: { CODEX_HOME: "/elsewhere" },
  });
  const done = (await res.json()) as McpMutationResult;
  expect(done).toMatchObject({ ok: true, applyMode: "reload", reloaded: true });
  expect(done.syncResults).toEqual([{ harness: "claude", ok: true }]);
  expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toContain(
    "[mcp_servers.docs]",
  );
  expect(await readFile(join(home, ".claude.json"), "utf8")).toContain("docs");
  expect(sent).toContainEqual({ type: "mcp-reload" });
  expect(backend.runs[0]?.request).toMatchObject({
    command: "codex",
    profileEnv: {},
  });

  // A reload that the agent refuses leaves the change for a Reload.
  reload = { ok: false, error: "busy", message: "a turn runs" };
  const again = await agent("remove", { name: "docs" });
  expect(await again.json()).toMatchObject({ ok: true, reloaded: false });
});

test("a Codex agent's config is in the folder that its conversation names", async () => {
  const codexHome = await mkdtemp(join(tmpdir(), "ama-mcp-codex-"));
  cleanup.push(() => rm(codexHome, { recursive: true, force: true }));
  const conversation = {
    source: "ama:codex",
    agent: "codex",
    kind: "id" as const,
    value: "c1",
    configDir: codexHome,
  };
  const { agent, home } = await setup([{ harness: "codex", conversation }]);
  const res = await agent("add", { name: "docs", scope: "user", spec: http });
  expect(await res.json()).toMatchObject({ ok: true });
  expect(await readFile(join(codexHome, "config.toml"), "utf8")).toContain(
    "[mcp_servers.docs]",
  );
  expect(await Bun.file(join(home, ".codex", "config.toml")).exists()).toBe(
    false,
  );
});

test("a change checks its body and says why the config refused it", async () => {
  const { agent } = await setup([{ harness: "codex" }]);
  const bad = async (action: string, body: unknown) => {
    const res = await agent(action, body);
    expect(res.status).toBe(400);
    return ((await res.json()) as { error: string }).error;
  };
  expect(await bad("add", { name: "-x", scope: "user", spec: http })).toContain(
    "start",
  );
  expect(
    await bad("add", {
      name: "docs",
      scope: "user",
      spec: { transport: "sse", url: "https://a.example/sse" },
    }),
  ).toContain("no SSE transport");
  expect(await bad("toggle", { name: "docs" })).toBe(
    "enabled is true or false",
  );
  expect(
    await bad("sync", { name: "docs", scope: "user", fromHarness: "codex" }),
  ).toContain("targets");
  expect(await bad("remove", { name: "docs" })).toContain("no server docs");
  expect((await agent("frobnicate", {})).status).toBe(404);
});

test("a toggle turns a Claude agent's server in its config and at once in the agent", async () => {
  let live: RunnerAnswer = { ok: true };
  const { agent, sent, home, backend } = await setup(
    [{ harness: "claude" }],
    () => live,
  );
  await agent("add", { name: "docs", scope: "project", spec: http });
  const off = await agent("toggle", { name: "docs", enabled: false });
  expect(await off.json()).toMatchObject({ ok: true, reloaded: true });
  expect(sent).toContainEqual({
    type: "mcp-toggle",
    name: "docs",
    enabled: false,
  });
  const claude = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
  expect(JSON.stringify(claude)).toContain("disabledMcpServers");

  // A plugin's server, which no config file holds, turns only in the agent.
  const runs = backend.runs.length;
  const plugin = await agent("toggle", { name: "plugin:x:y", enabled: false });
  expect(await plugin.json()).toMatchObject({ ok: true, reloaded: true });
  expect(backend.runs.length).toBe(runs);

  // The agent's refusal leaves the config's change, which holds at the next start.
  live = { ok: false, error: "busy", message: "the harness is starting" };
  const on = await agent("toggle", { name: "docs", enabled: true });
  expect(await on.json()).toMatchObject({ ok: true, reloaded: false });

  // A config that cannot change leaves the agent's change, for this run.
  live = { ok: true };
  backend.run = async () => {
    throw new Error("cannot reach agent-1");
  };
  const res = await agent("toggle", { name: "docs", enabled: false });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    applyMode: "restart",
    reloaded: true,
    error: "cannot reach agent-1, so the change holds until the agent restarts",
  });
});

test("the global list shows each harness's user servers and the machines", async () => {
  const { global } = await setup([]);
  expect(
    (
      await global("add", {
        harness: "pi",
        name: "docs",
        scope: "user",
        spec: http,
      })
    ).status,
  ).toBe(200);
  const res = await global("list", undefined, "?machine=storm");
  const list = (await res.json()) as McpGlobalListResponse;
  expect(list.machine).toBe("local");
  expect(list.machines).toEqual([
    { id: "local", label: "storm", online: false },
    { id: "agent-1", label: "agent-1", online: false },
  ]);
  expect(list.harnesses.pi.servers.map((s) => s.name)).toEqual(["docs"]);
  expect(list.harnesses.claude).toEqual({ profile: "claude", servers: [] });
  expect((await global("list", undefined, "?machine=nowhere")).status).toBe(
    404,
  );
  expect((await global("add", { name: "docs" })).status).toBe(400);
});

test("a bridge sign-in on another machine tunnels its port and takes a pasted address", async () => {
  const { global, login, backend } = await setup([]);
  const res = await global("login", {
    machine: "agent-1",
    harness: "claude",
    name: "docs",
  });
  const started = (await res.json()) as McpLoginSession;
  expect(started).toMatchObject({ machine: "agent-1", canPasteCallback: true });
  const look = async () =>
    (await (await login(started.loginId, "get")).json()) as McpLoginSession;
  await until(async () => (await look()).tunneled === true);
  expect(await look()).toMatchObject({ state: "awaiting-auth" });
  expect(backend.tunnels).toEqual([FAKE_CALLBACK_PORT]);
  expect(backend.logins[0]).toMatchObject({ harness: "claude", name: "docs" });

  const bad = await login(started.loginId, "callback", { url: "http://x\ny" });
  expect(bad.status).toBe(400);
  const pasted = await login(started.loginId, "callback", {
    url: `http://127.0.0.1:${FAKE_CALLBACK_PORT}/callback?code=abc`,
  });
  expect(await pasted.json()).toEqual({ ok: true });
  await until(async () => (await look()).state === "completed");
  expect(backend.closedTunnels()).toBe(1);
  expect((await look()).reloaded).toBeUndefined();
});

test("a tunnel that does not bind leaves the pasted address, and a cancel ends the bridge", async () => {
  const { global, login } = await setup([], undefined, { tunnelFails: true });
  const started = (await (
    await global("login", {
      machine: "agent-1",
      harness: "codex",
      name: "docs",
    })
  ).json()) as McpLoginSession;
  const look = async () =>
    (await (await login(started.loginId, "get")).json()) as McpLoginSession;
  await until(async () => (await look()).tunneled === false);
  expect(await look()).toMatchObject({
    state: "awaiting-auth",
    canPasteCallback: true,
  });
  expect(await (await login(started.loginId, "cancel")).json()).toEqual({
    ok: true,
  });
  expect(await look()).toMatchObject({ state: "cancelled" });
  const late = await login(started.loginId, "callback", {
    url: "http://a/?code=1",
  });
  expect(late.status).toBe(409);
  expect(await late.json()).toEqual({ error: "the sign-in has ended" });
});

test("an agent's bridge sign-in reconnects the server once it got through", async () => {
  const { agent, login, sent } = await setup([{ harness: "pi" }], () => ({
    ok: true,
  }));
  const started = (await (
    await agent("login", { name: "docs" })
  ).json()) as McpLoginSession;
  await login(started.loginId, "callback", {
    url: "http://127.0.0.1/cb?code=1",
  });
  await until(async () => {
    const s = (await (
      await login(started.loginId, "get")
    ).json()) as McpLoginSession;
    return s.state === "completed" && s.reloaded === true;
  });
  expect(sent).toContainEqual({ type: "mcp-reconnect", name: "docs" });
});

test("a sign-in refreshes peer agents of the same machine, harness, and config folder", async () => {
  const { store, calls, agent, login } = await setup(
    [
      {
        id: "a1",
        harness: "claude",
        mcpIssues: [{ name: "ramp", status: "needs-auth" }],
      },
      {
        id: "peer-needs",
        harness: "claude",
        mcpIssues: [{ name: "ramp", status: "needs-auth" }],
      },
      {
        id: "peer-ok",
        harness: "claude",
        mcpIssues: [{ name: "other", status: "needs-auth" }],
      },
      {
        id: "peer-other-account",
        harness: "claude",
        profile: { name: "claude-work", command: "claude", args: [], env: {} },
        mcpIssues: [{ name: "ramp", status: "needs-auth" }],
      },
      {
        id: "peer-codex",
        harness: "codex",
        mcpIssues: [{ name: "ramp", status: "needs-auth" }],
      },
    ],
    () => ({ ok: true }),
  );
  store.setConfig(
    {
      ...store.getConfig(),
      profiles: {
        ...store.getConfig().profiles,
        "claude-work": {
          harness: "claude",
          command: "claude",
          args: [],
          env: { CLAUDE_CONFIG_DIR: "/home/demo/.claude-work" },
          permissionMode: null,
        },
      },
    },
    null,
  );
  const started = (await (
    await agent("login", { name: "ramp" })
  ).json()) as McpLoginSession;
  await login(started.loginId, "callback", {
    url: "http://127.0.0.1/cb?code=ok",
  });
  await until(() =>
    calls.some(
      (c) =>
        c.machine === "local" &&
        c.id === "peer-needs" &&
        c.request.type === "mcp-reconnect" &&
        c.request.name === "ramp",
    ),
  );
  // Give the peer worker loop a tick to ensure no extra agents are called.
  await Bun.sleep(20);
  const reconnected = calls
    .filter((c) => c.request.type === "mcp-reconnect")
    .map((c) => `${c.machine}:${c.id}`);
  expect(reconnected).toEqual(["local:a1", "local:peer-needs"]);
});

test("a global sign-in or sign-out refreshes matching open Codex peers", async () => {
  const { calls, global, login } = await setup(
    [
      {
        id: "c1",
        harness: "codex",
        conversation: {
          source: "ama:codex",
          agent: "codex",
          kind: "id",
          value: "t1",
          configDir: "/home/demo/.codex",
        },
        mcpIssues: [{ name: "ramp", status: "needs-auth" }],
      },
      {
        id: "c2",
        harness: "codex",
        conversation: {
          source: "ama:codex",
          agent: "codex",
          kind: "id",
          value: "t2",
          configDir: "/home/demo/.codex",
        },
      },
    ],
    () => ({ ok: true }),
  );
  const started = (await (
    await global("login", { machine: "local", harness: "codex", name: "ramp" })
  ).json()) as McpLoginSession;
  await login(started.loginId, "callback", {
    url: "http://127.0.0.1/cb?code=ok",
  });
  await until(() =>
    calls.some(
      (c) =>
        c.machine === "local" &&
        c.id === "c1" &&
        c.request.type === "mcp-reload",
    ),
  );
  await Bun.sleep(20);
  expect(
    calls
      .filter((c) => c.request.type === "mcp-reload")
      .map((c) => `${c.machine}:${c.id}`),
  ).toEqual(["local:c1"]);

  // Global logout refreshes peers that are not already needs-auth (c2, not c1).
  calls.length = 0;
  const out = await global("logout", {
    machine: "local",
    harness: "codex",
    name: "ramp",
  });
  expect(out.status).toBe(200);
  await until(() =>
    calls.some(
      (c) =>
        c.machine === "local" &&
        c.id === "c2" &&
        c.request.type === "mcp-reload",
    ),
  );
  await Bun.sleep(20);
  expect(
    calls
      .filter((c) => c.request.type === "mcp-reload")
      .map((c) => `${c.machine}:${c.id}`),
  ).toEqual(["local:c2"]);
});

test("an open Codex agent signs in by itself, and the server asks its runner how it goes", async () => {
  let state = "awaiting-auth";
  const authUrl = `https://auth.example/a?redirect_uri=${encodeURIComponent("http://127.0.0.1:5123/cb")}`;
  const { agent, login, sent, backend } = await setup(
    [{ harness: "codex" }],
    (r) => {
      if (r.type === "mcp-login") return { ok: true, authUrl, loginId: "r1" };
      if (r.type === "mcp-login-status") return { ok: true, state };
      return { ok: true };
    },
  );
  const res = await agent("login", { name: "docs" }, "agent-1");
  const started = (await res.json()) as McpLoginSession;
  expect(started).toMatchObject({
    state: "awaiting-auth",
    authUrl,
    tunneled: true,
    canPasteCallback: false,
  });
  expect(backend.tunnels).toEqual([5123]);
  expect(backend.logins).toEqual([]);
  state = "completed";
  const look = async () =>
    (await (await login(started.loginId, "get")).json()) as McpLoginSession;
  await until(async () => (await look()).state === "completed");
  expect(await look()).toMatchObject({ reloaded: true });
  expect(sent).toContainEqual({ type: "mcp-login-status", loginId: "r1" });
  expect(sent.at(-1)).toEqual({ type: "mcp-reload" });
  expect(backend.closedTunnels()).toBe(1);
});

test("a Codex sign-in that the runner forgot ends by the server's status", async () => {
  let connected = true;
  const { agent, login } = await setup([{ harness: "codex" }], (r) => {
    if (r.type === "mcp-login")
      return { ok: true, authUrl: "https://a.example/x", loginId: "r1" };
    if (r.type === "mcp-login-status")
      return { ok: false, error: "not_found", message: "no such sign-in" };
    if (r.type === "mcp-status") {
      return {
        ok: true,
        supported: true,
        servers: [
          { name: "docs", status: connected ? "connected" : "needs-auth" },
        ],
      };
    }
    return { ok: true };
  });
  const look = async (id: string) =>
    (await (await login(id, "get")).json()) as McpLoginSession;
  const first = (await (
    await agent("login", { name: "docs" })
  ).json()) as McpLoginSession;
  await until(async () => (await look(first.loginId)).state === "completed");
  connected = false;
  const second = (await (
    await agent("login", { name: "docs" })
  ).json()) as McpLoginSession;
  await until(async () => (await look(second.loginId)).state === "failed");
  const failed = await look(second.loginId);
  expect(failed.error).toContain("restarted during the sign-in");
});

test("a stop while Codex's own sign-in starts ends it, without a tunnel", async () => {
  let answer = (_: RunnerAnswer) => {};
  const { agent, backend, sent, stop } = await setup(
    [{ harness: "codex" }],
    (r) =>
      r.type === "mcp-login"
        ? new Promise<RunnerAnswer>((resolve) => {
            answer = resolve;
          })
        : { ok: true },
  );
  const started = agent("login", { name: "docs" }, "agent-1");
  await until(() => sent.some((r) => r.type === "mcp-login"));
  stop();
  const authUrl = `https://auth.example/a?redirect_uri=${encodeURIComponent("http://127.0.0.1:5123/cb")}`;
  answer({ ok: true, authUrl, loginId: "r1" });
  expect(await (await started).json()).toMatchObject({ state: "cancelled" });
  expect(backend.tunnels).toEqual([]);
  expect(backend.logins).toEqual([]);
});

test("a Codex runner without its own sign-in falls back to the bridge", async () => {
  const { agent, backend } = await setup([{ harness: "codex" }]);
  const started = (await (
    await agent("login", { name: "docs" })
  ).json()) as McpLoginSession;
  expect(started.canPasteCallback).toBe(true);
  expect(backend.logins).toHaveLength(1);
});

test("Antigravity signs in only in agy's own terminal", async () => {
  const { agent, global } = await setup([{ harness: "antigravity" }]);
  for (const res of [
    await agent("login", { name: "docs" }),
    await global("login", { harness: "antigravity", name: "docs" }),
  ]) {
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("/mcp");
  }
});

test("a fake agent stands in for Codex: its runner's servers, and the stand-in's config", async () => {
  const { agent } = await setup([{ harness: "fake" }], (r) =>
    r.type === "mcp-status"
      ? {
          ok: true,
          supported: true,
          servers: [{ name: "fake-docs", status: "failed" }],
        }
      : { ok: true },
  );
  const list = (await (await agent("list")).json()) as McpAgentListResponse;
  expect(list.harness).toBe("codex");
  expect(list.servers.map((s) => [s.name, s.status])).toEqual([
    ["fake-docs", "failed"],
  ]);
  const add = await agent("add", { name: "docs", scope: "user", spec: http });
  expect(await add.json()).toMatchObject({ ok: true, reloaded: true });
  expect(await agent("reload", {}).then((r) => r.json())).toEqual({
    ok: true,
    reloaded: true,
  });
});

test("the real backend says when a machine's ama is too old or out of reach", async () => {
  const shell = (script: string): Target => ({
    id: "old",
    label: "old",
    ssh: ["sh", "-c", script, "sh"],
  });
  await expect(
    realMcpBackend.run(
      shell("echo 'Unexpected argument mcp' >&2; exit 2"),
      "list",
      {},
    ),
  ).rejects.toThrow("the machine old needs an ama update for MCP management");
  await expect(
    realMcpBackend.run(shell("echo 'no route' >&2; exit 255"), "list", {}),
  ).rejects.toThrow("cannot reach old: no route");
  await expect(
    realMcpBackend.run(
      shell("echo 'ama mcp: --stdin-json: bad' >&2; exit 2"),
      "list",
      {},
    ),
  ).rejects.toThrow("ama mcp: --stdin-json: bad");
  expect(
    await realMcpBackend.run(
      shell('cat >/dev/null; echo \'{"ok":false,"error":"no"}\'; exit 1'),
      "add",
      {},
    ),
  ).toEqual({ ok: false, error: "no" });
});
