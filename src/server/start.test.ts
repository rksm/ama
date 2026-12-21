import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProfileConfig } from "../runner/profiles.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type { MachineClient, Target } from "./machine.ts";
import { startRoute } from "./start.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "box", ssh: null, session: "s1" };
const server = { timeout() {} };
const folder = tmpdir();

/**
 * A store with workspace w1, and a machine client that writes down each
 * command and fails where `fail` says. `profiles` replaces config.yaml's.
 */
function setup(
  fail: (args: string[]) => string | null = () => null,
  profiles?: Record<string, ProfileConfig>,
  defaultAgent = "claude",
  answer: (args: string[], stdin: unknown) => string | undefined = () =>
    undefined,
) {
  const store = new Store([local]);
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      defaultAgent,
      agentModels: {
        ...DEFAULT_CONFIG.agentModels,
        claude: { model: "claude-haiku-5-5", effort: "low" },
        antigravity: { model: "gemini-3.8-flash", effort: "high" },
      },
      profiles: profiles ?? {
        ...DEFAULT_CONFIG.profiles,
        work: {
          harness: "claude",
          command: "claude-work",
          args: ["--x"],
          env: { CLAUDE_CONFIG_DIR: "/w" },
          permissionMode: "default",
        },
      },
    },
    null,
  );
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "one", number: 1, folder: "/work" }],
    agents: [],
  });
  const runs: { args: string[]; stdin: unknown }[] = [];
  const machine: MachineClient = {
    async call() {
      return { ok: true };
    },
    async run(args, stdin) {
      const parsed =
        typeof stdin === "string" && stdin ? JSON.parse(stdin) : stdin;
      runs.push({ args, stdin: parsed });
      const error = fail(args);
      if (error) throw new Error(error);
      const custom = answer(args, parsed);
      if (custom !== undefined) return custom;
      return args[1] === "log" ? "starting\nthe harness ended\n" : "{}";
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const route = (body: unknown, workspace?: string) =>
    startRoute(
      new Request("http://127.0.0.1/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      server,
      { machine: "box", ...(workspace && { workspace }) },
      store,
      [local],
      new Map([["local", machine]]),
    );
  return { store, runs, route };
}

test("a start in a new workspace creates it after the selected one, and starts the whole profile", async () => {
  const { runs, route } = setup();
  const res = await route({
    profile: "work",
    id: "a1",
    workspaceId: "w2",
    folder,
    after: "w1",
    workspaceLabel: "two",
    name: " my agent ",
    labels: ["urgent"],
  });
  expect(res?.status).toBe(200);
  expect(await res?.json()).toEqual({ workspace: "w2", agentId: "a1" });
  expect(runs).toEqual([
    {
      args: ["workspace", "create", "--json"],
      stdin: { id: "w2", name: "two", folder, after: "w1", labels: ["urgent"] },
    },
    {
      args: ["agent", "start", "--json"],
      stdin: {
        id: "a1",
        profile: {
          harness: "claude",
          name: "work",
          command: "claude-work",
          args: ["--x"],
          env: { CLAUDE_CONFIG_DIR: "/w" },
        },
        folder,
        workspace: "w2",
        name: "my agent",
        model: "claude-haiku-5-5",
        effort: "low",
        "permission-mode": "default",
      },
    },
  ]);
});

test("a start in a workspace names no new one, and a workspace that went leaves the new one last", async () => {
  const inWorkspace = setup();
  const res = await inWorkspace.route(
    { profile: "pi", id: "a2", folder },
    "w1",
  );
  expect(res?.status).toBe(200);
  expect(inWorkspace.runs.map((r) => r.args[1])).toEqual(["start"]);
  expect(inWorkspace.runs[0]?.stdin).toMatchObject({
    workspace: "w1",
    profile: { harness: "pi" },
  });
  expect(inWorkspace.runs[0]?.stdin).not.toHaveProperty("permission-mode");

  const gone = setup();
  await gone.route({
    profile: "claude",
    id: "a3",
    workspaceId: "w3",
    folder,
    after: "gone",
  });
  expect(gone.runs[0]?.stdin).not.toHaveProperty("after");
});

test("a start that fails says why, with the end of the runner's log", async () => {
  const { runs, route } = setup((args) =>
    args[1] === "start" ? "the agent a1 closed: no such program" : null,
  );
  const res = await route({ profile: "claude", id: "a1", folder }, "w1");
  expect(res?.status).toBe(502);
  expect(await res?.json()).toEqual({
    error:
      "the agent a1 closed: no such program\n\nThe end of the runner's log:\nstarting\nthe harness ended\n",
  });
  expect(runs.at(-1)?.args).toEqual(["agent", "log", "a1"]);
});

test("a start checks its profile, its IDs, and its folder", async () => {
  const { runs, route } = setup();
  expect(
    (await route({ profile: "nope", id: "a1", folder }, "w1"))?.status,
  ).toBe(400);
  expect(
    (await route({ profile: "pi", id: "A b", folder }, "w1"))?.status,
  ).toBe(400);
  expect((await route({ profile: "pi", id: "a1", folder }))?.status).toBe(400);
  expect(
    (await route({ profile: "pi", id: "a1", folder: "rel" }, "w1"))?.status,
  ).toBe(400);
  expect((await route({ profile: "pi", id: "a1", folder }, "w9"))?.status).toBe(
    404,
  );
  expect(runs).toEqual([]);
  // A machine without a client starts nothing.
  const none = await startRoute(
    new Request("http://127.0.0.1/", { method: "POST", body: "{}" }),
    server,
    { machine: "box" },
    new Store([local]),
    [local],
    new Map(),
  );
  expect(none.status).toBe(404);
});

test("a start with a session continues it with the profile whose folder holds it, in the folder it ran in", async () => {
  const home = mkdtempSync(join(tmpdir(), "ama-start-"));
  const write = (path: string, lines: object[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  };
  const claude = "0b7c1e2a-0000-4000-8000-000000000001";
  const codex = "0b7c1e2a-0000-4000-8000-000000000002";
  const pi = "0b7c1e2a-0000-4000-8000-000000000003";
  write(join(home, `claude/projects/-a/${claude}.jsonl`), [
    { type: "permission-mode" },
    { type: "user", cwd: '/a "b"' },
    { type: "user", cwd: "/later" },
  ]);
  write(
    join(
      home,
      `codex/sessions/2026/11/23/rollout-2026-11-23T10-00-00-${codex}.jsonl`,
    ),
    [{ type: "session_meta", payload: { id: codex, cwd: "/c" } }],
  );
  const piFile = join(
    home,
    `pi/sessions/--p--/2026-11-23T10-00-00-000Z_${pi}.jsonl`,
  );
  write(piFile, [{ type: "session", id: pi, cwd: "/p" }]);
  const profile = (harness: "claude" | "codex" | "pi", folder: string) => ({
    harness,
    command: harness,
    args: [],
    env: {
      [harness === "claude"
        ? "CLAUDE_CONFIG_DIR"
        : harness === "codex"
          ? "CODEX_HOME"
          : "PI_CODING_AGENT_DIR"]: join(home, folder),
    },
    permissionMode: null,
  });
  const profiles = {
    empty: profile("claude", "none"),
    claude: profile("claude", "claude"),
    work: profile("claude", "claude"),
    codex: profile("codex", "codex"),
    pi: profile("pi", "pi"),
  };
  try {
    const resume = async (session: string, defaultAgent = "claude") => {
      const { runs, route } = setup(undefined, profiles, defaultAgent);
      const res = await route({
        session,
        id: "a1",
        workspaceId: "w2",
        after: null,
      });
      return { status: res?.status, runs };
    };
    const { status, runs } = await resume(claude);
    expect(status).toBe(200);
    expect(runs).toEqual([
      {
        args: ["workspace", "create", "--json"],
        stdin: { id: "w2", name: 'a "b"', folder: '/a "b"' },
      },
      {
        args: ["agent", "start", "--json"],
        // The conversation keeps its model: no agent-models.
        stdin: {
          id: "a1",
          profile: {
            harness: "claude",
            name: "claude",
            command: "claude",
            args: [],
            env: profiles.claude.env,
          },
          folder: '/a "b"',
          workspace: "w2",
          continue: claude,
        },
      },
    ]);
    // config.yaml's default-agent goes first.
    expect((await resume(claude, "work")).runs[1]?.stdin).toMatchObject({
      profile: { name: "work" },
    });
    expect((await resume(codex)).runs[1]?.stdin).toMatchObject({
      profile: { name: "codex" },
      folder: "/c",
      continue: codex,
    });
    // Pi continues a session by its file, found by its ID or named.
    for (const session of [pi, piFile]) {
      expect((await resume(session)).runs[1]?.stdin).toMatchObject({
        profile: { name: "pi" },
        folder: "/p",
        continue: piFile,
      });
    }
    const unknown = await resume("0b7c1e2a-0000-4000-8000-000000000009");
    expect(unknown.status).toBe(400);
    expect(unknown.runs).toEqual([]);
    expect((await resume("a b")).status).toBe(400);
    // A session goes into a new workspace only.
    const { route } = setup(undefined, profiles);
    expect((await route({ session: claude, id: "a1" }, "w1"))?.status).toBe(
      400,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the pages get the profiles without the values of their environment", () => {
  const { store } = setup();
  const change = store.configChange();
  if (change.type !== "config") throw new Error("no config change");
  expect(change.config.profiles.work?.env).toEqual({ CLAUDE_CONFIG_DIR: "" });
  expect(store.getConfig().profiles.work?.env).toEqual({
    CLAUDE_CONFIG_DIR: "/w",
  });
});

test("a start with an Antigravity session ID finds it on the machine and forks a copy in the new agent's folder", async () => {
  const agyId = "0b7c1e2a-0000-4000-8000-000000000099";
  const profiles: Record<string, ProfileConfig> = {
    agyDefault: {
      harness: "antigravity",
      command: "agy",
      args: [],
      env: {},
      permissionMode: null,
    },
    agyDup: {
      harness: "antigravity",
      command: "agy",
      args: ["--disable-telemetry"],
      env: {},
      permissionMode: null,
    },
    agyCustom: {
      harness: "antigravity",
      command: "agy",
      args: ["--gemini-dir", "/alt/gemini"],
      env: {},
      permissionMode: null,
    },
  };
  const { runs, route } = setup(
    undefined,
    profiles,
    "agyDefault",
    (args, stdin) => {
      if (args[1] !== "find-antigravity") return undefined;
      const body = stdin as { session: string; geminiDir: string | null };
      if (body.session === agyId && body.geminiDir === "/alt/gemini") {
        return JSON.stringify({
          found: {
            configDir: "/alt/gemini/antigravity-cli",
            cwd: "/work/my proj",
          },
        });
      }
      return JSON.stringify({ found: null });
    },
  );
  const res = await route({
    session: agyId,
    id: "a1",
    workspaceId: "w2",
    after: null,
  });
  expect(res?.status).toBe(200);
  // Deduplicates the two default-Gemini profiles (queries null once, then /alt/gemini).
  expect(runs).toEqual([
    {
      args: ["agent", "find-antigravity"],
      stdin: { session: agyId, geminiDir: null },
    },
    {
      args: ["agent", "find-antigravity"],
      stdin: { session: agyId, geminiDir: "/alt/gemini" },
    },
    {
      args: ["workspace", "create", "--json"],
      stdin: { id: "w2", name: "my proj", folder: "/work/my proj" },
    },
    {
      args: ["agent", "start", "--json"],
      stdin: {
        id: "a1",
        profile: {
          harness: "antigravity",
          name: "agyCustom",
          command: "agy",
          args: ["--gemini-dir", "/alt/gemini"],
          env: {},
        },
        folder: "/work/my proj",
        workspace: "w2",
        fork: {
          source: "ama:antigravity",
          agent: "antigravity",
          kind: "id",
          value: agyId,
          configDir: "/alt/gemini/antigravity-cli",
        },
      },
    },
  ]);

  // Pi session paths skip Antigravity profiles.
  const piOnly = setup(undefined, profiles, "agyDefault");
  const miss = await piOnly.route({
    session: "/tmp/pi-session.jsonl",
    id: "a2",
    workspaceId: "w3",
    after: null,
  });
  expect(miss?.status).toBe(400);
  expect(piOnly.runs).toEqual([]);
});

test("a start with an Antigravity session ID keeps the model and effort that the session used", async () => {
  const agyId = "0b7c1e2a-0000-4000-8000-000000000098";
  const configDir = mkdtempSync(join(tmpdir(), "agy-model-"));
  const logs = join(configDir, "brain", agyId, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const step = (index: number, model: string) =>
    JSON.stringify({ step_index: index, type: "PLANNER_RESPONSE", model });
  writeFileSync(
    join(logs, "transcript_full.jsonl"),
    `${step(1, "gemini-3.8-flash-low")}\n${step(3, "gemini-4-neon-xhigh")}\n`,
  );
  const profiles: Record<string, ProfileConfig> = {
    agy: {
      harness: "antigravity",
      command: "agy",
      args: [],
      env: {},
      permissionMode: null,
    },
  };
  const { runs, route } = setup(undefined, profiles, "agy", (args) =>
    args[1] === "find-antigravity"
      ? JSON.stringify({ found: { configDir, cwd: "/work" } })
      : undefined,
  );
  try {
    const res = await route({
      session: agyId,
      id: "a1",
      workspaceId: "w2",
      after: null,
    });
    expect(res?.status).toBe(200);
    // agy resumes with its default model, so the start names the newest one.
    expect(runs.at(-1)?.stdin).toMatchObject({
      fork: { value: agyId, configDir },
      model: "gemini-4-neon",
      effort: "xhigh",
    });
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test.if(Bun.which("direnv") !== null)(
  "a start in a folder with an unallowed .envrc returns 409 with its details before creating anything, and proceeds with allowEnvrc",
  async () => {
    const prevXdg = process.env.XDG_DATA_HOME;
    // direnv names the .envrc by its real path: on macOS, /tmp is a link.
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ama-start-envrc-")));
    const xdg = join(base, "xdg");
    const work = join(base, "work");
    mkdirSync(xdg, { recursive: true });
    mkdirSync(work, { recursive: true });
    const rc = join(work, ".envrc");
    writeFileSync(rc, "export START_ENVRC_TEST=1\n");
    process.env.XDG_DATA_HOME = xdg;
    try {
      const { runs, route } = setup();
      const body = {
        profile: "work",
        id: "a9",
        workspaceId: "w9",
        folder: work,
        after: "w1",
        workspaceLabel: "nine",
        name: "envrc",
        labels: ["demo"],
      };
      const blocked = await route(body);
      expect(blocked?.status).toBe(409);
      const reply = (await blocked?.json()) as {
        error: string;
        envrc: { cwd: string; path: string; machine: string; content: string };
      };
      expect(reply.error).toContain("the folder's .envrc is not allowed");
      expect(reply.envrc).toEqual({
        cwd: work,
        path: rc,
        machine: "box",
        content: "export START_ENVRC_TEST=1\n",
      });
      // Nothing was created or labeled yet.
      expect(runs).toEqual([]);

      // Retrying with allowEnvrc allows the file and starts the agent.
      const ok = await route({ ...body, allowEnvrc: true });
      expect(ok?.status).toBe(200);
      expect(runs.map((r) => r.args[1])).toEqual(["create", "start"]);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test("a start forwards a valid policy and rejects an invalid one", async () => {
  const { runs, route } = setup();
  const dir = tmpdir();
  const bad = await route(
    {
      profile: "work",
      id: "a2",
      folder: dir,
      name: "bad-policy",
      policy: { promptCooldown: "nope" },
    },
    "w1",
  );
  expect(bad?.status).toBe(400);
  expect(runs).toEqual([]);

  const ok = await route(
    {
      profile: "work",
      id: "a3",
      folder: dir,
      name: "auditor",
      policy: {
        allowPrompt: ["lead-1"],
        promptCooldown: "30m",
        allowSteer: false,
        maxWaits: 1,
        minWaitInterval: "30m",
      },
    },
    "w1",
  );
  expect(ok?.status).toBe(200);
  expect(runs[0]?.stdin).toMatchObject({
    id: "a3",
    policy: {
      allowPrompt: ["lead-1"],
      promptCooldown: 1_800_000,
      allowSteer: false,
      maxWaits: 1,
      minWaitInterval: 1_800_000,
    },
  });
});
