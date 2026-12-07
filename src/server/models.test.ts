import { expect, test } from "bun:test";
import { DEFAULT_PROFILES, type ProfileConfig } from "../runner/profiles.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import type { Target } from "./machine.ts";
import { answerApproverModels, answerModels, pickedProfile } from "./models.ts";
import type { ModelChoice, ProgramAsker, ProgramRun } from "./programs.ts";
import { agentOf, type RecordView } from "./records.ts";
import { Store } from "./state.ts";

// The routes

const local: Target = { id: "local", label: "storm", ssh: null };

/** Agents in workspace w1 of this machine. */
function setup(agents: Partial<RecordView>[]) {
  const store = new Store([local]);
  // Without a session, the transcript's model is unknown, and no read runs.
  const records = agents.map(
    (patch, i): RecordView => ({
      id: `w1:p${i + 1}`,
      workspaceId: "w1",
      harness: "claude",
      status: "idle",
      seq: 1,
      cwd: "/home/sample/project",
      unread: false,
      runner: agentOf(record({})).runner,
      ...patch,
    }),
  );
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: records,
  });
  const models: ModelChoice[] = [
    {
      id: "opus",
      model: "claude-opus-5-5",
      efforts: ["low", "high"],
      defaultEffort: null,
    },
    { id: "plain", model: "plain", efforts: [], defaultEffort: null },
  ];
  const listed: string[] = [];
  const runs: ProgramRun[] = [];
  const ask: ProgramAsker = async (program, target, cwd, run) => {
    listed.push(`${target.id} ${program} ${cwd}`);
    runs.push(run);
    return { models, commands: [] };
  };
  const server = { timeout() {} };
  const get = (pane: string, query = "") =>
    answerModels(
      new Request(`http://127.0.0.1/${query}`),
      server,
      { machine: "storm", pane },
      store,
      [local],
      ask,
    );
  return { get, listed, runs, store, ask };
}

/** config.yaml's default profiles, and four of its own after them. */
const PROFILES: Record<string, ProfileConfig> = {
  ...DEFAULT_PROFILES,
  "claude-work": {
    harness: "claude",
    command: "claude-work",
    args: ["--flag"],
    env: { CLAUDE_CONFIG_DIR: "/home/sample/.claude-work" },
    permissionMode: null,
  },
  "pi-router": {
    harness: "pi",
    command: "pi",
    args: [],
    env: { PI_CODING_AGENT_DIR: "/home/sample/.pi-router" },
    permissionMode: null,
  },
  meta: { ...(DEFAULT_PROFILES.claude as ProfileConfig) },
  "meta-codex": { ...(DEFAULT_PROFILES.codex as ProfileConfig) },
};

/** A runner's Claude agent with the profile `profile`, in a store with PROFILES. */
function withProfiles(profile = "claude") {
  const runner = agentOf(
    record({
      harness: "claude",
      profile: { name: profile, command: "claude", args: [], env: {} },
      cwd: "/home/sample/project",
      model: "opus",
      context: { tokens: 5, window: 1_000_000 },
    }),
  );
  const found = setup([{ ...runner, id: "w1:p1" }]);
  found.store.setConfig({ ...DEFAULT_CONFIG, profiles: PROFILES }, null);
  return found;
}

test("GET models answers the program's models", async () => {
  const { get, listed } = setup([{}]);
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  const answer = await res.json();
  expect(answer.program).toBe("claude");
  expect(answer.current).toEqual({ model: null, effort: null });
  expect(answer.models.map((m: ModelChoice) => m.id)).toEqual([
    "opus",
    "plain",
  ]);
  expect(listed).toEqual(["local claude /home/sample/project"]);
});

test("GET models names a runner's settings from its record", async () => {
  const runner = agentOf(
    record({ harness: "claude", model: "opus", effort: "high" }),
  );
  const { get } = setup([{ ...runner, id: "w1:p1" }]);
  const answer = await (await get("w1:p1")).json();
  expect(answer.current).toEqual({ model: "opus", effort: "high" });
});

test("Only Claude, Codex, Pi, and Antigravity have a model switch", async () => {
  const { get, listed } = setup([{ harness: "omp" }]);
  expect((await get("w1:p1")).status).toBe(409);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});

test("GET models names the other profiles, also one of the agent's own harness, and each model's window", async () => {
  const { get } = withProfiles();
  const answer = await (await get("w1:p1")).json();
  expect(answer.profiles).toEqual([
    { name: "codex", harness: "codex" },
    { name: "pi", harness: "pi" },
    { name: "antigravity", harness: "antigravity" },
    { name: "claude-work", harness: "claude" },
    { name: "pi-router", harness: "pi" },
  ]);
  // A Pi agent does not get Antigravity in its switch targets.
  const piAgent = agentOf(
    record({
      harness: "pi",
      profile: { name: "pi", command: "pi", args: [], env: {} },
      cwd: "/home/sample/project",
    }),
  );
  const piOnly = setup([{ ...piAgent, id: "w1:pi" }]);
  piOnly.store.setConfig({ ...DEFAULT_CONFIG, profiles: PROFILES }, null);
  const piAnswer = await (await piOnly.get("w1:pi")).json();
  expect(piAnswer.profiles.map((p: { name: string }) => p.name)).not.toContain(
    "antigravity",
  );
  // The record named "opus" with its window. No record named "plain".
  expect(
    answer.models.map((m: { id: string; window: number | null }) => [
      m.id,
      m.window,
    ]),
  ).toEqual([
    ["opus", 1_000_000],
    ["plain", null],
  ]);
});

test("GET models of another profile asks its program with its command, arguments, and variables, in the agent's folder", async () => {
  const { get, listed, runs, store } = withProfiles();
  // A Pi agent's record named the window of Pi's "plain".
  store.recordClosedRunner(
    "local",
    agentOf(
      record({
        id: "w1:p2",
        harness: "pi",
        model: "plain",
        context: { tokens: 5, window: 1_048_576 },
        closed: { at: 1000, by: "exit", reason: "", turn: false, call: null },
      }),
    ),
    "alpha",
  );
  const res = await get("w1:p1", "?profile=pi-router");
  expect(res.status).toBe(200);
  const answer = await res.json();
  expect(Object.keys(answer)).toEqual(["program", "models"]);
  expect(answer.program).toBe("pi");
  // A Pi model's window comes from Pi's records, not from Claude's.
  expect(answer.models[0]).toEqual({
    id: "opus",
    model: "claude-opus-5-5",
    efforts: ["low", "high"],
    defaultEffort: null,
    window: null,
  });
  expect(answer.models[1].window).toBe(1_048_576);
  expect(listed).toEqual(["local pi /home/sample/project"]);
  // Its own config folder, not the agent's.
  expect(runs).toEqual([
    {
      command: "pi",
      args: [],
      env: { PI_CODING_AGENT_DIR: "/home/sample/.pi-router" },
    },
  ]);
});

test("GET models of the agent's own profile answers as without it, and of an unknown one 400", async () => {
  const { get, listed } = withProfiles();
  const own = await (await get("w1:p1", "?profile=claude")).json();
  expect(own.program).toBe("claude");
  expect(own.profiles).toHaveLength(5);
  expect((await get("w1:p1", "?profile=gone")).status).toBe(400);
  expect((await get("w1:p1", "?profile=")).status).toBe(400);
  expect(listed).toEqual(["local claude /home/sample/project"]);
});

test("pickedProfile answers the profile, the model, and the effort that its program offers, or the error", async () => {
  const { store, ask, runs } = withProfiles();
  const agent = store.agent("local", "w1:p1");
  if (!agent) throw new Error("no agent");
  const pick = async (body: object) => {
    const picked = await pickedProfile(body, local, agent, store, ask);
    return picked instanceof Response
      ? `${picked.status} ${(await picked.json()).error}`
      : picked;
  };
  expect(
    await pick({ profile: "claude-work", model: "opus", effort: "high" }),
  ).toEqual({
    name: "claude-work",
    profile: {
      harness: "claude",
      command: "claude-work",
      args: ["--flag"],
      env: { CLAUDE_CONFIG_DIR: "/home/sample/.claude-work" },
      permissionMode: null,
    },
    model: "opus",
    effort: "high",
    // The agent's own record named the window of Claude's opus.
    window: 1_000_000,
  });
  expect(runs.at(-1)).toEqual({
    command: "claude-work",
    args: ["--flag"],
    env: { CLAUDE_CONFIG_DIR: "/home/sample/.claude-work" },
  });
  expect(await pick({ profile: "codex", model: "plain" })).toMatchObject({
    name: "codex",
    model: "plain",
    effort: null,
    window: null,
  });
  // The runner refuses the agent's own profile, after its answer to a resend.
  expect(
    await pick({ profile: "claude", model: "opus", effort: "high" }),
  ).toMatchObject({ name: "claude" });
  expect(await pick({ profile: "gone", model: "opus" })).toBe(
    "400 profile must be one of claude, codex, pi, antigravity, claude-work, pi-router, meta, meta-codex",
  );
  expect(await pick({ profile: "codex" })).toBe(
    "400 model must be the ID of a model",
  );
  expect(await pick({ profile: "codex", model: "sonnet" })).toBe(
    "400 codex offers no model sonnet",
  );
  expect(await pick({ profile: "codex", model: "opus", effort: "max" })).toBe(
    "400 the effort of opus must be one of low, high",
  );
  expect(await pick({ profile: "codex", model: "plain", effort: "low" })).toBe(
    "400 plain takes no effort",
  );
});

test("GET models of another profile answers 502 when its program fails", async () => {
  const { store } = withProfiles();
  const res = await answerModels(
    new Request("http://127.0.0.1/?profile=codex"),
    { timeout() {} },
    { machine: "storm", pane: "w1:p1" },
    store,
    [local],
    async () => {
      throw new Error("codex ended without its answer");
    },
  );
  expect(res.status).toBe(502);
  expect((await res.json()).error).toBe("codex ended without its answer");
});

test("A harness switch stays on its side: a meta agent moves only onto a meta profile, and any other agent onto none", async () => {
  const listedNames = async (found: ReturnType<typeof withProfiles>) =>
    (await (await found.get("w1:p1")).json()).profiles.map(
      (p: { name: string }) => p.name,
    );
  const pickError = async (
    found: ReturnType<typeof withProfiles>,
    profile: string,
  ) => {
    const agent = found.store.agent("local", "w1:p1");
    if (!agent) throw new Error("no agent");
    const picked = await pickedProfile(
      { profile, model: "opus", effort: "high" },
      local,
      agent,
      found.store,
      found.ask,
    );
    return (await (picked as Response).json()).error;
  };

  const plain = withProfiles();
  expect(await listedNames(plain)).toEqual([
    "codex",
    "pi",
    "antigravity",
    "claude-work",
    "pi-router",
  ]);
  const onto = await plain.get("w1:p1", "?profile=meta-codex");
  expect(onto.status).toBe(400);
  expect((await onto.json()).error).toBe(
    "a harness switch moves no agent onto the meta profile meta-codex",
  );
  expect(await pickError(plain, "meta")).toBe(
    "a harness switch moves no agent onto the meta profile meta",
  );

  const meta = withProfiles("meta");
  expect(await listedNames(meta)).toEqual(["meta-codex"]);
  expect((await meta.get("w1:p1", "?profile=meta-codex")).status).toBe(200);
  for (const profile of ["claude", "codex"]) {
    expect(await pickError(meta, profile)).toBe(
      `a meta agent switches only onto a meta profile, such as meta-codex, not ${profile}`,
    );
  }
  // No program was asked for a switch that cannot happen.
  expect(plain.runs).toHaveLength(1);
  expect(meta.runs).toHaveLength(2);
});

test("GET approver models lists the models of claude and codex that an approver can be, with their efforts, and leaves out a program that fails", async () => {
  const asked: string[] = [];
  const lists: Record<string, ModelChoice[]> = {
    claude: [
      {
        id: "opus",
        model: "claude-opus-5-5",
        efforts: ["low", "x-high", "high"],
        defaultEffort: "high",
      },
      {
        id: "default",
        model: "claude-sonnet-5-5",
        efforts: ["high"],
        defaultEffort: null,
      },
      {
        id: "haiku",
        model: "claude-haiku-5-5",
        efforts: [],
        defaultEffort: null,
      },
    ],
    codex: [
      {
        id: "gpt-6-luna",
        model: "gpt-6-luna",
        efforts: ["medium"],
        defaultEffort: "medium",
      },
    ],
  };
  let failing = "";
  const ask: ProgramAsker = async (program, target, cwd, run) => {
    asked.push(
      `${target.id} ${program} ${cwd} ${run.command} ${run.args.length}`,
    );
    if (program === failing) throw new Error(`${program} is not installed`);
    return { models: lists[program] ?? [], commands: [] };
  };
  const get = (machine = "storm") =>
    answerApproverModels(
      new Request("http://127.0.0.1/"),
      { timeout() {} },
      machine,
      [local],
      ask,
    );
  const res = await get();
  // The program by its name and no folder, as the approver's call runs it.
  expect(asked).toEqual([
    "local claude undefined claude 0",
    "local codex undefined codex 0",
  ]);
  expect(await res.json()).toEqual([
    {
      program: "claude",
      models: [
        {
          id: "opus",
          model: "claude-opus-5-5",
          efforts: ["low", "high"],
          defaultEffort: "high",
        },
      ],
    },
    { program: "codex", models: lists.codex },
  ]);
  failing = "codex";
  expect(((await (await get()).json()) as unknown[]).length).toBe(1);
  expect((await get("nowhere")).status).toBe(404);
  lists.claude = [];
  const none = await get();
  expect(none.status).toBe(200);
  expect(await none.json()).toEqual([{ program: "claude", models: [] }]);
});
