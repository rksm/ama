// GET words with a store that the test fills and a fake transcript reader.

import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("remote conversations on one machine are read in one batched words query", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-words-batch-"));
  try {
    const bin = join(dir, "bin");
    const log = join(dir, "calls.log");
    mkdirSync(bin);
    // Fake remote `ama`: logs each invocation and returns words per conversation
    // ("bad" returns null so only it is retried next time).
    writeFileSync(
      join(bin, "ama"),
      `#!/bin/sh
input="$(cat)"
printf '%s\\n' "$*|$input" >> ${JSON.stringify(log)}
bun -e '
  const { conversations } = JSON.parse(process.argv[1]);
  const answer = conversations.map((c) =>
    c?.value === "bad" ? null : { words: [c.value + "_word"], symbols: [c.value + "_sym"] },
  );
  console.log(JSON.stringify({ answer }));
' "$input"
`,
    );
    chmodSync(join(bin, "ama"), 0o755);
    const fakeRemote: Target = {
      id: "m1",
      label: "remote-1",
      ssh: ["env", `PATH=${bin}:${process.env.PATH}`],
    };
    const store = new Store([local, fakeRemote]);
    store.applySnapshot("local", snapshot([agent("w1:p1", "own", "/repo")]));
    store.setStatus("local", "online");
    const r1 = agent("w1:a", "alpha", "/repo");
    const r2 = agent("w1:b", "beta", "/repo");
    const r3 = agent("w1:c", "bad", "/repo");
    store.applySnapshot("m1", snapshot([r1, r2, r3]));
    store.setStatus("m1", "online");
    store.addActivity("m1", r1, NOW - 1_000);
    store.addActivity("m1", r2, NOW - 2_000);
    store.addActivity("m1", r3, NOW - 3_000);

    const handle = otherWords(
      store,
      [local, fakeRemote],
      new ClosedList([]),
      {
        readsTranscript: (a) => a.conversation !== undefined,
        newestPage: async () => {
          throw new Error("fallback should not run");
        },
      },
      () => NOW,
    );
    const server = { timeout() {} } as unknown as Bun.Server<undefined>;
    const get = async () => {
      const res = await handle(new Request("http://127.0.0.1/words"), server, {
        machine: "storm",
        pane: "w1:p1",
      });
      return JSON.parse(
        new TextDecoder().decode(Bun.gunzipSync(await res.arrayBuffer())),
      ) as OtherWords;
    };

    expect(await get()).toEqual({
      words: ["alpha_word", "beta_word"],
      symbols: ["alpha_sym", "beta_sym"],
    });
    const firstCalls = readFileSync(log, "utf8").trim().split("\n");
    expect(firstCalls).toHaveLength(1);
    expect(firstCalls[0]).toStartWith("agent query words|");

    // Second request retries only "bad" in one query; "alpha" and "beta" stay cached.
    await get();
    const allCalls = readFileSync(log, "utf8").trim().split("\n");
    expect(allCalls).toHaveLength(2);
    const secondInput = JSON.parse(allCalls[1]?.split("|")[1] ?? "{}");
    expect(
      secondInput.conversations.map((c: { value: string }) => c.value),
    ).toEqual(["bad"]);

    // When a remote machine's ama lacks `words` (exit 2), the remote reader
    // does not run, local words still answer, and a later request retries.
    const oldBin = join(dir, "old-bin");
    mkdirSync(oldBin);
    writeFileSync(join(oldBin, "ama"), "#!/bin/sh\nexit 2\n");
    chmodSync(join(oldBin, "ama"), 0o755);
    const olderRemote: Target = {
      id: "m2",
      label: "remote-old",
      ssh: ["env", `PATH=${oldBin}:${process.env.PATH}`],
    };
    const mixStore = new Store([local, olderRemote]);
    mixStore.applySnapshot(
      "local",
      snapshot([
        agent("w1:p1", "own", "/repo"),
        agent("w1:p2", "here", "/repo"),
      ]),
    );
    mixStore.setStatus("local", "online");
    mixStore.applySnapshot("m2", snapshot([agent("w1:a", "remote", "/repo")]));
    mixStore.setStatus("m2", "online");
    const localReads: unknown[] = [];
    const mixHandle = otherWords(
      mixStore,
      [local, olderRemote],
      new ClosedList([]),
      {
        readsTranscript: (a) => a.conversation !== undefined,
        async newestPage(a, ssh) {
          localReads.push([a.conversation?.value, ssh]);
          return {
            entries: [
              {
                kind: "reply",
                text: "local_word",
                final: true,
                time: null,
                at: 0,
                n: 0,
              } as Entry,
            ],
            before: null,
            end: 1,
          };
        },
      },
      () => NOW,
    );
    const getMix = async () => {
      const res = await mixHandle(
        new Request("http://127.0.0.1/words"),
        server,
        { machine: "storm", pane: "w1:p1" },
      );
      return JSON.parse(
        new TextDecoder().decode(Bun.gunzipSync(await res.arrayBuffer())),
      ) as OtherWords;
    };
    expect(await getMix()).toEqual({ words: ["local_word"], symbols: [] });
    expect(localReads).toEqual([["here", null]]);
    // After live sync brings `words` to that machine, the next request picks it up.
    writeFileSync(
      join(oldBin, "ama"),
      `#!/bin/sh\ncat >/dev/null\nprintf '{"answer":[{"words":["synced_word"],"symbols":[]}]}\\n'\n`,
    );
    expect(await getMix()).toEqual({
      words: ["local_word", "synced_word"],
      symbols: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
