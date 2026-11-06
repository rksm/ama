import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "../conversation/entries.ts";
import type {
  AgentStatus,
  HerdrAgent,
  LayoutSnapshot,
  Target,
} from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import type { ConversationReader } from "./conversation.ts";
import type { Program } from "./programs.ts";
import { sendPrompt } from "./prompt.ts";
import { rewindAgent, showsPrompt, stopAgent, type Timing } from "./rewind.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const PANE = "w1:p1";
const TIMING: Timing = {
  step: 0,
  poll: 0,
  stop: 20,
  screen: 0,
  done: 0,
  ctrlC: 0,
};
const server = { timeout() {} };

/** A screen from the live tests, as in screen.test.ts. */
function fixture(name: string): string {
  return readFileSync(
    join(import.meta.dir, "fixtures/screens", `${name}.ansi`),
    "utf8",
  );
}

/**
 * An agent of `program` whose screen starts as fixture `start`. Each write
 * to it must be the next of `steps`, and turns its screen into that step's
 * fixture, or keeps it with null, or with "!" makes each later read fail.
 * Herdr's state starts as `status` and
 * turns `afterEsc` on Esc, idle by default. Keys wait for `hold`.
 * `prompts` are the conversation's prompts, by offset.
 */
function agent(
  program: Program,
  start: string,
  steps: [string, string | null][],
  options: {
    status?: AgentStatus;
    afterEsc?: AgentStatus;
    hold?: Promise<void>;
    prompts?: [number, string][];
    /** Splits the conversation into two pages, which share the line at this offset. */
    pageAt?: number;
    /** Lines that hold every word but do not parse, such as cut ones. */
    unreadable?: number[];
  } = {},
) {
  let screen = fixture(start);
  let status = options.status ?? "idle";
  const writes: string[] = [];
  /** When each write came. */
  const times: number[] = [];
  const write = (what: string) => {
    writes.push(what);
    times.push(Date.now());
    const step = steps[writes.length - 1];
    if (step?.[0] !== what) throw new Error(`unexpected write: ${what}`);
    if (step[1] === "!") screen = "!";
    else if (step[1]) screen = fixture(step[1]);
    if (what === "keys esc") status = options.afterEsc ?? "idle";
  };
  const herdr: HerdrAgent = {
    pane_id: PANE,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: program,
    agent_status: status,
    agent_session: { source: "herdr", agent: program, kind: "id", value: "s" },
    state_change_seq: 1,
  };
  const layout = (): LayoutSnapshot => ({
    workspaces: [{ workspace_id: "w1", label: "w", number: 1 }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "1" }],
    panes: [{ pane_id: PANE, tab_id: "w1:t1" }],
    agents: [{ ...herdr, agent_status: status }],
  });
  const store = new Store(7, [local]);
  store.applySnapshot("local", layout());

  const client = {
    async readPane() {
      if (screen === "!") throw new Error("the connection to agent-1 dropped");
      return screen;
    },
    async promptAgent(_target: Target, _pane: string, text: string) {
      write(`prompt ${text}`);
    },
    async sendKeys(_target: Target, _pane: string, keys: string[]) {
      await options.hold;
      write(`keys ${keys.join(" ")}`);
    },
    async snapshot() {
      return layout();
    },
  } as unknown as ActionClient;

  const entries: Entry[] = (options.prompts ?? []).map(([at, text]) => ({
    kind: "prompt",
    text,
    absorbed: false,
    images: [],
    time: null,
    at,
    n: 0,
  }));
  const reader = {
    async lineEntries(_agent: unknown, _ssh: unknown, at: number) {
      return entries.filter((e) => e.at === at);
    },
    async newestPage() {
      const split = options.pageAt;
      return split === undefined
        ? { entries, before: null, end: 1_000 }
        : {
            entries: entries.filter((e) => e.at >= split),
            before: split,
            end: 1_000,
          };
    },
    // As readPage: the older page holds the line at `before` again.
    async olderPage(_agent: unknown, _ssh: unknown, before: number) {
      return {
        entries: entries.filter((e) => e.at <= before),
        before: null,
        end: before,
      };
    },
    // As the grep: every prompt that holds the word, and the lines that do not parse.
    async promptsWith(_agent: unknown, _ssh: unknown, word: string) {
      return [
        ...entries.flatMap((e) =>
          e.kind === "prompt" && e.text.includes(word)
            ? [{ at: e.at, text: e.text }]
            : [],
        ),
        ...(options.unreadable ?? []).map((at) => ({ at, text: null })),
      ];
    },
  } as unknown as ConversationReader;

  const path = { machine: "local", pane: PANE };
  const post = (body: unknown) =>
    new Request("http://127.0.0.1/", {
      method: "POST",
      body: JSON.stringify(body),
    });
  return {
    writes,
    times,
    entries,
    stop: () =>
      stopAgent(post({}), server, path, store, [local], client, TIMING),
    /** A prompt through the route that the page uses. */
    prompt: (text: string) =>
      sendPrompt(post({ text }), server, path, store, [local], client),
    rewind: (body: unknown, timing = TIMING) =>
      rewindAgent(
        post(body),
        server,
        path,
        store,
        [local],
        client,
        reader,
        timing,
      ),
  };
}

async function answer(response: Promise<Response>) {
  const res = await response;
  return { status: res.status, body: await res.json() };
}

const OK8 =
  "Reply with OK 8\nThis prompt has a second line.\nAnd a third.\nAnd a fourth.";
const OK7 =
  "Reply with OK 7. This sentence only makes the prompt longer than one row of the pane, so that we can see how the menu cuts it off at the edge.";

test("a stop sends one Esc and empties the box that the stop filled", async () => {
  const claude = agent(
    "claude",
    "claude-turn-queued",
    [
      ["keys esc", "claude-stopped-early"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    { status: "working" },
  );
  expect(await answer(claude.stop())).toEqual({
    status: 200,
    body: { box: "Write a 1500-word story about a fox. No tools." },
  });
  expect(claude.writes).toEqual(["keys esc", "keys ctrl+c"]);
});

test("a stop never sends C-c to an empty box", async () => {
  const codex = agent(
    "codex",
    "codex-turn-queued",
    [["keys esc", "codex-stopped-box"]],
    {
      status: "working",
    },
  );
  expect(await answer(codex.stop())).toEqual({
    status: 200,
    body: { box: null },
  });
  expect(codex.writes).toEqual(["keys esc"]);
});

test("a stop refuses an agent that does not work, and one that keeps working", async () => {
  const idle = agent("pi", "pi-start-empty", []);
  expect((await answer(idle.stop())).status).toBe(409);
  expect(idle.writes).toEqual([]);

  const busy = agent("pi", "pi-turn-queued", [["keys esc", null]], {
    status: "working",
    afterEsc: "working",
  });
  expect(await answer(busy.stop())).toEqual({
    status: 409,
    body: { error: "the agent still works 10 s after Esc" },
  });
  // The box stays as it is.
  expect(busy.writes).toEqual(["keys esc"]);
});

test("a stop stops when C-c leaves text in the box", async () => {
  const pi = agent(
    "pi",
    "pi-turn-queued",
    [
      ["keys esc", "pi-stopped-box"],
      ["keys ctrl+c", null],
    ],
    { status: "working" },
  );
  const { status, body } = await answer(pi.stop());
  expect(status).toBe(409);
  expect(body.error).toContain("did not empty");
});

test("one route at a time sends keys to an agent: a prompt waits out a stop", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const codex = agent(
    "codex",
    "codex-turn-queued",
    [["keys esc", "codex-stopped-box"]],
    { status: "working", hold },
  );
  const stop = answer(codex.stop());
  const second = await answer(codex.stop());
  const prompt = await answer(codex.prompt("also check the tests"));
  release();
  expect((await stop).status).toBe(200);
  const busy =
    "the dashboard is still sending keys to this agent; try again when it is done";
  expect(second).toEqual({ status: 409, body: { error: busy } });
  expect(prompt).toEqual({ status: 409, body: { error: busy } });
  expect(codex.writes).toEqual(["keys esc"]);
});

test("a stop of Claude that keeps working says that Claude may run queued prompts", async () => {
  const claude = agent("claude", "claude-turn-queued", [["keys esc", null]], {
    status: "working",
    afterEsc: "working",
  });
  const { status, body } = await answer(claude.stop());
  expect(status).toBe(409);
  expect(body.error).toBe(
    "the agent still works 10 s after Esc; Claude may be running the prompts that were queued during the turn",
  );
});

test("a stop leaves the box of an agent that asks for an approval alone", async () => {
  const codex = agent("codex", "codex-turn-queued", [["keys esc", null]], {
    status: "working",
    afterEsc: "blocked",
  });
  expect(await answer(codex.stop())).toEqual({
    status: 200,
    body: { box: null },
  });
  expect(codex.writes).toEqual(["keys esc"]);
});

test("Claude rewinds with /rewind, ↑ per row from (current), and the option's number", async () => {
  const claude = agent(
    "claude",
    "claude-start-empty",
    [
      ["prompt /rewind", "claude-rewind-paste-up0"],
      ["keys up", "claude-rewind-paste-up1"],
      ["keys up", "claude-rewind-paste-up2"],
      ["keys enter", "claude-rewind-options-nocode"],
      ["keys 1", "claude-rewound-paste"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    {
      prompts: [
        [100, "Reply with OK 6"],
        [200, OK8],
        [300, OK7],
      ],
    },
  );
  // No file changed since that prompt, so Claude offers no code option.
  expect(await answer(claude.rewind({ at: 200, files: true }))).toEqual({
    status: 200,
    body: { text: OK8, box: null, files: false },
  });
});

test("Claude counts a skill command as a row, and its quote wraps a long line", async () => {
  const wide =
    "Reply with OK 1. This first line is longer than the width of the pane, so that we can see whether the confirmation cuts it with an ellipsis or wraps it.\nThis is the second line.";
  const claude = agent(
    "claude",
    "claude-start-empty",
    [
      ["prompt /rewind", "claude-rewind-skill-open"],
      ["keys up", "claude-rewind-skill-up1"],
      ["keys up", "claude-rewind-skill-up2"],
      ["keys up", "claude-rewind-skill-up3"],
      ["keys enter", "claude-rewind-options-wide"],
      ["keys 1", "claude-rewound-paste"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    {
      prompts: [
        [100, wide],
        [200, "/say-ok with some arguments"],
        [300, "Reply with OK 3"],
      ],
    },
  );
  expect(await answer(claude.rewind({ at: 100, files: false }))).toEqual({
    status: 200,
    body: { text: wide, box: null, files: false },
  });
});

test("a prompt that an earlier rewind dropped is no row", async () => {
  const claude = agent(
    "claude",
    "claude-start-empty",
    [
      ["prompt /rewind", "claude-rewind-paste-up0"],
      ["keys up", "claude-rewind-paste-up1"],
      ["keys up", "claude-rewind-paste-up2"],
      ["keys enter", "claude-rewind-options-nocode"],
      ["keys 1", "claude-rewound-paste"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    {
      prompts: [
        [200, OK8],
        [250, "Dropped by the rewind"],
        [300, OK7],
      ],
    },
  );
  // Claude records the rewind with the next prompt: OK 7 goes on after the
  // line at 240, so the prompt at 250 is out of the conversation.
  claude.entries.push({
    kind: "rewind",
    after: 240,
    time: null,
    at: 300,
    n: 1,
  });
  expect(await answer(claude.rewind({ at: 200, files: false }))).toEqual({
    status: 200,
    body: { text: OK8, box: null, files: false },
  });
});

test("Claude restores the files when asked and offered", async () => {
  const edit =
    'Use the Edit tool to append a line "three" to notes.txt, then reply with OK 11';
  const claude = agent(
    "claude",
    "claude-box-typed",
    [
      ["keys ctrl+c", "claude-box-cleared"],
      ["prompt /rewind", "claude-rewind-open"],
      ["keys up", "claude-rewind-edit-selected"],
      ["keys enter", "claude-rewind-options-edit"],
      ["keys 1", "claude-rewound-code"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    { prompts: [[100, edit]] },
  );
  const timing = { ...TIMING, ctrlC: 100 };
  expect(await answer(claude.rewind({ at: 100, files: true }, timing))).toEqual(
    {
      status: 200,
      body: { text: edit, box: "hello", files: true },
    },
  );
  // The second C-c waits until timing.ctrlC has passed since the first.
  const [first, second] = claude.writes.flatMap((w, i) =>
    w === "keys ctrl+c" ? [claude.times[i] ?? 0] : [],
  );
  expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(100);
});

test("a menu row that is not the prompt leaves the menu and changes nothing", async () => {
  // The transcript misses OK 7, so one ↑ selects OK 7 and not OK 8.
  const claude = agent(
    "claude",
    "claude-start-empty",
    [
      ["prompt /rewind", "claude-rewind-paste-up0"],
      ["keys up", "claude-rewind-paste-up1"],
      ["keys esc", "claude-start-empty"],
    ],
    { prompts: [[200, OK8]] },
  );
  const { status, body } = await answer(
    claude.rewind({ at: 200, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toEndWith("not this prompt; no rewind happened");
  expect(claude.writes.at(-1)).toBe("keys esc");
});

test("Codex rewinds with Esc, Esc, ← per later prompt, and Enter", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-open"],
      ["keys left", "codex-rewind-left1"],
      ["keys left", "codex-rewind-left2"],
      ["keys left", null],
      ["keys left", "codex-rewind-left4"],
      ["keys enter", "codex-rewound"],
      ["keys ctrl+c", "codex-start-empty"],
    ],
    {
      prompts: [
        [100, "Reply with OK 3"],
        [200, "Run the shell command sleep 40, then reply with DONE"],
        [300, "Reply with B"],
        [400, OK8],
        [500, OK7],
      ],
    },
  );
  expect(await answer(codex.rewind({ at: 100, files: false }))).toEqual({
    status: 200,
    body: { text: "Reply with OK 3", box: null, files: false },
  });
});

test("pages that share a line count its prompt once", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-open"],
      ["keys left", "codex-rewind-left1"],
      ["keys left", "codex-rewind-left2"],
      ["keys left", null],
      ["keys left", "codex-rewind-left4"],
      ["keys enter", "codex-rewound"],
      ["keys ctrl+c", "codex-start-empty"],
    ],
    {
      prompts: [
        [100, "Reply with OK 3"],
        [200, "Run the shell command sleep 40, then reply with DONE"],
        [300, "Reply with B"],
        [400, OK8],
        [500, OK7],
      ],
      // The newest page starts with "Reply with B", and the older one ends with it.
      pageAt: 300,
    },
  );
  expect(await answer(codex.rewind({ at: 100, files: false }))).toEqual({
    status: 200,
    body: { text: "Reply with OK 3", box: null, files: false },
  });
});

test("a line that the search cannot read counts as a twin", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-left4"],
      ["keys esc", "codex-start-empty"],
    ],
    { prompts: [[100, "Reply with OK 3"]], unreadable: [50] },
  );
  // No other prompt is near it, so nothing tells its row from the cut line's.
  const { status, body } = await answer(
    codex.rewind({ at: 100, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toStartWith("no prompt near this one tells its row");
  expect(codex.writes).not.toContain("keys enter");
});

test("Codex refuses a steer, and the server empties the box it filled", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-open"],
      ["keys left", "codex-rewind-left1"],
      ["keys left", "codex-rewind-left2"],
      ["keys enter", "codex-rewind-steer-refused"],
      ["keys ctrl+c", "codex-box-cleared"],
    ],
    {
      prompts: [
        [300, "Reply with B"],
        [400, OK8],
        [500, OK7],
      ],
    },
  );
  const { status, body } = await answer(
    codex.rewind({ at: 300, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toContain("the selected prompt is a steer");
});

test("Pi rewinds with /tree, C-u, ↑ per later prompt, Enter, and No summary", async () => {
  const pi = agent(
    "pi",
    "pi-start-empty",
    [
      ["prompt /tree", "pi-tree-open"],
      ["keys ctrl+u", "pi-tree-users"],
      ["keys up", "pi-tree-users-up1"],
      ["keys enter", "pi-tree-summary-ask"],
      ["keys enter", "pi-rewound"],
      ["keys ctrl+c", "pi-start-empty"],
    ],
    {
      prompts: [
        [200, OK8],
        [300, OK7],
      ],
    },
  );
  expect(await answer(pi.rewind({ at: 200, files: false }))).toEqual({
    status: 200,
    body: { text: OK8, box: null, files: false },
  });
});

test("a working agent stops before the rewind", async () => {
  const pi = agent(
    "pi",
    "pi-turn-queued",
    [
      ["keys esc", "pi-stopped-box"],
      ["keys ctrl+c", "pi-start-empty"],
      ["prompt /tree", "pi-tree-open"],
      ["keys ctrl+u", "pi-tree-users"],
      ["keys enter", "pi-tree-summary-ask"],
      ["keys enter", "pi-rewound"],
      ["keys ctrl+c", "pi-start-empty"],
    ],
    { status: "working", prompts: [[300, OK7]] },
  );
  // pi-rewound shows OK 8 in the box; the route empties whatever it shows.
  const { status, body } = await answer(pi.rewind({ at: 300, files: false }));
  expect(status).toBe(200);
  expect(body).toEqual({ text: OK7, box: "Reply with B", files: false });
});

test("a prompt with a twin of the same text is told by the prompt before it", async () => {
  // A count that is off by one would land on the newer "Reply with B".
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-open"],
      ["keys left", "codex-rewind-left1"],
      ["keys left", "codex-rewind-left2"],
      ["keys left", "codex-rewind-left2"],
      // The walk: one row older, "Reply with OK 3" is the only one, then back.
      ["keys left", "codex-rewind-left4"],
      ["keys right", "codex-rewind-left2"],
      ["keys enter", "codex-rewound"],
      ["keys ctrl+c", "codex-start-empty"],
    ],
    {
      prompts: [
        [50, "Reply with OK 3"],
        [100, "Reply with B"],
        [150, "Reply with B"],
        [200, OK8],
        [300, OK7],
      ],
      // The picked prompt starts the newest page, so the walk reads the older one.
      pageAt: 100,
    },
  );
  expect(await answer(codex.rewind({ at: 100, files: false }))).toEqual({
    status: 200,
    body: { text: "Reply with B", box: null, files: false },
  });
});

test("twins with no other prompt near them leave the menu", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-left2"],
      ["keys left", "codex-rewind-left2"],
      // No older prompt; the newer one is the twin itself, then back.
      ["keys right", "codex-rewind-left2"],
      ["keys left", "codex-rewind-left2"],
      ["keys esc", "codex-start-empty"],
    ],
    {
      prompts: [
        [100, "Reply with B"],
        [200, "Reply with B"],
      ],
    },
  );
  const { status, body } = await answer(
    codex.rewind({ at: 100, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toBe(
    "no prompt near this one tells its row from that of another prompt that reads the same, so rewind it in the terminal; no rewind happened",
  );
});

test("a walk that meets a row it does not expect leaves the menu", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-left2"],
      // The menu opened on the older twin, as after a count that is off: the
      // row before it is "Reply with OK 3", where the conversation holds the
      // older "Reply with B".
      ["keys left", "codex-rewind-left4"],
      ["keys esc", "codex-start-empty"],
    ],
    {
      prompts: [
        [50, "Reply with OK 3"],
        [100, "Reply with B"],
        [150, "Reply with B"],
      ],
    },
  );
  const { status, body } = await answer(
    codex.rewind({ at: 150, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toStartWith(
    'codex selects "Reply with OK 3", not the prompt that the conversation holds 1 row before this one',
  );
  expect(codex.writes).not.toContain("keys enter");
});

test("a cut row that another prompt starts with too is told by a newer prompt", async () => {
  const claude = agent(
    "claude",
    "claude-start-empty",
    [
      ["prompt /rewind", "claude-rewind-paste-up0"],
      ["keys up", "claude-rewind-paste-up1"],
      ["keys up", "claude-rewind-paste-up2"],
      // Older: the row shows "Reply with OK 8…" again, which tells nothing.
      ["keys up", "claude-rewind-paste-up2"],
      ["keys down", "claude-rewind-paste-up2"],
      // Newer: "Reply with OK 7. …" is the only one, so the place holds.
      ["keys down", "claude-rewind-paste-up1"],
      ["keys up", "claude-rewind-paste-up2"],
      ["keys enter", "claude-rewind-options-nocode"],
      ["keys 1", "claude-rewound-paste"],
      ["keys ctrl+c", "claude-box-cleared"],
    ],
    {
      prompts: [
        [100, "Reply with OK 8 and nothing else"],
        [200, OK8],
        [300, OK7],
      ],
    },
  );
  // The row "Reply with OK 8…" shows both prompts' start.
  expect(await answer(claude.rewind({ at: 200, files: false }))).toEqual({
    status: 200,
    body: { text: OK8, box: null, files: false },
  });
});

test("a failed rewind answers the text that it took out of the box", async () => {
  // The transcript misses OK 7, so the menu selects OK 7 and not OK 8.
  const pi = agent(
    "pi",
    "pi-stopped-box",
    [
      ["keys ctrl+c", "pi-start-empty"],
      ["prompt /tree", "pi-tree-open"],
      ["keys ctrl+u", "pi-tree-users"],
      ["keys esc", "pi-start-empty"],
    ],
    { prompts: [[200, OK8]] },
  );
  const { status, body } = await answer(pi.rewind({ at: 200, files: false }));
  expect(status).toBe(409);
  expect(body.box).toBe("Reply with B");
});

test("a failed read after C-c still answers the text that C-c took", async () => {
  const pi = agent(
    "pi",
    "pi-turn-queued",
    [
      ["keys esc", "pi-stopped-box"],
      ["keys ctrl+c", "!"],
    ],
    { status: "working" },
  );
  expect(await answer(pi.stop())).toEqual({
    status: 502,
    body: { error: "the connection to agent-1 dropped", box: "Reply with B" },
  });
  const again = agent("pi", "pi-stopped-box", [["keys ctrl+c", "!"]], {
    prompts: [[200, OK8]],
  });
  const { status, body } = await answer(
    again.rewind({ at: 200, files: false }),
  );
  expect(status).toBe(502);
  expect(body.box).toBe("Reply with B");
});

test("a rewind that fails after a stop says that the agent stopped its turn", async () => {
  // The transcript misses OK 7, so the menu selects OK 7 and not OK 8.
  const pi = agent(
    "pi",
    "pi-turn-queued",
    [
      ["keys esc", "pi-stopped-box"],
      ["keys ctrl+c", "pi-start-empty"],
      ["prompt /tree", "pi-tree-open"],
      ["keys ctrl+u", "pi-tree-users"],
      ["keys esc", "pi-start-empty"],
    ],
    { status: "working", prompts: [[200, OK8]] },
  );
  const { status, body } = await answer(pi.rewind({ at: 200, files: false }));
  expect(status).toBe(409);
  expect(body.error).toEndWith(
    "not this prompt; no rewind happened; the agent stopped its turn",
  );
  expect(body.box).toBe("Reply with B");
});

test("a rewind whose box does not empty at the end still answers the prompt", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-left4"],
      ["keys enter", "codex-rewound"],
      ["keys ctrl+c", null],
    ],
    { prompts: [[100, "Reply with OK 3"]] },
  );
  expect(await answer(codex.rewind({ at: 100, files: false }))).toEqual({
    status: 409,
    body: {
      error:
        "the rewind happened, but the prompt box of codex did not empty after C-c",
      text: "Reply with OK 3",
    },
  });
});

test("after the key that picks, a slow screen gets no Esc", async () => {
  const codex = agent(
    "codex",
    "codex-start-empty",
    [
      ["keys esc", "codex-esc1"],
      ["keys esc", "codex-rewind-left4"],
      ["keys enter", null],
    ],
    { prompts: [[100, "Reply with OK 3"]] },
  );
  const { status, body } = await answer(
    codex.rewind({ at: 100, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toEndWith(
    "the rewind may have happened, so check the terminal",
  );
  expect(codex.writes.at(-1)).toBe("keys enter");
});

test("a rewind refuses a blocked agent", async () => {
  const codex = agent("codex", "codex-stopped-box", [], {
    status: "blocked",
    prompts: [[100, "Reply with OK 3"]],
  });
  const { status, body } = await answer(
    codex.rewind({ at: 100, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toBe(
    "the agent is blocked; rewind it while it waits for a prompt",
  );
  expect(codex.writes).toEqual([]);
});

test("a rewind checks its input and the prompt at `at`", async () => {
  const codex = agent("codex", "codex-start-empty", [], {
    prompts: [[100, "Reply with OK 3"]],
  });
  expect((await answer(codex.rewind({ at: -1, files: false }))).status).toBe(
    400,
  );
  expect((await answer(codex.rewind({ at: 100 }))).status).toBe(400);
  // Only Claude restores files.
  expect((await answer(codex.rewind({ at: 100, files: true }))).status).toBe(
    400,
  );
  expect((await answer(codex.rewind({ at: 150, files: false }))).status).toBe(
    409,
  );
  // A rewind item at 400 dropped everything after 50.
  codex.entries.push({ kind: "rewind", after: 50, time: null, at: 400, n: 0 });
  const { status, body } = await answer(
    codex.rewind({ at: 100, files: false }),
  );
  expect(status).toBe(409);
  expect(body.error).toBe("a rewind dropped this prompt already");
  expect(codex.writes).toEqual([]);
});

test("a row matches its prompt whole, or its start or end when the program cut it", () => {
  const all = (text: string) => ({ text, part: "all" as const });
  const start = (text: string) => ({ text, part: "start" as const });
  const end = (text: string) => ({ text, part: "end" as const });
  expect(
    showsPrompt(
      all("Reply with OK 8 This prompt"),
      "Reply with OK 8\nThis prompt",
    ),
  ).toBe(true);
  expect(showsPrompt(all("Fix it"), "Fix it now")).toBe(false);
  expect(showsPrompt(start("Fix it"), "Fix it now")).toBe(true);
  // Claude and Pi show a cut prompt's start, so a prompt that holds the
  // row's text further on is no match.
  expect(
    showsPrompt(start("Fix the tests:"), "Please Fix the tests: again"),
  ).toBe(false);
  expect(showsPrompt(end("filler 49"), "Start\nfiller 48\nfiller 49")).toBe(
    true,
  );
  expect(showsPrompt(end("filler 48"), "Start\nfiller 48\nfiller 49")).toBe(
    false,
  );
  expect(showsPrompt(start(""), "Fix it")).toBe(false);
});
