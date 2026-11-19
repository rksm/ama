import { expect, test } from "bun:test";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import { record } from "./fixtures/record.ts";
import { answerModels } from "./models.ts";
import type { ModelChoice, ProgramAsker } from "./programs.ts";
import { agentOf } from "./records.ts";
import { Store } from "./state.ts";

// The routes

const local: Target = { id: "local", label: "storm", ssh: null };

/** Agents in workspace w1 of this machine. */
function setup(agents: Partial<HerdrAgent>[]) {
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
    return { models, commands: [] };
  };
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
  return { get, listed };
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
  const { get } = setup([{ ...runner, pane_id: "w1:p1" }]);
  const answer = await (await get("w1:p1")).json();
  expect(answer.current).toEqual({ model: "opus", effort: "high" });
});

test("Only Claude, Codex, and Pi have a model switch", async () => {
  const { get, listed } = setup([{ agent: "omp" }]);
  expect((await get("w1:p1")).status).toBe(409);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});
