import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickModel } from "../runner/antigravity.ts";
import { FAKE_HARNESS } from "../runner/fake.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import type { MachineClient, RunnerAnswer, Target } from "./machine.ts";
import {
  type AgentCommand,
  answerCommands,
  antigravityInfo,
  askProgram,
  claudeInfo,
  codexInfo,
  commandsOf,
  type ProgramAsker,
  piInfo,
  programRun,
  talk,
  withBuiltIn,
} from "./programs.ts";
import { agentOf, type RecordView } from "./records.ts";
import { Store } from "./state.ts";

// The fixtures are the programs' real answers, cut down to a few models,
// commands, and the fields the parsers read, plus a few entries that are no
// commands.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "programs", name), "utf8"),
  );
const names = (commands: AgentCommand[]) => commands.map((c) => c.name);

test("Claude's models leave out its default, and name the model they resolve to", () => {
  const { models } = claudeInfo(fixture("claude.json"));
  expect(models.map((m) => [m.id, m.model])).toEqual([
    ["opus", "claude-opus-5-5"],
    ["claude-fable-5-1[1m]", "claude-fable-5-1"],
    ["sonnet", "claude-sonnet-5-5"],
    ["haiku", "claude-haiku-5-5"],
  ]);
  expect(models[0]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(models[0]?.defaultEffort).toBeNull();
});

test("Claude's commands and skills come after a slash, then its terminal UI's commands", () => {
  const { commands } = claudeInfo(fixture("claude.json"));
  expect(names(commands).slice(0, 4)).toEqual([
    "/handoff",
    "/hyper:pr-fix-yolo",
    "/lessismore:lessismore",
    "/compact",
  ]);
  expect(commands[0]?.description).toStartWith("Compact the current");
  expect(names(commands)).toContain("/rewind");
  expect(names(commands)).not.toContain("/bad name");
});

test("A command keeps the file that its program names, Claude's built-in mark, and its aliases", () => {
  const codex = codexInfo([], fixture("codex-skills.json").data[0].skills);
  expect(codex.commands[0]?.path).toBe(
    "/home/sample/projects/ai/skillshare/skills/handoff/SKILL.md",
  );
  const pi = piInfo([], null, fixture("pi-commands.json")).commands;
  expect(pi.find((c) => c.name === "/skill:handoff")?.path).toBe(
    "/home/sample/.agents/skills/handoff/SKILL.md",
  );
  expect(
    commandsOf(
      [
        { name: "outline", description: "", aliases: ["code__outline", 3] },
        { name: "compact", description: "", builtin: true },
        { name: "odd", description: "", path: "relative/SKILL.md" },
        {
          name: "mcp",
          description: "",
          sourceInfo: { path: "builtin:mcp", source: "builtin" },
        },
      ],
      "/",
    ),
  ).toEqual([
    { name: "/outline", description: "", aliases: ["code__outline"] },
    { name: "/compact", description: "", builtin: true },
    { name: "/odd", description: "" },
    { name: "/mcp", description: "", builtin: true },
  ]);
});

test("Codex's models carry their efforts and default effort", () => {
  const { models } = codexInfo(
    [
      ...fixture("codex-models.json").data,
      { model: "codex-auto-review", hidden: true },
    ],
    [],
  );
  expect(models.map((m) => m.id)).toEqual([
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6-sol",
  ]);
  expect(models[0]).toEqual({
    id: "gpt-6.1-sol",
    model: "gpt-6.1-sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "low",
  });
});

test("only Codex models offering priority get a Fast choice", () => {
  const { models } = codexInfo(
    [
      { model: "a", serviceTiers: [{ id: "priority" }] },
      { model: "b", serviceTiers: [{ id: "ultrafast" }] },
      { model: "c" },
    ],
    [],
  );
  expect(models.filter((m) => m.fast).map((m) => m.id)).toEqual(["a"]);
});

test("Codex's skills are its enabled ones after a dollar sign, and its commands follow", () => {
  const { commands } = codexInfo(
    [],
    fixture("codex-skills.json").data[0].skills,
  );
  expect(names(commands).slice(0, 2)).toEqual(["$handoff", "/model"]);
  expect(names(commands)).not.toContain("$lessismore:lessismore");
});

test("Pi's models are the enabled ones, in their order, with the thinking levels Pi offers", () => {
  const { models } = piInfo(
    fixture("pi-models.json"),
    [
      "openrouter/~unbiased/pareto-latest",
      "openrouter/meta/muse-wonder",
      "anthropic/claude-fable-5",
      "openrouter/qwen/qwen3.8-flash",
      "openrouter/gone",
    ],
    [],
  );
  expect(models.map((m) => [m.id, m.efforts])).toEqual([
    // No reasoning: Pi offers only "off", so there is nothing to pick.
    ["openrouter/~unbiased/pareto-latest", []],
    [
      "openrouter/meta/muse-wonder",
      ["minimal", "low", "medium", "high", "xhigh", "max"],
    ],
    // Maps "off" to null, and maps xhigh and max.
    [
      "anthropic/claude-fable-5",
      ["minimal", "low", "medium", "high", "xhigh", "max"],
    ],
    // Without a map, xhigh and max are out.
    [
      "openrouter/qwen/qwen3.8-flash",
      ["off", "minimal", "low", "medium", "high"],
    ],
  ]);
});

test("Without enabled models, Pi's list holds every model it offers", () => {
  expect(piInfo(fixture("pi-models.json"), null, []).models).toHaveLength(5);
  expect(piInfo(fixture("pi-models.json"), [], []).models).toHaveLength(5);
});

test("Pi's commands are its extension commands, prompt templates, and skills, then its built-in ones", () => {
  const { commands } = piInfo([], null, fixture("pi-commands.json"));
  expect(names(commands).slice(0, 4)).toEqual([
    "/ponytail",
    "/mcp",
    "/skill:handoff",
    "/settings",
  ]);
  // Its own /mcp gives way to the extension's.
  expect(names(commands).filter((n) => n === "/mcp")).toHaveLength(1);
});

test("Antigravity's models group by family with efforts weakest first, and commands stay empty", () => {
  const real = readFileSync(
    join(import.meta.dir, "fixtures", "programs", "antigravity-models.txt"),
    "utf8",
  );
  const { models, commands } = antigravityInfo(real);
  expect(commands).toEqual([]);
  expect(models).toEqual([
    {
      id: "gemini-4-hydrogen",
      model: "gemini-4-hydrogen",
      efforts: ["xhigh"],
      defaultEffort: null,
    },
    {
      id: "gemini-4-neon",
      model: "gemini-4-neon",
      efforts: ["xhigh"],
      defaultEffort: null,
    },
    {
      id: "gemini-4-argon",
      model: "gemini-4-argon",
      efforts: ["high"],
      defaultEffort: null,
    },
    {
      id: "gemini-4-carbon",
      model: "gemini-4-carbon",
      efforts: ["high"],
      defaultEffort: null,
    },
    {
      id: "gemini-3.8-flash",
      model: "gemini-3.8-flash",
      efforts: ["high"],
      defaultEffort: null,
    },
    {
      id: "claude-fable-5-2",
      model: "claude-fable-5-2",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "claude-opus-5-5",
      model: "claude-opus-5-5",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "claude-sonnet-5-5",
      model: "claude-sonnet-5-5",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "claude-haiku-5-5",
      model: "claude-haiku-5-5",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "gpt-6-astra",
      model: "gpt-6-astra",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "gpt-6-astra-fast",
      model: "gpt-6-astra-fast",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "gpt-5.6-luna",
      model: "gpt-5.6-luna",
      efforts: [],
      defaultEffort: null,
    },
    {
      id: "grok-4.7",
      model: "grok-4.7",
      efforts: [],
      defaultEffort: null,
    },
  ]);

  // Every choice that the model switch offers is accepted by pickModel.
  const gatewayIds = real
    .trim()
    .split("\n")
    .filter((l) => l.includes("\t"))
    .map((l) => l.split("\t")[0] as string);
  const gateway = [
    {
      id: "model",
      currentValue: gatewayIds[0] as string,
      options: gatewayIds.map((value) => ({ value })),
    },
  ];
  for (const choice of models) {
    const picked =
      choice.efforts.length > 0
        ? choice.efforts.map((e) => pickModel(choice.id, e, gateway).model)
        : [pickModel(choice.id, null, gateway).model];
    for (const id of picked) expect(gatewayIds).toContain(id);
  }

  // Multiple efforts per family come out weakest first, regardless of input order.
  const grouped = antigravityInfo(
    [
      "Fetching available models...",
      "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
      "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
      "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
      "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
      "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
    ].join("\n"),
  );
  expect(grouped.models).toEqual([
    {
      id: "gemini-3.8-flash",
      model: "gemini-3.8-flash",
      efforts: ["low", "medium", "high"],
      defaultEffort: null,
    },
    {
      id: "gemini-4-hydrogen",
      model: "gemini-4-hydrogen",
      efforts: ["low", "xhigh"],
      defaultEffort: null,
    },
    {
      id: "gpt-oss-120b",
      model: "gpt-oss-120b",
      efforts: ["medium"],
      defaultEffort: null,
    },
  ]);
});

test("The built-in commands follow the program's list, without the ones it names", () => {
  const listed = [{ name: "/mcp", description: "from an extension" }];
  const builtIn = [
    { name: "/model", description: "Select a model" },
    { name: "/mcp", description: "Manage MCP servers" },
  ];
  expect(withBuiltIn(listed, builtIn)).toEqual([
    { name: "/mcp", description: "from an extension" },
    { name: "/model", description: "Select a model" },
  ]);
});

/** The temp folders of the tests, which each test's end removes. */
const dirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "programs-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("talk runs the program in the folder, keeps its input open, and stops it after the answer", async () => {
  const dir = tempDir();
  const started = Date.now();
  // Answers only after it read the request, then would wait 30 s.
  const folder = await talk(
    "stand-in",
    null,
    dir,
    {
      command: "sh",
      args: ["-c", `read -r line; printf '{"pwd":"%s"}\\n' "$PWD"; sleep 30`],
      env: {},
    },
    [{ type: "ask" }],
    (line) => (typeof line.pwd === "string" ? line.pwd : undefined),
  );
  expect(folder).toBe(dir);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("talk gives the program its profile's variables, but never in a process's arguments, here or over SSH", async () => {
  const dir = tempDir();
  const seen = join(dir, "ssh-args");
  // Stands in for ssh: notes its arguments, and runs them as a remote shell.
  const ssh = [
    "sh",
    "-c",
    `printf '%s ' "$@" > ${seen}; exec sh -c "$*"`,
    "ssh",
  ];
  const run = {
    command: "sh",
    args: ["-c", `read -r line; printf '{"key":"%s"}\n' "$SECRET_KEY"`],
    env: { SECRET_KEY: "sk-secret" },
  };
  for (const via of [null, ssh]) {
    const key = await talk("stand-in", via, dir, run, [{}], (line) =>
      typeof line.key === "string" ? line.key : undefined,
    );
    expect(key).toBe("sk-secret");
  }
  expect(readFileSync(seen, "utf8")).not.toContain("sk-secret");
});

test("A runner's agent asks its profile's command, with its arguments and variables, in its config folder", () => {
  const profiles = {
    ...DEFAULT_CONFIG.profiles,
    work: {
      harness: "claude" as const,
      command: "claude-work",
      args: ["--flag"],
      env: { KEY: "value" },
      permissionMode: null,
    },
  };
  const agent = (patch: Partial<RecordView>): RecordView => ({
    id: "a1",
    workspaceId: "w1",
    status: "idle",
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
    ...patch,
  });
  const runner = (profile: string): RecordView =>
    agent({
      harness: "claude",
      conversation: {
        source: "ama:claude",
        agent: "claude",
        kind: "id",
        value: "s1",
        configDir: "/home/r/.claude-work",
      } as RecordView["conversation"],
      runner: { profile, parent: null } as RecordView["runner"],
    });
  expect(programRun(runner("work"), profiles)).toEqual({
    command: "claude-work",
    args: ["--flag"],
    env: { CLAUDE_CONFIG_DIR: "/home/r/.claude-work", KEY: "value" },
  });
  // A profile that config.yaml no longer names runs the program by its name.
  expect(programRun(runner("gone"), profiles)).toEqual({
    command: "claude",
    args: [],
    env: { CLAUDE_CONFIG_DIR: "/home/r/.claude-work" },
  });
  // So does an agent whose profile config.yaml never named.
  expect(programRun(agent({ harness: "codex" }), profiles)).toEqual({
    command: "codex",
    args: [],
    env: {},
  });
  // Antigravity's binary is agy, not the harness's name.
  expect(programRun(agent({ harness: "antigravity" }), {})).toEqual({
    command: "agy",
    args: [],
    env: {},
  });
});

test("askProgram runs the command with the arguments and variables of the run", async () => {
  const dir = tempDir();
  const command = join(dir, "fake claude");
  // Answers initialize with one model, named after its variable and its first argument.
  writeFileSync(
    command,
    `#!/bin/sh
read -r line
printf '{"type":"control_response","response":{"request_id":"info","subtype":"success","response":{"models":[{"value":"%s:%s"}]}}}\n' "$CLAUDE_CONFIG_DIR" "$1"
`,
  );
  chmodSync(command, 0o755);
  const info = await askProgram(
    "claude",
    { id: "run-test", label: "run-test", ssh: null },
    dir,
    { command, args: ["--flag"], env: { CLAUDE_CONFIG_DIR: "/c/work's" } },
  );
  expect(info.models.map((m) => m.id)).toEqual(["/c/work's:--flag"]);
});

test("askProgram keeps Pi to the enabled models of the config folder that the run's PI_CODING_AGENT_DIR names", async () => {
  const dir = tempDir();
  const config = join(dir, "pi-router");
  mkdirSync(config);
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({ enabledModels: ["router/b"] }),
  );
  const command = join(dir, "fake pi");
  // Answers the two requests of its RPC mode with two models and no commands.
  writeFileSync(
    command,
    `#!/bin/sh
read -r line
printf '%s\n' '{"type":"response","id":"models","success":true,"data":{"models":[{"provider":"router","id":"a"},{"provider":"router","id":"b"}]}}'
read -r line
printf '%s\n' '{"type":"response","id":"commands","success":true,"data":{"commands":[]}}'
`,
  );
  chmodSync(command, 0o755);
  const info = await askProgram(
    "pi",
    { id: "pi-test", label: "pi-test", ssh: null },
    dir,
    { command, args: [], env: { PI_CODING_AGENT_DIR: config } },
  );
  expect(info.models.map((m) => m.id)).toEqual(["router/b"]);
});

test("askProgram runs agy models without the profile's acp args, with its env, here and over SSH", async () => {
  const dir = tempDir();
  const seen = join(dir, "ssh-args");
  const ssh = [
    "sh",
    "-c",
    `printf '%s ' "$@" > ${seen}; exec sh -c "$*"`,
    "ssh",
  ];
  const command = join(dir, "fake agy");
  // Refuses any argument other than "models", as the real top-level agy refuses --gemini-dir.
  writeFileSync(
    command,
    `#!/bin/sh
if [ "$#" -ne 1 ] || [ "$1" != "models" ]; then
  echo "unexpected args: $*" >&2
  exit 2
fi
echo "Fetching available models..." >&2
printf '%s-high\\tTest (High)\\n' "$MODEL_PREFIX"
printf 'claude-opus-5-5\\tclaude-opus-5-5\\n'
`,
  );
  chmodSync(command, 0o755);
  for (const [id, via] of [
    ["agy-local", null],
    ["agy-ssh", ssh],
  ] as const) {
    const info = await askProgram(
      "antigravity",
      { id, label: id, ssh: via ? [...via] : null },
      dir,
      {
        command,
        args: ["--gemini-dir", "/tmp/other"],
        env: { MODEL_PREFIX: "gemini-3.8-flash", SECRET_KEY: "sk-agy-secret" },
      },
    );
    expect(info).toEqual({
      models: [
        {
          id: "gemini-3.8-flash",
          model: "gemini-3.8-flash",
          efforts: ["high"],
          defaultEffort: null,
        },
        {
          id: "claude-opus-5-5",
          model: "claude-opus-5-5",
          efforts: [],
          defaultEffort: null,
        },
      ],
      commands: [],
    });
  }
  expect(readFileSync(seen, "utf8")).not.toContain("sk-agy-secret");
});

test("askProgram asks the fake harness of the checks, which answers with its models and commands", async () => {
  const info = await askProgram(
    "fake",
    { id: "fake-test", label: "fake-test", ssh: null },
    tmpdir(),
    { command: process.execPath, args: [FAKE_HARNESS], env: {} },
  );
  expect(info.models.map((m) => m.id)).toEqual(["quick", "slow"]);
  expect(names(info.commands)).toEqual(["/compact"]);
});

// The commands route

const local: Target = { id: "local", label: "storm", ssh: null };

function setup(
  agents: Partial<RecordView>[],
  runnerAnswer?: RunnerAnswer | Error,
) {
  const store = new Store([local]);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: agents.map((patch, i) => ({
      id: `w1:p${i + 1}`,
      workspaceId: "w1",
      harness: "claude",
      status: "idle",
      seq: 1,
      cwd: "/home/sample/project",
      unread: false,
      runner: agentOf(record({})).runner,
      ...patch,
    })),
  });
  const asked: string[] = [];
  const ask: ProgramAsker = async (program, target, cwd) => {
    asked.push(`${target.id} ${program} ${cwd}`);
    return {
      models: [],
      commands: [
        { name: "/compact", description: "Compact" },
        { name: "/status", description: "Status", terminal: true },
      ],
    };
  };
  const called: { id: string; request: Record<string, unknown> }[] = [];
  const machine: MachineClient = {
    async call(id, request) {
      called.push({ id, request });
      if (runnerAnswer instanceof Error) throw runnerAnswer;
      return runnerAnswer ?? { ok: true, commands: [] };
    },
    async run() {
      return "";
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
  const machines = new Map([["local", machine]]);
  const get = (pane: string) =>
    answerCommands(
      new Request("http://127.0.0.1/"),
      { timeout() {} },
      { machine: "storm", pane },
      store,
      [local],
      ask,
      machines,
    );
  return { get, asked, called };
}

test("GET commands answers the commands of the agent's program in its folder that work without the terminal UI", async () => {
  const { get, asked } = setup([{}]);
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  expect(names(await res.json())).toEqual(["/compact"]);
  expect(asked).toEqual(["local claude /home/sample/project"]);
});

test("GET commands asks an Antigravity agent's runner instead of the probe", async () => {
  const { get, asked, called } = setup([{ harness: "antigravity" }], {
    ok: true,
    commands: [
      { name: "compact", description: "Compact now" },
      { name: "cleanup", description: "Clean up" },
      { name: "bad name", description: "Ignored" },
    ],
  });
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([
    { name: "/compact", description: "Compact now" },
    { name: "/cleanup", description: "Clean up" },
  ]);
  expect(asked).toEqual([]);
  expect(called).toEqual([{ id: "w1:p1", request: { type: "commands" } }]);

  // An older runner that does not know `commands` yet leaves the list empty.
  const older = setup([{ harness: "antigravity" }], {
    ok: false,
    error: "unknown_request",
    message: 'no request "commands"',
  });
  expect(await (await older.get("w1:p1")).json()).toEqual([]);

  const failed = setup([{ harness: "antigravity" }], {
    ok: false,
    error: "not_open",
    message: "closed",
  });
  expect((await failed.get("w1:p1")).status).toBe(502);
});

test("The tables mark the commands of the terminal UI, all but what a runner's adapter takes", () => {
  const terminal = (commands: AgentCommand[]) =>
    commands.filter((c) => c.terminal).map((c) => c.name);
  // Claude's own list holds what the SDK takes.
  const claude = claudeInfo(fixture("claude.json")).commands;
  expect(names(claude.filter((c) => !c.terminal))).toContain("/compact");
  expect(terminal(claude)).toContain("/rewind");
  // Codex takes its skills and the commands of the adapter's table.
  const codex = codexInfo(
    [],
    fixture("codex-skills.json").data[0].skills,
  ).commands;
  expect(names(codex.filter((c) => !c.terminal))).toEqual([
    "$handoff",
    "/compact",
  ]);
  // Pi takes its extension commands, prompt templates, and skills.
  const pi = piInfo([], null, fixture("pi-commands.json")).commands;
  expect(names(pi.filter((c) => !c.terminal))).toEqual([
    "/ponytail",
    "/mcp",
    "/skill:handoff",
  ]);
  expect(terminal(pi)).toContain("/compact");
});

test("An agent of another program has no commands", async () => {
  const { get, asked } = setup([{ harness: "omp" }]);
  expect(await (await get("w1:p1")).json()).toEqual([]);
  expect((await get("w1:p9")).status).toBe(404);
  expect(asked).toEqual([]);
});
