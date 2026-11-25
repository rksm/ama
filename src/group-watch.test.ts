// The group watch on scripted views of the dashboard, one per poll. The
// smoke test runs `ama watch` against a dashboard of fake agents.

import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOWN_MS,
  fileMemory,
  POLL_MS,
  SUMMARY_WAIT_MS,
  WatchError,
  type WatchIo,
  watchGroup,
} from "./group-watch.ts";
import type { AgentJson, AgentsJson, MachineJson } from "./view/view.ts";

/** An agent of the view, with the fields that the watch reads. */
const agent = (id: string, patch: Partial<AgentJson> = {}) =>
  ({
    id,
    machine: id.split(":")[0],
    name: `agent ${id.split(":")[1]}`,
    status: "in_progress",
    manualStatus: null,
    state: "idle",
    question: null,
    queued: 0,
    seq: 1,
    background: [],
    next: null,
    lastActivity: "2026-11-25T10:00:00.000Z",
    summarizedAt: "2026-11-25T10:01:00.000Z",
    outdated: false,
    progress: null,
    error: null,
    ...patch,
  }) as AgentJson;

const online = (label: string): MachineJson => ({
  id: label,
  label,
  status: "online",
  error: null,
  retryAt: null,
});

const view = (
  agents: AgentJson[],
  machines = [online("storm"), online("agent-1")],
  autoSummaries = false,
) =>
  ({ machines, autoSummaries, groups: [{ agents }] }) as unknown as AgentsJson;

const asking = (callId: string, question: string): AgentJson["question"] =>
  ({
    callId,
    questions: [
      {
        question,
        options: [{ label: "Yes" }, { label: "No" }],
      },
    ],
  }) as unknown as AgentJson["question"];

/** Runs the watch on the views, one per poll, and returns what it printed. A view that throws stands for a dashboard that fails. */
async function run(
  names: string[],
  views: (AgentsJson | Error)[],
  /** Each agent's answers of GET …/address, one per lookup, the last one for good. An Error stands for a dashboard that fails. */
  addresses: Record<string, (string | null | Error)[]> = {},
  /** The file of fileMemory, which a later run of the same group reads. */
  memory = new Map<string, string>(),
) {
  const lines: string[] = [];
  let clock = 0;
  let poll = 0;
  const io: WatchIo = {
    async view() {
      const next = views[poll++] as AgentsJson | Error;
      if (next instanceof Error) throw next;
      return next;
    },
    async address(machine, id) {
      const answers = addresses[`${machine}:${id}`] ?? [null];
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return answer ?? null;
    },
    print: (line) => lines.push(line),
    async sleep(ms) {
      // The watch takes a failed view for a dashboard that is down.
      if (poll >= views.length) throw new Error("the watch did not end");
      clock += ms;
    },
    now: () => clock,
    async recall(group) {
      return JSON.parse(memory.get([...group].sort().join(" ")) ?? "{}");
    },
    async remember(group, states) {
      const key = [...group].sort().join(" ");
      if (states) memory.set(key, JSON.stringify(states));
      else memory.delete(key);
    },
  };
  await watchGroup(names, io);
  return lines;
}

test("the watch tells each new request once, waits for the background and the queue, and ends with one line for the group", async () => {
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      view([
        agent("storm:a", { state: "working" }),
        agent("storm:b", {
          state: "blocked",
          question: asking("r1", "Merge?"),
        }),
      ]),
      view([
        agent("storm:a", { background: ["Watch the CI run"] }),
        agent("storm:b", {
          state: "blocked",
          question: asking("r1", "Merge?"),
        }),
      ]),
      view([
        agent("storm:a"),
        agent("storm:b", { state: "blocked", question: asking("r2", "Push?") }),
      ]),
      // A prompt in the queue counts as work.
      view([agent("storm:a"), agent("storm:b", { queued: 1 })]),
      view([agent("storm:a"), agent("storm:b")]),
      view([agent("storm:a"), agent("storm:b")]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent b](ama:storm:b) asks: Merge? (Yes / No)",
    "Needs you: [agent b](ama:storm:b) asks: Push? (Yes / No)",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished.",
  ]);
});

test("an idle agent that the dashboard shows as Needs you, by its current summary or by hand, needs Robert and has not finished", async () => {
  const asks = {
    status: "needs_you",
    next: "Waiting for Robert to pick option A or B.",
  } as const;
  const stale = { ...asks, outdated: true } as const;
  const lines = await run(
    ["storm:a", "storm:b", "storm:c"],
    [
      view([
        agent("storm:a", asks),
        // A summary from before the last turn says nothing of it.
        agent("storm:b", stale),
        agent("storm:c", { ...stale, manualStatus: "needs_you" }),
      ]),
      view([
        agent("storm:a", asks),
        agent("storm:b", stale),
        agent("storm:c", { ...stale, manualStatus: "needs_you" }),
      ]),
      // Robert answers a and c, and they end their turns.
      view([
        agent("storm:a", { state: "working" }),
        agent("storm:b", stale),
        agent("storm:c", { state: "working" }),
      ]),
      view([agent("storm:a"), agent("storm:b"), agent("storm:c")]),
      view([agent("storm:a"), agent("storm:b"), agent("storm:c")]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) says: Waiting for Robert to pick option A or B.",
    "Needs you: [agent c](ama:storm:c) shows Needs you, set by hand",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent c](ama:storm:c) ended its turn, with nothing queued or in the background.",
    "Done: all 3 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished, [agent c](ama:storm:c) finished.",
  ]);
});

test("while the auto switch is on, an idle agent waits for the summary of its turn, but not for good", async () => {
  const on = (agents: AgentJson[]) => view(agents, [online("storm")], true);
  const stale = agent("storm:a", { outdated: true });
  const asks = agent("storm:b", { status: "needs_you", next: "Pick one." });
  const done = agent("storm:b", { status: "done" });
  const waits = Math.ceil(SUMMARY_WAIT_MS / POLL_MS);
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      on([stale, agent("storm:b", { outdated: true })]),
      on([stale, agent("storm:b", { progress: "running" })]),
      // The summary of b says that it asks Robert, and a's never comes.
      ...Array.from({ length: waits }, () => on([stale, asks])),
      on([stale, done]),
      on([stale, done]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent b](ama:storm:b) says: Pick one.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished.",
  ]);
});

test("an offline machine makes its agents unreachable until it is back, and an agent that leaves the list closed", async () => {
  const offline: MachineJson = {
    ...online("agent-1"),
    status: "offline",
    error: "ssh failed",
  };
  const lines = await run(
    ["agent-1:a"],
    [
      view([agent("agent-1:a", { state: "working" })]),
      view([agent("agent-1:a", { state: "working" })], [offline]),
      view([agent("agent-1:a")], [offline]),
      view([agent("agent-1:a", { state: "working" })]),
      view([]),
    ],
    { "agent-1:a": ["/closed/c1"] },
  );
  expect(lines).toEqual([
    "Unreachable: [agent a](ama:agent-1:a): agent-1 is offline: ssh failed.",
    "Closed: [agent a](ama:agent-1:a).",
    "Done: the watched agent ended: [agent a](ama:agent-1:a) closed.",
  ]);
});

test("a dashboard that does not answer for a while says so once", async () => {
  const down = new Error(
    "The dashboard at http://127.0.0.1:4781 does not answer: refused\nStart it",
  );
  const polls = Math.ceil(DOWN_MS / POLL_MS) + 2;
  const lines = await run(
    ["storm:a"],
    [
      view([agent("storm:a", { state: "working" })]),
      ...Array.from({ length: polls }, () => down),
      view([agent("storm:a")]),
      view([agent("storm:a")]),
    ],
  );
  expect(lines).toEqual([
    "The dashboard at http://127.0.0.1:4781 does not answer: refused. The watch tries again.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: the watched agent ended: [agent a](ama:storm:a) finished.",
  ]);
});

test("a lookup that fails between two views leaves the group as it was", async () => {
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      view([agent("storm:a", { state: "working" }), agent("storm:b")]),
      // a leaves the list, and the dashboard fails at its lookup.
      view([agent("storm:b")]),
      view([agent("storm:a", { state: "working" }), agent("storm:b")]),
      view([agent("storm:b")]),
    ],
    { "storm:a": [new Error("refused"), "/closed/c1"] },
  );
  expect(lines).toEqual([
    // b's second look came only with the third view.
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Closed: [agent a](ama:storm:a).",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) closed, [agent b](ama:storm:b) finished.",
  ]);
});

test("a watch that starts again, as after a monitor's timeout, tells only what changed since the last one", async () => {
  const memory = new Map<string, string>();
  const asks = (id: string) =>
    agent("storm:a", { state: "blocked", question: asking(id, "Merge?") });
  const ends = (views: AgentsJson[]) =>
    run(["storm:a", "storm:b"], views, {}, memory).catch(
      (err: Error) => err.message,
    );
  const working = agent("storm:b", { state: "working" });
  // The first watch tells the request, and its monitor ends.
  expect(await ends([view([asks("r1"), working])])).toBe(
    "the watch did not end",
  );
  expect(memory.size).toBe(1);
  // The next one tells nothing of it, but of the next request.
  const lines = await run(
    ["storm:b", "storm:a"],
    [
      view([asks("r1"), working]),
      view([asks("r2"), working]),
      view([agent("storm:a"), agent("storm:b")]),
      view([agent("storm:a"), agent("storm:b")]),
    ],
    {},
    memory,
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) asks: Merge? (Yes / No)",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent b](ama:storm:b) finished, [agent a](ama:storm:a) finished.",
  ]);
  // The group ended, so a new watch of it starts afresh.
  expect(memory.size).toBe(0);
});

test("the memory of a watch is a file of the runtime folder, by the agent that watches and the group", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-watch-"));
  try {
    const env = { AMA_RUNTIME_DIR: dir, AMA_SESSION: "s", AMA_AGENT: "clippy" };
    const memory = fileMemory(env);
    const other = fileMemory({ ...env, AMA_AGENT: "other" });
    const states = {
      "storm:a": {
        event: { finished: 3 },
        unreachable: false,
        known: true,
        mark: false,
      },
    };
    expect(await memory.recall(["storm:a", "storm:b"])).toEqual({});
    await memory.remember(["storm:a", "storm:b"], states);
    expect(await memory.recall(["storm:b", "storm:a"])).toEqual(states);
    expect(await memory.recall(["storm:a"])).toEqual({});
    expect(await other.recall(["storm:a", "storm:b"])).toEqual({});
    await memory.remember(["storm:a", "storm:b"], null);
    expect(await readdir(join(dir, "watch"))).toEqual([]);
    // A watch outside an agent keeps nothing.
    const none = fileMemory({ AMA_RUNTIME_DIR: dir });
    await none.remember(["storm:a"], states);
    expect(await none.recall(["storm:a"])).toEqual({});
    expect(await readdir(join(dir, "watch"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a name that fits no agent fails once the dashboard can tell, also when its machine connects at first", async () => {
  const fails = (
    names: string[],
    addresses = {},
    views = [view([agent("storm:a")])],
  ) =>
    run(names, views, addresses).then(
      () => "",
      (err: Error) => {
        expect(err).toBeInstanceOf(WatchError);
        return err.message;
      },
    );
  expect(await fails(["tuxedo:a"])).toBe('no machine "tuxedo"');
  expect(await fails(["storm:nope"])).toBe("no agent storm:nope");
  expect(
    await fails(["storm:worker"], { "storm:worker": ["/agents/storm/worker"] }),
  ).toContain("is a sub-agent");
  // The first view fails, and then the machine connects.
  const connecting: MachineJson = { ...online("storm"), status: "connecting" };
  expect(
    await fails(["storm:typo"], {}, [
      new Error("refused") as unknown as AgentsJson,
      view([], [connecting]),
      view([agent("storm:a")]),
    ]),
  ).toBe("no agent storm:typo");
});

test("a restart of the dashboard, with its machines connecting and the last activity unknown, tells nothing again", async () => {
  const connecting: MachineJson = { ...online("storm"), status: "connecting" };
  const asks = (patch: Partial<AgentJson> = {}) =>
    agent("storm:a", {
      status: "needs_you",
      next: "Pick A or B.",
      seq: 4,
      ...patch,
    });
  const before = [
    asks(),
    agent("storm:b", { state: "working" }),
    agent("storm:c"),
  ];
  const lines = await run(
    ["storm:a", "storm:b", "storm:c"],
    [
      view(before),
      view(before),
      new Error("refused"),
      // The new server knows no machine yet, and no last activity.
      view([], [connecting]),
      view([asks({ lastActivity: null }), ...before.slice(1)]),
      view(before),
      view([asks(), agent("storm:b"), agent("storm:c")]),
      view([asks(), agent("storm:b"), agent("storm:c")]),
      // Robert answers a.
      view([
        agent("storm:a", { state: "working" }),
        agent("storm:b"),
        agent("storm:c"),
      ]),
      view([agent("storm:a", { seq: 6 }), agent("storm:b"), agent("storm:c")]),
      view([agent("storm:a", { seq: 6 }), agent("storm:b"), agent("storm:c")]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) says: Pick A or B.",
    "Finished: [agent c](ama:storm:c) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 3 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished, [agent c](ama:storm:c) finished.",
  ]);
});

test("an offline spell around a request tells it once, and an unreadable record is no close", async () => {
  const offline: MachineJson = {
    ...online("agent-1"),
    status: "offline",
    error: "ssh failed",
  };
  const unreadable: MachineJson = {
    ...online("agent-1"),
    error: "cannot read the record of the agent a: bad JSON",
  };
  const asks = agent("agent-1:a", {
    state: "blocked",
    question: asking("r1", "Merge?"),
  });
  const lines = await run(
    ["agent-1:a"],
    [
      view([asks]),
      view([asks], [offline]),
      view([asks]),
      view([], [unreadable]),
      view([], [unreadable]),
      view([asks]),
      view([]),
    ],
    { "agent-1:a": [null, null, "/closed/c1"] },
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:agent-1:a) asks: Merge? (Yes / No)",
    "Unreachable: [agent a](ama:agent-1:a): agent-1 is offline: ssh failed.",
    "Unreachable: [agent a](ama:agent-1:a): agent-1 reports: cannot read the record of the agent a: bad JSON.",
    "Closed: [agent a](ama:agent-1:a).",
    "Done: the watched agent ended: [agent a](ama:agent-1:a) closed.",
  ]);
});

test("a watch that starts again after a turn that no watch saw waits for that turn's summary", async () => {
  const memory = new Map<string, string>();
  const on = (agents: AgentJson[]) => view(agents, [online("storm")], true);
  // The first watch told that a finished, and its monitor ended.
  await run(
    ["storm:a", "storm:b"],
    [
      on([agent("storm:a"), agent("storm:b", { state: "working" })]),
      on([agent("storm:a"), agent("storm:b", { state: "working" })]),
    ],
    {},
    memory,
  ).catch(() => {});
  // Meanwhile a ran a turn, whose summary has not come yet.
  const stale = agent("storm:a", { outdated: true, seq: 3 });
  const asks = agent("storm:a", {
    status: "needs_you",
    next: "Pick one.",
    seq: 3,
  });
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      on([stale, agent("storm:b")]),
      on([stale, agent("storm:b")]),
      on([asks, agent("storm:b")]),
      on([agent("storm:a", { seq: 5 }), agent("storm:b")]),
      on([agent("storm:a", { seq: 5 }), agent("storm:b")]),
    ],
    {},
    memory,
  );
  expect(lines).toEqual([
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Needs you: [agent a](ama:storm:a) says: Pick one.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished.",
  ]);
});

test("a machine's error about another agent hides no close, and a typo there still fails", async () => {
  const broken: MachineJson = {
    ...online("storm"),
    error: "cannot read the record of the agent old-one: bad JSON",
  };
  const lines = await run(
    ["storm:a"],
    [
      view([agent("storm:a", { state: "working" })], [broken]),
      view([], [broken]),
    ],
    { "storm:a": ["/closed/c1"] },
  );
  expect(lines).toEqual([
    "Closed: [agent a](ama:storm:a).",
    "Done: the watched agent ended: [agent a](ama:storm:a) closed.",
  ]);
  const tooOld: MachineJson = {
    ...online("storm"),
    error: "ama on storm is too old",
  };
  expect(
    await run(["storm:typo"], [view([], [tooOld])]).catch(
      (err: Error) => err.message,
    ),
  ).toBe("no agent storm:typo");
});

test("a name that no watch saw stays unknown across a restart of the monitor", async () => {
  const memory = new Map<string, string>();
  const asleep: MachineJson = { ...online("airy"), status: "offline" };
  const first = await run(
    ["storm:a", "airy:typo"],
    [view([agent("storm:a", { state: "working" })], [online("storm"), asleep])],
    {},
    memory,
  ).catch((err: Error) => err.message);
  expect(first).toBe("the watch did not end");
  const again = await run(
    ["storm:a", "airy:typo"],
    [view([agent("storm:a")], [online("storm"), online("airy")])],
    {},
    memory,
  ).catch((err: Error) => err.message);
  expect(again).toBe("no agent airy:typo");
});

test("an end after a turn that no poll saw prints again, and a background change alone repeats no need", async () => {
  const asks = (patch: Partial<AgentJson> = {}) =>
    agent("storm:b", {
      status: "needs_you",
      next: "Pick one.",
      seq: 4,
      ...patch,
    });
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      view([agent("storm:a", { seq: 2 }), asks()]),
      view([agent("storm:a", { seq: 2 }), asks({ background: ["Watch CI"] })]),
      // a ran a turn between two polls.
      view([agent("storm:a", { seq: 4 }), asks()]),
      view([agent("storm:a", { seq: 4 }), agent("storm:b", { seq: 6 })]),
      view([agent("storm:a", { seq: 4 }), agent("storm:b", { seq: 6 })]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent b](ama:storm:b) says: Pick one.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished.",
  ]);
});

test("an agent whose machine connects has not ended, so the group waits for it", async () => {
  const connecting: MachineJson = { ...online("storm"), status: "connecting" };
  const b = (patch: Partial<AgentJson> = {}) => agent("agent-1:b", patch);
  const lines = await run(
    ["storm:a", "agent-1:b"],
    [
      view([agent("storm:a"), b({ state: "working" })]),
      view([agent("storm:a"), b({ state: "working" })]),
      view([b()], [connecting, online("agent-1")]),
      view([b()], [connecting, online("agent-1")]),
      view([agent("storm:a", { state: "working" }), b()]),
      view([agent("storm:a", { seq: 3 }), b()]),
      view([agent("storm:a", { seq: 3 }), b()]),
    ],
  );
  expect(lines).toEqual([
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:agent-1:b) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:agent-1:b) finished.",
  ]);
});

test("a turn that no poll saw starts a new idle spell, which waits for its summary again", async () => {
  const on = (agents: AgentJson[]) => view(agents, [online("storm")], true);
  const b = (patch: Partial<AgentJson> = {}) => agent("storm:b", patch);
  const waits = Math.ceil(SUMMARY_WAIT_MS / POLL_MS) + 1;
  const lines = await run(
    ["storm:a", "storm:b"],
    [
      ...Array.from({ length: waits }, () =>
        on([agent("storm:a", { seq: 2 }), b({ state: "working" })]),
      ),
      // a ran a turn between two polls, and its summary has not come yet.
      on([agent("storm:a", { seq: 4, outdated: true }), b()]),
      on([agent("storm:a", { seq: 4, outdated: true }), b()]),
      on([
        agent("storm:a", { seq: 4, status: "needs_you", next: "Pick one." }),
        b(),
      ]),
      on([agent("storm:a", { seq: 6 }), b()]),
      on([agent("storm:a", { seq: 6 }), b()]),
    ],
  );
  expect(lines).toEqual([
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Finished: [agent b](ama:storm:b) ended its turn, with nothing queued or in the background.",
    "Needs you: [agent a](ama:storm:a) says: Pick one.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:storm:b) finished.",
  ]);
});

test("an agent of the same ID on another machine is no hidden sub-agent here", async () => {
  expect(
    await run(["storm:x"], [view([])], {
      "storm:x": ["/agents/agent-1/x"],
    }).catch((err: Error) => err.message),
  ).toBe("no agent storm:x");
});

test("right after a restart, without a last activity, a summary's Needs you waits to count, and holds no end", async () => {
  const asks = (lastActivity: string | null) =>
    agent("storm:a", { status: "needs_you", next: "Pick one.", lastActivity });
  const lines = await run(
    ["storm:a"],
    [
      view([asks(null)]),
      view([asks(null)]),
      view([asks(null)]),
      view([asks("2026-11-25T10:00:00.000Z")]),
      view([agent("storm:a", { seq: 3 })]),
      view([agent("storm:a", { seq: 3 })]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) says: Pick one.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: the watched agent ended: [agent a](ama:storm:a) finished.",
  ]);
});

test("a need that the watch told holds while the last activity stays unknown after a restart", async () => {
  const asks = (lastActivity: string | null) =>
    agent("storm:a", {
      status: "needs_you",
      next: "Pick.",
      seq: 4,
      lastActivity,
    });
  const waits = Math.ceil(SUMMARY_WAIT_MS / POLL_MS) + 2;
  const lines = await run(
    ["storm:a"],
    [
      view([asks("2026-11-25T10:00:00.000Z")]),
      // The server restarted, and its read of the transcript failed.
      ...Array.from({ length: waits }, () => view([asks(null)])),
      view([agent("storm:a", { seq: 6 })]),
      view([agent("storm:a", { seq: 6 })]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) says: Pick.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: the watched agent ended: [agent a](ama:storm:a) finished.",
  ]);
});

test("a told close holds while its machine is away, and a resume undoes it", async () => {
  const offline: MachineJson = { ...online("agent-1"), status: "offline" };
  const unreadable: MachineJson = {
    ...online("storm"),
    error: "cannot read the record of the agent a: bad JSON",
  };
  const b = (patch: Partial<AgentJson> = {}) => agent("agent-1:b", patch);
  const lines = await run(
    ["storm:a", "agent-1:b"],
    [
      view([agent("storm:a", { state: "working" }), b({ state: "working" })]),
      view([b({ state: "working" })]),
      // Both machines are away: a's close holds.
      view([], [{ ...online("storm"), status: "offline" }, offline]),
      // Robert resumes a, and then storm cannot read its record.
      view([agent("storm:a", { state: "working" }), b({ state: "working" })]),
      view([b()], [unreadable, online("agent-1")]),
      view([b()], [unreadable, online("agent-1")]),
      view([agent("storm:a", { seq: 3 }), b()]),
      view([agent("storm:a", { seq: 3 }), b()]),
    ],
    { "storm:a": ["/closed/c1", null] },
  );
  expect(lines).toEqual([
    "Closed: [agent a](ama:storm:a).",
    "Unreachable: [agent b](ama:agent-1:b): agent-1 is offline.",
    "Unreachable: [agent a](ama:storm:a): storm reports: cannot read the record of the agent a: bad JSON.",
    "Finished: [agent b](ama:agent-1:b) ended its turn, with nothing queued or in the background.",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: all 2 watched agents ended: [agent a](ama:storm:a) finished, [agent b](ama:agent-1:b) finished.",
  ]);
});

test("a Needs you set by hand alerts once, over the agent's turns, until a summary clears it", async () => {
  const marked = (patch: Partial<AgentJson> = {}) =>
    agent("storm:a", {
      status: "needs_you",
      manualStatus: "needs_you",
      next: "Nothing left, the PR merged.",
      outdated: true,
      ...patch,
    });
  const lines = await run(
    ["storm:a"],
    [
      view([marked({ seq: 5 })]),
      view([marked({ seq: 6, state: "working" })]),
      view([marked({ seq: 7 })]),
      // The next summary clears the mark.
      view([agent("storm:a", { seq: 7, status: "done" })]),
      view([agent("storm:a", { seq: 7, status: "done" })]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) shows Needs you, set by hand",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: the watched agent ended: [agent a](ama:storm:a) finished.",
  ]);
});

test("a mark set by hand prints once while it stands, also around a request, and a new mark prints again", async () => {
  const marked = (patch: Partial<AgentJson> = {}) =>
    agent("storm:a", {
      status: "needs_you",
      manualStatus: "needs_you",
      outdated: true,
      ...patch,
    });
  const lines = await run(
    ["storm:a"],
    [
      view([marked({ seq: 5 })]),
      view([
        marked({ seq: 6, state: "blocked", question: asking("r1", "Run it?") }),
      ]),
      view([marked({ seq: 8 })]),
      // A summary clears the mark while a turn runs, and Robert sets a new one.
      view([agent("storm:a", { seq: 9, state: "working", status: "done" })]),
      view([marked({ seq: 10 })]),
      view([agent("storm:a", { seq: 10, status: "done" })]),
      view([agent("storm:a", { seq: 10, status: "done" })]),
    ],
  );
  expect(lines).toEqual([
    "Needs you: [agent a](ama:storm:a) shows Needs you, set by hand",
    "Needs you: [agent a](ama:storm:a) asks: Run it? (Yes / No)",
    "Needs you: [agent a](ama:storm:a) shows Needs you, set by hand",
    "Finished: [agent a](ama:storm:a) ended its turn, with nothing queued or in the background.",
    "Done: the watched agent ended: [agent a](ama:storm:a) finished.",
  ]);
});
