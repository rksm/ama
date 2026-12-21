// The search's fan-out over stand-ins for the machines: what each machine is
// asked, how its failures show, and what the dashboard adds to its sessions.

import { expect, test } from "bun:test";
import type {
  MachineSearchAnswer,
  MachineSearchSession,
  SearchQuery,
} from "../view/search.ts";
import { type ClosedEntry, ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import {
  CommandFailed,
  type MachineClient,
  type Target,
  Unreachable,
} from "./machine.ts";
import { agentOf } from "./records.ts";
import { searchMachines } from "./search.ts";
import { Store, summaryKey } from "./state.ts";

const storm: Target = { id: "local", label: "storm", ssh: null };
const agent1: Target = { id: "agent-1", label: "agent-1", ssh: ["ssh"] };
const tuxedo: Target = { id: "tuxedo", label: "tuxedo", ssh: ["ssh"] };
const airy: Target = { id: "airy", label: "airy", ssh: ["ssh"] };
const BLOCK = "81234.0.mif3k2l9";

const QUERY: SearchQuery = {
  q: "deploy",
  regex: false,
  word: false,
  case: "smart",
  machine: "all",
  state: "all",
  harness: "all",
  limit: 40,
  excludeAgent: null,
};

/** What a machine got: the command's words, and the request on stdin. */
interface Asked {
  args: string[];
  request: Record<string, unknown>;
}

/** A machine that answers each search with `answer(timeoutMs)`, and records what it got. */
function machine(
  answer: (timeoutMs?: number) => Promise<string>,
): MachineClient & { asked: Asked[] } {
  const asked: Asked[] = [];
  return {
    asked,
    async call() {
      return { ok: true };
    },
    run(args, stdin, timeoutMs) {
      asked.push({ args, request: JSON.parse(String(stdin)) });
      return answer(timeoutMs);
    },
    stream: () => ({ stop() {} }),
    stop() {},
  };
}

const answering = (sessions: MachineSearchSession[]) =>
  machine(async () =>
    JSON.stringify({
      sessions,
      unchecked: 2,
      partial: true,
      durationMs: 120,
    } satisfies MachineSearchAnswer),
  );

function session(patch: Partial<MachineSearchSession>): MachineSearchSession {
  return {
    id: "s1",
    origin: "ama",
    open: true,
    parentId: null,
    harness: "claude",
    name: null,
    session: { agent: "claude", kind: "id", value: "c-1" },
    cwd: "/home/sample/projects/demo",
    file: "/home/sample/.claude/projects/demo/c-1.jsonl",
    modifiedAt: Date.parse("2026-12-03T10:00:00Z"),
    matches: 3,
    snippets: [
      {
        kind: "prompt",
        time: null,
        block: BLOCK,
        text: "deploy it",
        file: "/home/sample/.claude/projects/demo/c-1.jsonl",
        line: 7,
      },
      { kind: "tool", time: null, block: null, tool: "Bash", text: "deploy" },
    ],
    ...patch,
  };
}

const summary = (work: string) => ({
  summary: { work, status: "done" as const, next: "n", links: [] },
  ranAt: 1_000,
  lastActivity: null,
  stateChangeSeq: 1,
  effort: "low",
  runMs: 10,
});

/** A store with the open agent "open-1" on storm, and the closed list with "gone-1". */
function setup() {
  const store = new Store([storm, agent1, tuxedo, airy]);
  const open = {
    ...agentOf(record({ id: "open-1", name: "deploy fixer" })),
    status: "working" as const,
  };
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [open],
  });
  store.setSummary(summaryKey("local", open), summary("Fixes the deploy."));
  store.setStatus("agent-1", "offline", "ssh: no route", Date.now() + 60_000);
  const gone = agentOf(
    record({
      id: "gone-1",
      name: "old work",
      cwd: "/home/sample/old",
      conversation: {
        source: "ama:codex",
        agent: "codex",
        kind: "id",
        value: "019a",
        configDir: "/home/sample/.codex-work",
      },
    }),
  );
  const entry: ClosedEntry = {
    closedAt: Date.parse("2026-12-02T09:00:00Z"),
    target: "local",
    machine: "storm",
    record: gone,
    workspaceLabel: "beta",
    labels: ["old", "topic"],
    summary: summary("Tried the old deploy."),
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  };
  return {
    store,
    closed: new ClosedList([entry]),
    openKey: summaryKey("local", open),
  };
}

test("the search asks every machine and tells how each one answered", async () => {
  const { store, closed } = setup();
  const offline = answering([]);
  const machines = new Map<string, MachineClient>([
    ["local", answering([session({ id: "open-1" })])],
    ["agent-1", offline],
    // Bun kills the command at its time limit.
    [
      "tuxedo",
      machine(async (timeoutMs = 0) => {
        await Bun.sleep(timeoutMs + 5);
        throw new CommandFailed("ama agent search ended with the code 143", "");
      }),
    ],
    [
      "airy",
      machine(async () => {
        throw new CommandFailed(
          "ama: no command agent search\nRun ama agent --help for the usage.",
          "",
        );
      }),
    ],
  ]);
  const search = searchMachines(store, machines, closed, 50);
  const answer = await search(
    { ...QUERY, excludeAgent: "storm:me" },
    [storm, agent1, tuxedo, airy],
    new AbortController().signal,
  );
  expect(answer.query).toEqual({ ...QUERY, excludeAgent: undefined } as never);
  expect("excludeAgent" in answer.query).toBe(false);
  expect(answer.machines).toEqual([
    {
      id: "local",
      label: "storm",
      status: "ok",
      count: 1,
      unchecked: 2,
      partial: true,
      durationMs: 120,
    },
    {
      id: "agent-1",
      label: "agent-1",
      status: "offline",
      count: 0,
      unchecked: 0,
      partial: false,
      error: "ssh: no route",
    },
    {
      id: "tuxedo",
      label: "tuxedo",
      status: "timeout",
      count: 0,
      unchecked: 0,
      partial: false,
      error: "no answer within 0.05 s",
    },
    {
      id: "airy",
      label: "airy",
      status: "error",
      count: 0,
      unchecked: 0,
      partial: false,
      error: "machine runs an older ama without session search",
    },
  ]);
  // An offline machine is not asked.
  expect(offline.asked).toEqual([]);
});

test("a machine that SSH cannot reach shows offline before the store notices", async () => {
  const { store, closed } = setup();
  const machines = new Map([
    [
      "tuxedo",
      machine(async () => {
        throw new Unreachable("ssh: connect to host tuxedo: No route to host");
      }),
    ],
  ]);
  const answer = await searchMachines(store, machines, closed)(
    QUERY,
    [tuxedo],
    new AbortController().signal,
  );
  expect(answer.machines[0]).toMatchObject({
    status: "offline",
    error: "ssh: connect to host tuxedo: No route to host",
  });
});

test("a machine gets the query, the agent to leave out, and the profiles' folders", async () => {
  const { store, closed } = setup();
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      profiles: {
        ...DEFAULT_CONFIG.profiles,
        work: {
          harness: "claude",
          command: "claude",
          args: [],
          permissionMode: null,
          env: { CLAUDE_CONFIG_DIR: "/home/sample/.claude-work", FOO: "/x" },
        },
        private: {
          harness: "codex",
          command: "codex",
          args: [],
          permissionMode: null,
          env: { CODEX_HOME: "~/relative-is-skipped" },
        },
      },
    },
    null,
  );
  const local = answering([]);
  const tux = answering([]);
  const machines = new Map<string, MachineClient>([
    ["local", local],
    ["tuxedo", tux],
  ]);
  const search = searchMachines(store, machines, closed);
  // Free text that SSH's remote shell or a flag parser would take apart.
  const q = "fix the deploy $(rm -rf ~) `x` 'a|b'";
  await search(
    {
      ...QUERY,
      q,
      regex: true,
      word: true,
      excludeAgent: "storm:me",
      limit: 5,
    },
    [storm, tuxedo],
    new AbortController().signal,
  );
  expect(local.asked).toEqual([
    {
      args: ["agent", "search", "--json"],
      request: {
        q,
        regex: true,
        word: true,
        case: "smart",
        state: "all",
        harness: "all",
        limit: 5,
        excludeAgent: "me",
        timeout: 25_000,
        folders: ["/home/sample/.claude-work"],
      },
    },
  ]);
  // The agent to leave out runs on storm, not on tuxedo.
  expect(tux.asked[0]?.request.excludeAgent).toBeUndefined();

  // A bare ID leaves the agent out everywhere, and a query may start with "-".
  await search(
    { ...QUERY, q: "-rf", excludeAgent: "me" },
    [storm, tuxedo],
    new AbortController().signal,
  );
  for (const machine of [local, tux])
    expect(machine.asked[1]).toMatchObject({
      args: ["agent", "search", "--json"],
      request: { q: "-rf", excludeAgent: "me" },
    });

  // machine=NAME asks that machine only.
  await search(
    { ...QUERY, machine: "tuxedo" },
    [storm, tuxedo],
    new AbortController().signal,
  );
  expect([local.asked.length, tux.asked.length]).toEqual([2, 3]);
});

test("an open agent's match links its page and block, with its status, work, and labels", async () => {
  const { store, closed, openKey: key } = setup();
  store.applyAgentMeta("local", "open-1", { labels: ["urgent"] });
  store.applyWorkspaceMeta("local", {
    id: "w1",
    name: "one",
    order: 0,
    folder: "/work",
    labels: ["topic"],
  });
  // "urgent" comes from the AI too, but Robert gave it: only "deploy" is the AI's alone.
  const { summary: stored, ...rest } = summary("Fixes the deploy.");
  store.setSummary(key, {
    ...rest,
    summary: { ...stored, labels: ["deploy", "urgent"] },
  });
  const machines = new Map([
    ["local", answering([session({ id: "open-1", model: "opus" })])],
  ]);
  const answer = await searchMachines(store, machines, closed)(
    QUERY,
    [storm],
    new AbortController().signal,
  );
  expect(answer.results).toEqual([
    {
      key: "local:ama:open-1",
      machine: "storm",
      target: "local",
      harness: "claude",
      cwd: "/home/sample/projects/demo",
      switched: null,
      modifiedAt: "2026-12-03T10:00:00.000Z",
      file: "/home/sample/.claude/projects/demo/c-1.jsonl",
      matches: 3,
      state: "open",
      status: "working",
      agentId: "open-1",
      parentId: null,
      name: "deploy fixer",
      model: "opus",
      workspace: "alpha",
      labels: ["deploy", "topic", "urgent"],
      aiLabels: ["deploy"],
      configDir: null,
      work: "Fixes the deploy.",
      closedAt: null,
      address: "/agents/storm/open-1",
      amaLink: "ama:storm:open-1",
      resumeCommand: null,
      snippets: [
        {
          kind: "prompt",
          time: null,
          block: BLOCK,
          text: "deploy it",
          file: "/home/sample/.claude/projects/demo/c-1.jsonl",
          line: 7,
          address: `/agents/storm/open-1#block=${BLOCK}`,
          amaLink: `ama:storm:open-1#${BLOCK}`,
        },
        {
          kind: "tool",
          time: null,
          block: null,
          tool: "Bash",
          text: "deploy",
          file: null,
          line: null,
          address: "/agents/storm/open-1",
          amaLink: "ama:storm:open-1",
        },
      ],
    },
  ]);
});

test("a closed agent's match links its read-only page, with its work, labels, and resume command", async () => {
  const { store, closed } = setup();
  // The machine still thinks it open: the closed list is newer.
  const machines = new Map([
    ["local", answering([session({ id: "gone-1", harness: "codex" })])],
  ]);
  const [result] = (
    await searchMachines(store, machines, closed)(
      QUERY,
      [storm],
      new AbortController().signal,
    )
  ).results;
  expect(result).toMatchObject({
    state: "closed",
    name: "old work",
    workspace: "beta",
    labels: ["old", "topic"],
    work: "Tried the old deploy.",
    closedAt: "2026-12-02T09:00:00.000Z",
    address: "/closed/storm/gone-1",
    amaLink: "ama:storm:gone-1",
    resumeCommand:
      "cd '/home/sample/old' && CODEX_HOME='/home/sample/.codex-work' codex resume '019a'",
  });
  expect(result?.status).toBeUndefined();
  expect(result?.aiLabels).toBeUndefined();
  expect(result?.snippets[0]).toMatchObject({
    address: `/closed/storm/gone-1#block=${BLOCK}`,
    amaLink: `ama:storm:gone-1#${BLOCK}`,
  });
});

test("a session outside ama has its resume command, and no links or labels", async () => {
  const { store, closed } = setup();
  const outside = (
    id: string,
    configDir?: string,
    name: string | null = null,
  ) =>
    session({
      id,
      origin: "outside",
      open: undefined,
      harness: "codex",
      name,
      session: {
        agent: "codex",
        kind: "id",
        value: id,
        ...(configDir && { configDir }),
      },
      cwd: "/home/sample/x",
    });
  const machines = new Map([
    [
      "local",
      answering([
        outside("019abcdef123"),
        outside("019b", "/home/sample/.codex-private", "  Fix CI  "),
      ]),
    ],
  ]);
  const { results } = await searchMachines(store, machines, closed)(
    QUERY,
    [storm],
    new AbortController().signal,
  );
  expect(results.map((r) => [r.name, r.configDir, r.resumeCommand])).toEqual([
    [
      "codex session 019abcde",
      null,
      "cd '/home/sample/x' && codex resume '019abcdef123'",
    ],
    [
      "Fix CI",
      "~/.codex-private",
      "cd '/home/sample/x' && CODEX_HOME='/home/sample/.codex-private' codex resume '019b'",
    ],
  ]);
  expect(results[0]).toMatchObject({
    key: "local:outside:019abcdef123",
    state: "outside",
    agentId: null,
    labels: [],
    address: null,
    amaLink: null,
  });
  expect(results[0]?.aiLabels).toBeUndefined();
  expect(results[0]?.snippets[0]).toMatchObject({
    address: null,
    amaLink: null,
  });
});

test("the answer merges the machines newest first, keeps the state asked for, and stops at the limit", async () => {
  const { store, closed } = setup();
  const at = (iso: string) => Date.parse(iso);
  const machines = new Map([
    [
      "local",
      answering([
        session({ id: "open-1", modifiedAt: at("2026-12-01T00:00:00Z") }),
        session({ id: "gone-1", modifiedAt: at("2026-12-03T00:00:00Z") }),
      ]),
    ],
    [
      "tuxedo",
      answering([
        session({ id: "t-1", modifiedAt: at("2026-12-02T00:00:00Z") }),
      ]),
    ],
  ]);
  const search = searchMachines(store, machines, closed);
  const keys = async (query: Partial<SearchQuery>) =>
    (
      await search(
        { ...QUERY, ...query },
        [storm, tuxedo],
        new AbortController().signal,
      )
    ).results.map((r) => r.key);
  expect(await keys({})).toEqual([
    "local:ama:gone-1",
    "tuxedo:ama:t-1",
    "local:ama:open-1",
  ]);
  expect(await keys({ limit: 2 })).toEqual([
    "local:ama:gone-1",
    "tuxedo:ama:t-1",
  ]);
  // gone-1 closed since the machine answered.
  expect(await keys({ state: "open" })).toEqual([
    "tuxedo:ama:t-1",
    "local:ama:open-1",
  ]);
});

test("a machine runs one search at a time", async () => {
  const { store, closed } = setup();
  let running = 0;
  let most = 0;
  const slow = machine(async () => {
    running++;
    most = Math.max(most, running);
    await Bun.sleep(20);
    running--;
    return JSON.stringify({
      sessions: [],
      unchecked: 0,
      partial: false,
      durationMs: 20,
    });
  });
  const machines = new Map([["local", slow]]);
  const search = searchMachines(store, machines, closed);
  const signal = new AbortController().signal;
  const gone = new AbortController();
  const searches = [
    search(QUERY, [storm], signal),
    // A request that goes away while it waits starts no search.
    search(QUERY, [storm], gone.signal),
    search(QUERY, [storm], signal),
  ];
  gone.abort();
  const answers = await Promise.all(searches);
  expect(most).toBe(1);
  expect(slow.asked).toHaveLength(2);
  expect(answers.map((a) => a.machines[0]?.status)).toEqual([
    "ok",
    "error",
    "ok",
  ]);
});
