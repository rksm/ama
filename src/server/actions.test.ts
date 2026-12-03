import { expect, test } from "bun:test";
import { agentAddress } from "./actions.ts";
import type { ClosedList } from "./closed.ts";
import type { Target } from "./machine.ts";
import type { Store } from "./state.ts";

const storm: Target = { id: "local", label: "storm", session: "s", ssh: null };
const agent1: Target = {
  id: "agent-1",
  label: "agent-1",
  session: "s",
  ssh: ["ssh", "agent-1"],
};

/** A store whose machines list `open` agents and hide `hidden` ones, and a closed list of `closed` ones, by machine ID. */
function lookup(
  open: Record<string, string[]>,
  hidden: Record<string, string[]>,
  closed: Record<string, string[]>,
) {
  const store = {
    record: (target: string, id: string) =>
      open[target]?.includes(id) || hidden[target]?.includes(id)
        ? { id }
        : undefined,
    labels: () => ({ workspace: null, name: null }),
  } as unknown as Store;
  const list = {
    find: (target: string, id: string) =>
      closed[target]?.includes(id) ? { record: { id } } : undefined,
  } as unknown as ClosedList;
  return async (machine: string, pane: string) => {
    const res = agentAddress({ machine, pane }, store, list, [storm, agent1]);
    const body = (await res.json()) as { address?: string; error?: string };
    return { status: res.status, ...body };
  };
}

test("an agent link finds the agent's page, on the named machine first, then on any other", async () => {
  const address = lookup(
    { local: ["helper"], "agent-1": ["twin", "remote", "shared"] },
    { local: ["worker"] },
    {
      local: ["done", "shared"],
      "agent-1": ["twin"],
    },
  );
  expect(await address("local", "helper")).toEqual({
    status: 200,
    address: "/agents/storm/helper",
  });
  // A sub-agent that the store hides still has its conversation's page.
  expect(await address("storm", "worker")).toEqual({
    status: 200,
    address: "/agents/storm/worker",
  });
  // The agent that wrote the link did not know the machine.
  expect(await address("local", "remote")).toEqual({
    status: 200,
    address: "/agents/agent-1/remote",
  });
  expect(await address("local", "done")).toEqual({
    status: 200,
    address: "/closed/storm/done",
  });
  // An open agent comes before a closed one on the same machine.
  expect(await address("local", "twin")).toEqual({
    status: 200,
    address: "/agents/agent-1/twin",
  });
  // A closed agent on the named machine wins over an open one of the same ID elsewhere.
  expect(await address("storm", "shared")).toEqual({
    status: 200,
    address: "/closed/storm/shared",
  });
  expect(await address("local", "nobody")).toEqual({
    status: 404,
    error: "no agent nobody on any machine",
  });
  expect((await address("local", "../x")).status).toBe(400);
});
