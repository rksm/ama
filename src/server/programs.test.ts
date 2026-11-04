import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import {
  type AgentCommand,
  answerCommands,
  claudeInfo,
  codexInfo,
  type ProgramAsker,
  piInfo,
  talk,
  withBuiltIn,
} from "./programs.ts";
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

test("talk runs the program in the folder, keeps its input open, and stops it after the answer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "programs-")));
  const started = Date.now();
  // Answers only after it read the request, then would wait 30 s.
  const folder = await talk(
    "stand-in",
    null,
    dir,
    `sh -c 'read -r line; printf "{\\"pwd\\":\\"%s\\"}\\n" "$PWD"; sleep 30'`,
    [{ type: "ask" }],
    (line) => (typeof line.pwd === "string" ? line.pwd : undefined),
  );
  expect(folder).toBe(dir);
  expect(Date.now() - started).toBeLessThan(10_000);
});

// The commands route

const local: Target = { id: "local", label: "storm", ssh: null };

function setup(agents: Partial<HerdrAgent>[]) {
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: agents.map((patch, i) => ({
      pane_id: `w1:p${i + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      state_change_seq: 1,
      cwd: "/home/sample/project",
      ...patch,
    })),
  });
  const asked: string[] = [];
  const ask: ProgramAsker = async (program, target, cwd) => {
    asked.push(`${target.id} ${program} ${cwd}`);
    return {
      models: [],
      commands: [{ name: "/compact", description: "Compact" }],
    };
  };
  const get = (pane: string) =>
    answerCommands(
      new Request("http://127.0.0.1/"),
      { timeout() {} },
      { machine: "storm", pane },
      store,
      [local],
      ask,
    );
  return { get, asked };
}

test("GET commands answers the commands of the agent's program in its folder", async () => {
  const { get, asked } = setup([{}]);
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([
    { name: "/compact", description: "Compact" },
  ]);
  expect(asked).toEqual(["local claude /home/sample/project"]);
});

test("An agent of another program has no commands", async () => {
  const { get, asked } = setup([{ agent: "omp" }]);
  expect(await (await get("w1:p1")).json()).toEqual([]);
  expect((await get("w1:p9")).status).toBe(404);
  expect(asked).toEqual([]);
});
