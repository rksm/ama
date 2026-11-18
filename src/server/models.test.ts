import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import { record } from "./fixtures/record.ts";
import { answerModels, switchCommands, switchModel } from "./models.ts";
import type { ModelChoice, ProgramAsker } from "./programs.ts";
import { agentOf } from "./records.ts";
import { Store } from "./state.ts";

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

/** A screen of the live tests, as an ANSI read. */
const screen = (name: string) =>
  readFileSync(
    join(import.meta.dir, "fixtures/screens", `${name}.ansi`),
    "utf8",
  );

/**
 * Agents in workspace w1 of this machine. Each ask waits for `hold`. The
 * reads of a pane's screen answer `screens` in turn, and then a screen
 * without a dialog.
 */
function setup(
  agents: Partial<HerdrAgent>[],
  hold?: Promise<void>,
  screens: string[] = [],
) {
  const store = new Store(7, [local]);
  // Without a session, the transcript's model is unknown, and no read runs.
  const herdr = agents.map(
    (patch, i): HerdrAgent => ({
      pane_id: `w1:p${i + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      state_change_seq: 1,
      cwd: "/home/sample/project",
      ...patch,
    }),
  );
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: herdr,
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
  const ask: ProgramAsker = async (program, target, cwd) => {
    listed.push(`${target.id} ${program} ${cwd}`);
    await hold;
    return { models, commands: [] };
  };
  const prompts: string[] = [];
  const client = {
    async promptAgent(_target: Target, pane: string, text: string) {
      prompts.push(`${pane} ${text}`);
    },
    async readPane() {
      return screens.shift() ?? "";
    },
    async sendKeys(_target: Target, pane: string, keys: string[]) {
      prompts.push(`${pane} keys ${keys.join(" ")}`);
    },
    async snapshot() {
      return { agents: herdr };
    },
  } as unknown as ActionClient;
  const server = { timeout() {} };
  const get = (pane: string) =>
    answerModels(
      new Request("http://127.0.0.1/"),
      server,
      { machine: "storm", pane },
      store,
      [local],
      ask,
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
      ask,
      { command: 1, dialog: 20, poll: 5 },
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
  expect(listed).toEqual(["local claude /home/sample/project"]);
});

test("GET models names a runner's settings from its record", async () => {
  const runner = agentOf(
    record({ harness: "claude", model: "opus", effort: "high" }),
  );
  const { get } = setup([{ ...runner, pane_id: "w1:p1" }]);
  const answer = await (await get("w1:p1")).json();
  expect(answer.current).toEqual({ model: "opus", effort: "high" });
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

test("A switch confirms Claude Code's question after /model, and stops at another dialog", async () => {
  const switched = { model: "opus", effort: "high" };
  // The question shows a moment after the command.
  const asked = setup([{}], undefined, ["", screen("claude-switch-model")]);
  expect((await asked.post("w1:p1", switched)).status).toBe(200);
  expect(asked.prompts).toEqual([
    "w1:p1 /model opus",
    "w1:p1 keys enter",
    "w1:p1 /effort high",
  ]);

  const other = setup([{}], undefined, [screen("claude-permission-bash")]);
  expect((await other.post("w1:p1", switched)).status).toBe(409);
  expect(other.prompts).toEqual(["w1:p1 /model opus"]);

  // Codex and Pi ask nothing, so no read looks for a dialog.
  const codex = setup([{ agent: "codex" }], undefined, [
    screen("claude-switch-model"),
  ]);
  expect((await codex.post("w1:p1", switched)).status).toBe(200);
  expect(codex.prompts).toEqual(["w1:p1 /model opus --reasoning=high"]);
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

test("a model switch takes the agent's lock only to type, not while it asks", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { post, listed } = setup([{}], hold);
  const plain = { model: "plain", effort: null };
  const first = post("w1:p1", plain);
  const second = post("w1:p1", plain);
  await Bun.sleep(5);
  // Both ask, so neither holds the lock while the program answers.
  expect(listed).toHaveLength(2);
  release();
  // The first types, and the second finds the lock taken.
  expect([(await first).status, (await second).status]).toEqual([200, 409]);
});
