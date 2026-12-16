// GET words with a store that the test fills and a fake transcript reader.

import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { type ClosedEntry, ClosedList } from "./closed.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import type { Target } from "./machine.ts";
import { agentOf, type RecordView, type Snapshot } from "./records.ts";
import { Store } from "./state.ts";
import { type OtherWords, otherWords } from "./words.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "d8f90e", label: "agent-1", ssh: ["ssh"] };
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function agent(pane: string, session: string | null, cwd: string): RecordView {
  return {
    id: pane,
    workspaceId: "w1",
    harness: "claude",
    status: "idle",
    conversation: session
      ? { source: "herdr:claude", agent: "claude", kind: "id", value: session }
      : undefined,
    cwd,
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
  };
}

function snapshot(agents: RecordView[]): Snapshot {
  return {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents,
  };
}

function closedEntry(session: string, cwd: string, daysAgo: number) {
  return {
    closedAt: NOW - daysAgo * DAY,
    target: "local",
    machine: "storm",
    record: agent(`gone:${session}`, session, cwd),
    workspaceLabel: null,
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  } satisfies ClosedEntry;
}

/**
 * The agent "own" in /repo, "near" in /repo too, "far" and then "farther"
 * in /else, one without a session, and one on a machine that is offline.
 * "week" closed 6 days ago in /repo, and "old" 8 days ago.
 */
function setup() {
  const store = new Store([local, remote]);
  const agents = [
    agent("w1:p1", "own", "/repo"),
    agent("w1:p2", "near", "/repo"),
    agent("w1:p3", "far", "/else"),
    agent("w1:p4", "farther", "/else"),
    agent("w1:p5", null, "/repo"),
  ];
  store.applySnapshot("local", snapshot(agents));
  store.setStatus("local", "online");
  store.applySnapshot("d8f90e", snapshot([agent("w1:p1", "away", "/repo")]));
  const [, near, far, farther] = agents as [
    RecordView,
    RecordView,
    RecordView,
    RecordView,
  ];
  store.addActivity("local", near, NOW - 3_000);
  store.addActivity("local", far, NOW - 1_000);
  store.addActivity("local", farther, NOW - 2_000);
  const closed = new ClosedList([
    closedEntry("week", "/repo", 6),
    closedEntry("old", "/repo", 8),
  ]);
  /** The sessions that the reader read, in order. */
  const reads: string[] = [];
  const entry = (kind: "prompt" | "reply", at: number, text: string) =>
    ({ kind, text, time: null, at, n: 0 }) as Entry;
  const handle = otherWords(
    store,
    [local, remote],
    closed,
    {
      readsTranscript: (a) => a.conversation !== undefined,
      async newestPage(a) {
        const session = a.conversation?.value ?? "";
        reads.push(session);
        if (session === "far") throw new Error("ssh failed");
        return {
          entries: [
            entry("prompt", 0, `${session} asks`),
            entry("reply", 1, `${session} answers \`${session}_sym\``),
          ],
          before: null,
          end: 2,
        };
      },
    },
    () => NOW,
  );
  const server = { timeout() {} } as unknown as Bun.Server<undefined>;
  const get = async (pane = "w1:p1") => {
    const res = await handle(new Request("http://127.0.0.1/words"), server, {
      machine: "storm",
      pane,
    });
    const body = Bun.gunzipSync(await res.arrayBuffer());
    return JSON.parse(new TextDecoder().decode(body)) as OtherWords;
  };
  return { store, reads, get, near };
}

test("the other conversations' words and symbols come with the agent's folder first, each group newest first", async () => {
  const { get, reads } = setup();
  // "far" fails to read, the agent's own conversation and the old closed
  // one stay out, and so does the machine that is offline.
  expect(await get()).toEqual({
    words: [
      "near_sym",
      "answers",
      "near",
      "asks",
      "week_sym",
      "week",
      "farther_sym",
      "farther",
    ],
    symbols: ["near_sym", "week_sym", "farther_sym"],
  });
  expect(reads.toSorted()).toEqual(["far", "farther", "near", "week"]);
});

test("a conversation is read again only after its agent did something, or after a failed read", async () => {
  const { get, reads, store, near } = setup();
  await get();
  reads.length = 0;
  await get();
  expect(reads).toEqual(["far"]);
  reads.length = 0;
  store.addActivity("local", near, NOW);
  // Another agent's panel shares the reads: only its own conversation differs.
  const got = await get("w1:p4");
  expect(reads.toSorted()).toEqual(["far", "near", "own"]);
  expect(got.words.slice(0, 4)).toEqual([
    "near_sym",
    "answers",
    "near",
    "asks",
  ]);
  expect(got.words).not.toContain("farther");
});

test("other-conversations turns the words off, and closed-days 0 leaves the closed agents out", async () => {
  const { get, reads, store } = setup();
  const completion = { ...DEFAULT_CONFIG.completion, closedDays: 0 };
  store.setConfig({ ...DEFAULT_CONFIG, completion }, null);
  expect((await get()).words).not.toContain("week");
  reads.length = 0;
  store.setConfig(
    {
      ...DEFAULT_CONFIG,
      completion: { ...completion, otherConversations: false },
    },
    null,
  );
  expect(await get()).toEqual({ words: [], symbols: [] });
  expect(reads).toEqual([]);
});
