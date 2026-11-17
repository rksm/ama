import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EditRefused } from "../conversation/edited-copy.ts";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import { editConversation, importCommand } from "./edit-block.ts";
import { Store } from "./state.ts";

const FAST = { poll: 1, settle: 1, done: 50 };
const CLAUDE = "bfa9e999-fa57-4377-b535-8ea04c945b40";
const CODEX = "01a1e91c-c376-7311-be13-8e6fd840d588";

let home: string;
/** This machine, as a machine whose home is `home`: the copy goes there. */
let target: Target;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  target = { id: "local", label: "storm", ssh: ["env", `HOME=${home}`] };
  // The fixtures of src/conversation/edited-copy.test.ts.
  const fixtures = join(import.meta.dir, "../conversation/fixtures");
  const place = async (format: string, path: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await Bun.write(
      join(home, path),
      await readFile(join(fixtures, format, "edit.jsonl")),
    );
  };
  await place("claude", `.claude/projects/-work/${CLAUDE}.jsonl`);
  await place(
    "codex",
    `.codex/sessions/2026/11/17/rollout-2026-11-17T10-45-37-${CODEX}.jsonl`,
  );
  await place(
    "pi",
    ".pi/agent/sessions/--work--/2026-11-17T10-48-05-277Z_x.jsonl",
  );
});
afterAll(() => rm(home, { recursive: true }));

/** The screens of the live tests in docs/rewind.org. */
const screen = (name: string) =>
  readFile(join(import.meta.dir, "fixtures/screens", `${name}.ansi`), "utf8");

/**
 * One agent in workspace w1. Each read of its pane gives the next of
 * `screens`, and then the last. After /import, a Pi agent shows the
 * question about the typed path. The fake Herdr lists a new session once a
 * /resume or /import reached a Claude or Pi agent, as their hooks do, or
 * once the server reported a Codex session.
 */
function setup(
  patch: Partial<HerdrAgent>,
  screens: string[],
  /** What Herdr says at each snapshot, and then at the last: the store can be a poll behind. */
  now: Partial<HerdrAgent>[] = [],
) {
  const agent = {
    pane_id: "w1:p1",
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "idle",
    state_change_seq: 1,
    cwd: "/work",
    agent_session: {
      agent: "claude",
      kind: "id",
      value: CLAUDE,
      source: "herdr:claude",
    },
    ...patch,
  } as HerdrAgent;
  const store = new Store(7, [target]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: [agent],
  });
  const calls: string[] = [];
  let session: string | null = null;
  let asked: string | null = null;
  let read = 0;
  let snapshots = 0;
  const client = {
    async readPane() {
      calls.push("read");
      if (asked)
        return ` Import session\n Replace current session with\n ${asked}?\n → Yes\n   No\n ↑↓ navigate  enter select  escape/ctrl+c cancel\n`;
      return screens[Math.min(read++, screens.length - 1)] ?? "";
    },
    async promptAgent(_target: Target, _pane: string, text: string) {
      calls.push(text);
      const [command = "", value = ""] = text.split(" ");
      if (command === "/import") asked = value;
      if (command === "/resume" && agent.agent === "claude") session = value;
    },
    async sendKeys(_target: Target, _pane: string, keys: string[]) {
      calls.push(keys.join(" "));
      session = asked;
      asked = null;
    },
    async reportSession(
      _target: Target,
      _pane: string,
      program: string,
      value: string,
    ) {
      calls.push(`report ${program}`);
      session = value;
    },
    async snapshot() {
      const reported = session && { ...agent.agent_session, value: session };
      const current = {
        ...agent,
        ...now[Math.min(snapshots++, now.length - 1)],
      };
      return {
        agents: [reported ? { ...current, agent_session: reported } : current],
      };
    },
  } as unknown as ActionClient;
  const post = (body: object) =>
    editConversation(
      new Request("http://127.0.0.1/", {
        method: "POST",
        // The page sends the session that it shows.
        body: JSON.stringify({ session: agent.agent_session?.value, ...body }),
      }),
      { timeout() {} },
      { machine: "storm", pane: "w1:p1" },
      store,
      [target],
      client,
      FAST,
    );
  return { post, calls };
}

/** The byte offset of the transcript's line `i` of the fixture. */
async function lineAt(format: string, i: number): Promise<number> {
  const text = await readFile(
    join(import.meta.dir, "../conversation/fixtures", format, "edit.jsonl"),
    "utf8",
  );
  return text
    .split("\n")
    .slice(0, i)
    .reduce((at, line) => at + Buffer.byteLength(line) + 1, 0);
}

test("A Claude edit resumes the copy with /resume", async () => {
  const { post, calls } = setup({}, [await screen("claude-box-cleared")]);
  const res = await post({
    at: await lineAt("claude", 1),
    n: 0,
    text: "Lime.",
  });
  expect(res.status).toBe(200);
  const { session } = await res.json();
  expect(session).not.toBe(CLAUDE);
  expect(calls).toEqual(["read", "read", `/resume ${session}`]);
  const copy = await readFile(
    join(home, ".claude/projects/-work", `${session}.jsonl`),
    "utf8",
  );
  expect(copy).toContain('"text":"Lime."');
});

test("A Codex edit resumes the copy and reports it to Herdr", async () => {
  const box = await screen("codex-box-cleared");
  const { post, calls } = setup(
    {
      agent: "codex",
      agent_session: {
        agent: "codex",
        kind: "id",
        value: CODEX,
        source: "herdr:codex",
      },
    },
    [box],
  );
  const res = await post({ at: await lineAt("codex", 3), n: 0, text: "Ok." });
  expect(res.status).toBe(200);
  const { session } = await res.json();
  expect(calls).toEqual([
    "read",
    "read",
    `/resume ${session}`,
    "read",
    "report codex",
  ]);
});

test("A Pi edit imports the copy and confirms Pi's question", async () => {
  const path = join(
    home,
    ".pi/agent/sessions/--work--/2026-11-17T10-48-05-277Z_x.jsonl",
  );
  const { post, calls } = setup(
    {
      agent: "pi",
      agent_session: {
        agent: "pi",
        kind: "path",
        value: path,
        source: "herdr:pi",
      },
    },
    [await screen("pi-start-empty")],
  );
  const res = await post({ at: await lineAt("pi", 1), n: 0, text: "Blue." });
  expect(res.status).toBe(200);
  const { session } = await res.json();
  expect(dirname(session)).toBe(dirname(path));
  expect(calls).toEqual([
    "read",
    "read",
    `/import ${session}`,
    "read",
    "enter",
  ]);
});

test("An edit needs an idle agent, an empty prompt box, and an entry with text", async () => {
  const typed = await screen("claude-box-typed");
  const box = await screen("claude-box-cleared");
  const at = await lineAt("claude", 1);
  expect(
    (
      await setup({ agent_status: "working" }, [box]).post({
        at,
        n: 0,
        text: "x",
      })
    ).status,
  ).toBe(409);
  expect(
    (await setup({ agent: "grok" }, [box]).post({ at, n: 0, text: "x" }))
      .status,
  ).toBe(409);
  const { post, calls } = setup({}, [typed]);
  const held = await post({ at, n: 0, text: "x" });
  expect(held.status).toBe(409);
  expect((await held.json()).error).toContain("holds text");
  expect(calls).toEqual(["read"]);
  const fresh = setup({}, [box]);
  expect((await fresh.post({ at, n: 0, text: " " })).status).toBe(400);
  expect((await fresh.post({ at: -1, n: 0, text: "x" })).status).toBe(400);
  // The middle of a line, and an item that the line does not hold.
  expect((await fresh.post({ at: at + 1, n: 0, text: "x" })).status).toBe(409);
  expect((await fresh.post({ at, n: 5, text: "x" })).status).toBe(409);
  expect(fresh.calls.filter((c) => c.startsWith("/"))).toEqual([]);
});

test("An edit asks Herdr whether the agent works, since the store can be a poll behind", async () => {
  const box = await screen("claude-box-cleared");
  const { post, calls } = setup({}, [box], [{ agent_status: "working" }]);
  const res = await post({ at: await lineAt("claude", 1), n: 0, text: "x" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("the agent is working");
  expect(calls).toEqual([]);
});

test("An edit names the session that the page showed, and Herdr must still report it", async () => {
  const box = await screen("claude-box-cleared");
  const at = await lineAt("claude", 1);
  const other = setup({}, [box]);
  const stale = await other.post({ session: "elsewhere", at, n: 0, text: "x" });
  expect(stale.status).toBe(409);
  // Robert resumed another conversation in the terminal since the last poll.
  const moved = setup(
    {},
    [box],
    [
      {
        agent_session: {
          agent: "claude",
          kind: "id",
          value: "2871addb-7e5a-406f-ba66-466cdae8c770",
          source: "herdr:claude",
        },
      },
    ],
  );
  const res = await moved.post({ at, n: 0, text: "x" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("another conversation");
  expect([...other.calls, ...moved.calls]).toEqual([]);
});

test("An edit checks the agent again after the copy, since the agent can start a turn meanwhile", async () => {
  const box = await screen("claude-box-cleared");
  const { post, calls } = setup({}, [box], [{}, { agent_status: "working" }]);
  const res = await post({ at: await lineAt("claude", 1), n: 0, text: "x" });
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("the agent is working");
  expect(calls).toEqual(["read"]);
});

test("Pi's /import quotes a path with whitespace or quotes in the other kind of quote", () => {
  expect(importCommand("/s/a.jsonl")).toBe("/import /s/a.jsonl");
  expect(importCommand("/s/my work/a.jsonl")).toBe(
    '/import "/s/my work/a.jsonl"',
  );
  expect(importCommand('/s/my "draft"/a.jsonl')).toBe(
    `/import '/s/my "draft"/a.jsonl'`,
  );
  expect(() => importCommand(`/s/"it's"/a.jsonl`)).toThrow(EditRefused);
});
