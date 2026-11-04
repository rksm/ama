import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import {
  answerModels,
  claudeChoices,
  codexChoices,
  type ModelChoice,
  type ModelLister,
  piChoices,
  switchCommands,
  switchModel,
} from "./models.ts";
import { Store } from "./state.ts";

// The fixtures are the programs' real answers, cut down to a few models and
// the fields the parsers read.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "models", name), "utf8"),
  );

test("Claude's models leave out its default, and name the model they resolve to", () => {
  const models = claudeChoices(fixture("claude.json"));
  expect(models.map((m) => [m.id, m.model])).toEqual([
    ["opus", "claude-opus-5-5"],
    ["claude-fable-5-1[1m]", "claude-fable-5-1"],
    ["sonnet", "claude-sonnet-5-5"],
    ["haiku", "claude-haiku-5-5"],
  ]);
  expect(models[0]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(models[0]?.defaultEffort).toBeNull();
});

test("Codex's models carry their efforts and default effort", () => {
  const models = codexChoices([
    ...fixture("codex.json").data,
    { model: "codex-auto-review", hidden: true },
  ]);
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

test("Pi's models are the enabled ones, in their order, with the thinking levels Pi offers", () => {
  const models = piChoices(fixture("pi.json"), [
    "openrouter/~unbiased/pareto-latest",
    "openrouter/meta/muse-wonder",
    "anthropic/claude-fable-5",
    "openrouter/qwen/qwen3.8-flash",
    "openrouter/gone",
  ]);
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
  expect(piChoices(fixture("pi.json"), null)).toHaveLength(5);
  expect(piChoices(fixture("pi.json"), [])).toHaveLength(5);
});

test("Each program gets its own slash commands", () => {
  expect(switchCommands("claude", "opus", "high")).toEqual([
    "/model opus",
    "/effort high",
  ]);
  expect(switchCommands("claude", "opus", null)).toEqual(["/model opus"]);
  expect(switchCommands("codex", "gpt-6-luna", "xhigh")).toEqual([
    "/model gpt-6-luna --reasoning=xhigh",
  ]);
  expect(switchCommands("pi", "openrouter/meta/muse-wonder", "low")).toEqual([
    "/model openrouter/meta/muse-wonder",
    "/thinking low",
  ]);
});

// The routes

const local: Target = { id: "local", label: "storm", ssh: null };

function setup(agents: Partial<HerdrAgent>[]) {
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    // Without a session, the transcript's model is unknown, and no read runs.
    agents: agents.map((patch, i) => ({
      pane_id: `w1:p${i + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      state_change_seq: 1,
      ...patch,
    })),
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
  const list: ModelLister = async (program, target) => {
    listed.push(`${target.id} ${program}`);
    return models;
  };
  const prompts: string[] = [];
  const client = {
    async promptAgent(_target: Target, pane: string, text: string) {
      prompts.push(`${pane} ${text}`);
    },
  } as ActionClient;
  const server = { timeout() {} };
  const get = (pane: string) =>
    answerModels(
      new Request("http://127.0.0.1/"),
      server,
      { machine: "storm", pane },
      store,
      [local],
      list,
    );
  const post = (pane: string, body: object) =>
    switchModel(
      new Request("http://127.0.0.1/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      server,
      { machine: "storm", pane },
      store,
      [local],
      client,
      list,
    );
  return { get, post, listed, prompts };
}

test("GET models answers the program's models and the transcript's setting", async () => {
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
  expect(listed).toEqual(["local claude"]);
});

test("Only Claude, Codex, and Pi have a model switch", async () => {
  const { get, post, listed } = setup([{ agent: "omp" }]);
  expect((await get("w1:p1")).status).toBe(409);
  expect((await post("w1:p1", { model: "opus" })).status).toBe(409);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});

test("A switch types the commands of a model and effort from the list", async () => {
  const { post, prompts } = setup([{}, { agent_status: "done" }]);
  const res = await post("w1:p1", { model: "opus", effort: "high" });
  expect(res.status).toBe(200);
  expect(prompts).toEqual(["w1:p1 /model opus", "w1:p1 /effort high"]);
  // A model without efforts takes none.
  expect((await post("w1:p2", { model: "plain" })).status).toBe(200);
  expect(prompts.at(-1)).toBe("w1:p2 /model plain");
});

test("A switch refuses what the list does not hold, and a busy agent", async () => {
  const { post, prompts } = setup([{}, { agent_status: "working" }]);
  const refused = async (pane: string, body: object, status: number) =>
    expect((await post(pane, body)).status).toBe(status);
  await refused("w1:p1", { model: "opus\n/clear" }, 400);
  await refused("w1:p1", { model: "opus", effort: "max" }, 400);
  await refused("w1:p1", { model: "opus" }, 400);
  await refused("w1:p1", { model: "plain", effort: "low" }, 400);
  await refused("w1:p1", {}, 400);
  await refused("w1:p2", { model: "opus", effort: "high" }, 409);
  expect(prompts).toEqual([]);
});
