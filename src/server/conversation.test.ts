// The conversation routes through a real server on a free port, with a store
// that the test fills and a fake transcript reader.

import { afterEach, expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { Agent, Follower, Page } from "../conversation/read.ts";
import type { Subagent } from "../conversation/subagents.ts";
import type { ReplyPart } from "../runner/runner.ts";
import { Cleaner } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import type {
  ConversationReader,
  LiveMessage,
  OlderPage,
  Outline,
  PromptHistory,
  SubagentList,
  TaskOutput,
} from "./conversation.ts";
import { record } from "./fixtures/record.ts";
import { shareFollows } from "./follows.ts";
import { Switcher } from "./harness.ts";
import type { MachineClient, Target } from "./machine.ts";
import { PageStreams } from "./page-streams.ts";
import {
  agentOf,
  type RecordView,
  type RunnerFields,
  type Snapshot,
} from "./records.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "d8f90e", label: "agent-1", ssh: ["ssh"] };

function agent(pane: string, session: string | null): RecordView {
  return {
    id: pane,
    workspaceId: "w1",
    harness: "claude",
    name: "main",
    status: "working",
    conversation: session
      ? { source: "herdr:claude", agent: "claude", kind: "id", value: session }
      : undefined,
    seq: 1,
    unread: false,
    runner: agentOf(record({})).runner,
  };
}

function reply(at: number, text: string): Entry {
  return { kind: "reply", text, final: true, time: null, at, n: 0 };
}

function snapshot(agents: RecordView[]): Snapshot {
  return {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents,
  };
}

interface FakeFollower {
  session: string | undefined;
  from: number;
  check: string | undefined;
  send: (entries: Entry[], end: number, check?: string) => void;
  /** Ends the follower by itself, as a dropped SSH connection or a replaced file would. */
  end: (result: Awaited<Follower["ended"]>) => void;
  stopped: boolean;
  chain?: readonly string[];
}

const subagent: Subagent = {
  id: "a1",
  label: "Explore",
  description: "Find the routes",
  startedAt: 1_000,
  lastWrite: 2_000,
  bytes: 300,
  done: true,
  depth: 1,
  parent: null,
  call: "toolu_1",
  model: { model: "claude-opus-5-5", effort: "xhigh" },
  context: { tokens: 250_000, window: 1_000_000 },
};

/** The fake's name of a transcript: the session, and the subagent after a space. */
function transcriptName(agent: Agent): string {
  const session = agent.conversation?.value ?? "";
  return agent.subagent === undefined
    ? session
    : `${session} ${agent.subagent}`;
}

/**
 * Transcripts by session: s1 and s2 have one, and s3 has none yet. The
 * dashboard reads the transcript of each agent with a session. s1 has the
 * subagent a1.
 */
function fakeReader() {
  const pages: Record<string, Page> = {
    s1: { entries: [reply(0, "first")], before: null, end: 100 },
    s2: { entries: [reply(0, "fresh")], before: null, end: 40 },
    "s1 a1": { entries: [reply(0, "sub")], before: null, end: 20 },
  };
  const followers: FakeFollower[] = [];
  const reader: ConversationReader = {
    async newestPage(agent) {
      return pages[transcriptName(agent)] ?? null;
    },
    async olderPage(agent, _ssh, before) {
      if (!pages[transcriptName(agent)]) return null;
      return { entries: [reply(before - 10, "older")], before: 0, end: before };
    },
    async spanPage(agent, _ssh, span) {
      if (!pages[transcriptName(agent)]) return null;
      return "after" in span
        ? {
            entries: [reply(span.after, "newer")],
            before: span.after,
            end: span.after + 10,
          }
        : {
            entries: [reply(span.before - 10, "back")],
            before: span.from,
            end: span.before,
          };
    },
    async lineEntries(agent, _ssh, at, _signal, previous) {
      if (!pages[transcriptName(agent)] || at !== 0) return null;
      if (previous !== undefined) return [reply(0, `after ${previous}`)];
      return [reply(0, "x".repeat(5_000))];
    },
    async readOutline(agent) {
      const name = transcriptName(agent);
      const page = pages[name];
      if (!page) return null;
      const prompt = { at: 0, n: 0, who: "you" as const, text: name };
      return { prompts: [{ ...prompt, time: null }], end: page.end };
    },
    async promptsWith() {
      return [];
    },
    follow(agent, _ssh, from, onEntries, chain, check) {
      const ended = Promise.withResolvers<Awaited<Follower["ended"]>>();
      const follower: FakeFollower = {
        session: agent.conversation?.value,
        from,
        check,
        send: onEntries,
        chain,
        end: ended.resolve,
        stopped: false,
      };
      followers.push(follower);
      return {
        ended: ended.promise,
        stop() {
          follower.stopped = true;
          ended.resolve({ reason: "stopped", fresh: false });
        },
      };
    },
    readsTranscript: (agent) => agent.conversation !== undefined,
    readModel: async () => ({ model: null, effort: null }),
    async listSubagents(agent) {
      return agent.conversation?.value === "s1" ? [subagent] : [];
    },
    // Names the folder it got, so a test sees the route's choice.
    async readPromptHistory(folder) {
      return [{ text: "fix it", time: 1, harness: "pi", folder }];
    },
    async readTaskOutput(task) {
      return `output of ${task.id}`;
    },
  };
  return { reader, pages, followers };
}

let stop = () => {};
afterEach(() => stop());

function setup(machines?: Map<string, MachineClient>) {
  const store = new Store([local, remote]);
  store.applySnapshot(
    "local",
    snapshot([
      agent("w1:p1", "s1"),
      agent("w1:p2", null),
      agent("w1:p3", "s3"),
    ]),
  );
  // As a machine's watch does after a snapshot. agent-1 is still connecting.
  store.setStatus("local", "online");
  const { reader, pages, followers } = fakeReader();
  const refresher = new Refresher(store, [local, remote], {
    client: {} as RefreshClient,
    concurrency: 1,
    machines: new Map(),
  });
  const server = serve({
    port: 0,
    store,
    refresher,
    targets: [local, remote],
    cleaner: new Cleaner(store),
    switcher: new Switcher(store, new Map()),
    conversations: reader,
    save: () => {},
    closed: new ClosedList([]),
    // Its code stays unread, so the streams name only the retry time.
    pages: new PageStreams(),
    machines,
  });
  stop = () => server.stop(true);
  const base = `http://127.0.0.1:${server.port}/api/agents`;
  const get = (path: string, init?: RequestInit) =>
    fetch(`${base}/${path}`, init);
  return { store, reader, pages, followers, server, get };
}

/**
 * Reads a live stream one event at a time; null when the stream ended. A
 * block without data, such as a retry time alone, gives its retry time to
 * the next event.
 */
function events(res: Response) {
  if (!res.body) throw new Error("no body");
  const body = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async (): Promise<{
    id?: string;
    retry?: string;
    message: LiveMessage;
  } | null> => {
    let retry: string | undefined;
    for (;;) {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await body.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n\n");
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const id = lines.find((l) => l.startsWith("id: "))?.slice(4);
      retry ??= lines.find((l) => l.startsWith("retry: "))?.slice(7);
      const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
      if (data !== undefined) return { id, retry, message: JSON.parse(data) };
    }
  };
}

test("an older page and a line in full, with the machine's label or ID", async () => {
  const { get } = setup();
  const older = await get("storm/w1:p1/conversation?before=100");
  expect(older.status).toBe(200);
  expect(older.headers.get("cache-control")).toBe("no-store");
  expect((await older.json()) as OlderPage).toEqual({
    entries: [reply(90, "older")],
    before: 0,
  });
  const line = await get("local/w1:p1/entry?at=0");
  expect(line.headers.get("cache-control")).toBe("no-store");
  expect(await line.json()).toEqual({ entries: [reply(0, "x".repeat(5_000))] });
  // A Codex prompt loads with the line before it, which holds its images.
  const withPrevious = await get("storm/w1:p1/entry?at=0&previous=3");
  expect(await withPrevious.json()).toEqual({ entries: [reply(0, "after 3")] });
});

test("a page of a span reads into a gap, forward from its start or back to it, and names its end", async () => {
  const { get } = setup();
  expect(
    await (await get("storm/w1:p1/conversation?after=0&until=200")).json(),
  ).toEqual({ entries: [reply(0, "newer")], before: 0, end: 10 });
  expect(
    await (await get("storm/w1:p1/conversation?before=100&from=40")).json(),
  ).toEqual({ entries: [reply(90, "back")], before: 40, end: 100 });
  for (const query of ["after=0&until=x", "before=100&from=-1", "after=1.5"])
    expect((await get(`storm/w1:p1/conversation?${query}`)).status).toBe(400);
});

test("GET outline lists the conversation's prompts, also a subagent's", async () => {
  const { get } = setup();
  const prompt = { at: 0, n: 0, who: "you" as const, time: null };
  const outline = await get("storm/w1:p1/outline");
  expect(outline.headers.get("cache-control")).toBe("no-store");
  expect((await outline.json()) as Outline).toEqual({
    prompts: [{ ...prompt, text: "s1" }],
    end: 100,
  });
  const sub = await get("storm/w1:p1/subagents/a1/outline");
  expect(await sub.json()).toEqual({
    prompts: [{ ...prompt, text: "s1 a1" }],
    end: 20,
  });
  // No session, and no transcript yet.
  expect((await get("storm/w1:p2/outline")).status).toBe(404);
  expect((await get("storm/w1:p3/outline")).status).toBe(404);
  expect((await get("storm/w9:p9/outline")).status).toBe(404);
  const post = await get("storm/w1:p1/outline", { method: "POST" });
  expect(post.status).toBe(405);
});

test("without an offset, the conversation is the newest page", async () => {
  const { get } = setup();
  const newest = await get("storm/w1:p1/conversation");
  expect(newest.headers.get("cache-control")).toBe("no-store");
  expect((await newest.json()) as OlderPage).toEqual({
    entries: [reply(0, "first")],
    before: null,
  });
});

test("a page of a chain names the conversation's stints, in the answer and on the live stream", async () => {
  const { get, pages } = setup();
  const stints = [
    { at: 0, harness: "claude", model: "claude-opus-5-5" },
    { at: 60, harness: "codex", model: "gpt-6.2-sol" },
  ];
  const s1 = pages.s1 as Page;
  pages.s1 = { ...s1, stints, chain: ["rollout"] };
  expect(await (await get("storm/w1:p1/conversation")).json()).toEqual({
    entries: [reply(0, "first")],
    before: null,
    stints,
  });
  const next = events(await get("storm/w1:p1/live"));
  await next(); // the agent
  expect((await next())?.message).toEqual({
    type: "page",
    session: "s1",
    page: { entries: [reply(0, "first")], before: null, stints },
  });
});

test("an offset must be a whole number", async () => {
  const { get } = setup();
  for (const query of [
    "before=",
    "before=-1",
    "before=1.5",
    "before=1e3",
    "before=0x10",
    "before=%2010",
    "before=9007199254740993",
  ]) {
    const res = await get(`storm/w1:p1/conversation?${query}`);
    expect([query, res.status]).toEqual([query, 400]);
  }
  expect((await get("storm/w1:p1/entry?at=abc")).status).toBe(400);
  expect((await get("storm/w1:p1/entry?before=0")).status).toBe(400);
  expect((await get("storm/w1:p1/entry?at=0&previous=-1")).status).toBe(400);
});

test("without a transcript that the dashboard reads, the reads answer 404 and the stream sends no page", async () => {
  const { get, followers, store } = setup();
  expect((await get("storm/w1:p2/conversation?before=10")).status).toBe(404);
  expect((await get("storm/w1:p2/entry?at=0")).status).toBe(404);
  expect((await get("storm/w1:p1/entry?at=7")).status).toBe(404);
  expect((await get("storm/w9:p9/conversation?before=10")).status).toBe(404);
  expect((await get("agent-1/w1:p1/entry?at=0")).status).toBe(404);

  const next = events(await get("storm/w1:p2/live"));
  expect((await next())?.message.type).toBe("agent");
  // No ID: a reconnect gets a fresh page.
  expect(await next()).toEqual({
    id: "-",
    message: { type: "page", session: null, page: null },
  });
  expect(followers).toEqual([]);
  // A reconnect could not help, so the stream goes on with the agent's changes.
  store.applyAgents("local", [{ ...agent("w1:p2", null), name: "shell" }]);
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: { record: { name: "shell" } },
  });
});

test("the stream for an agent that the server does not list says it is gone and ends", async () => {
  const { get } = setup();
  const gone = (machine: string): LiveMessage => ({
    type: "agent",
    agent: null,
    machine,
    workspace: null,
    name: null,
    labels: [],
  });
  const res = await get("local/w9:p9/live");
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(await res.text()).toBe(
    `retry: 2000\ndata: ${JSON.stringify(gone("storm"))}\n\n`,
  );
  // A machine that the server does not list keeps the name from the URL.
  const next = events(await get("nowhere/w1:p1/live"));
  expect((await next())?.message).toEqual(gone("nowhere"));
  expect(await next()).toBeNull();
});

test("before a machine's first snapshot, or while it is offline, a missing agent's stream only asks the browser to try again", async () => {
  const { get, store } = setup();
  expect(await (await get("agent-1/w1:p1/live")).text()).toBe("retry: 2000\n");

  store.applySnapshot("d8f90e", snapshot([agent("w1:p1", "s1")]));
  store.setStatus("d8f90e", "online");
  const next = events(await get("agent-1/w1:p1/live"));
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: { record: { id: "w1:p1" } },
    machine: "agent-1",
  });

  store.setStatus("d8f90e", "offline", "ssh: no route");
  expect(await (await get("d8f90e/w9:p9/live")).text()).toBe("retry: 2000\n");
});

test("a missing transcript sends an empty page and ends the stream, and a reconnect reads again", async () => {
  const { get, pages, followers } = setup();
  const next = events(await get("storm/w1:p3/live"));
  expect((await next())?.message.type).toBe("agent");
  expect(await next()).toEqual({
    id: "-",
    message: {
      type: "page",
      session: "s3",
      page: { entries: [], before: null },
    },
  });
  expect(await next()).toBeNull();

  // Claude writes its transcript at the first prompt.
  pages.s3 = { entries: [reply(0, "hello")], before: null, end: 30 };
  const again = events(await get("storm/w1:p3/live"));
  await again();
  expect(await again()).toEqual({
    id: "s3 30",
    message: {
      type: "page",
      session: "s3",
      page: { entries: [reply(0, "hello")], before: null },
    },
  });
  expect(followers.map((f) => [f.session, f.from])).toEqual([["s3", 30]]);
});

test("a reader error answers 502 on the reads, and on the stream an error message and the end", async () => {
  const { get, reader } = setup();
  const refused = async (): Promise<never> => {
    throw new Error("ssh: connection refused");
  };
  const newestPage = reader.newestPage;
  reader.olderPage = refused;
  reader.newestPage = refused;
  const res = await get("storm/w1:p1/conversation?before=10");
  expect([res.status, await res.json()]).toEqual([
    502,
    { error: "ssh: connection refused" },
  ]);

  const next = events(await get("storm/w1:p1/live"));
  await next();
  expect(await next()).toEqual({
    message: { type: "error", error: "ssh: connection refused" },
  });
  expect(await next()).toBeNull();

  // The read works again, so the reconnect gets the page.
  reader.newestPage = newestPage;
  const again = events(await get("storm/w1:p1/live"));
  await again();
  expect((await again())?.message).toMatchObject({
    type: "page",
    session: "s1",
  });
});

test("the live stream sends the agent, the newest page, and new entries with their IDs", async () => {
  const { get, followers } = setup();
  const res = await get("storm/w1:p1/live");
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const next = events(res);

  const first = await next();
  expect(first?.id).toBeUndefined();
  expect(first?.retry).toBe("300");
  expect(first?.message).toMatchObject({
    type: "agent",
    agent: { record: { id: "w1:p1" } },
    machine: "storm",
    workspace: "alpha",
    name: "main",
    labels: [],
  });
  expect(await next()).toEqual({
    id: "s1 100",
    message: {
      type: "page",
      session: "s1",
      page: { entries: [reply(0, "first")], before: null },
    },
  });
  expect(followers.map((f) => [f.session, f.from])).toEqual([["s1", 100]]);
  followers[0]?.send([reply(100, "more")], 150);
  expect(await next()).toEqual({
    id: "s1 150",
    message: { type: "entries", entries: [reply(100, "more")] },
  });
});

/** A machine client whose streams of the reply the test drives. */
function replyMachine() {
  const streams: {
    id: string;
    send: (reply: ReplyPart | null) => void;
    stopped: boolean;
  }[] = [];
  const client: MachineClient = {
    call: async () => ({ ok: true }),
    run: async () => "",
    stream(id, onReply) {
      const stream = { id, send: onReply, stopped: false };
      streams.push(stream);
      return {
        stop() {
          stream.stopped = true;
        },
      };
    },
    stop() {},
  };
  return { client, streams };
}

/** A runner's agent whose harness does `activity`. */
const runnerAgent = (activity: RunnerFields["activity"]): RecordView => ({
  ...agent("w1:p1", "s1"),
  runner: {
    activity,
    requests: [],
    queue: [],
    rev: 1,
    turns: 0,
    readTurns: 0,
    parent: null,
    profile: "claude",
    notes: [],
    closed: null,
    model: null,
    effort: null,
    permissionMode: null,
    asks: false,
    context: null,
    run: null,
    rewind: null,
    proto: 1,
    needsRestart: null,
    background: [],
  },
});

test("while a turn runs, the stream passes the runner's reply on, without an ID", async () => {
  const { client, streams } = replyMachine();
  const { get, store } = setup(new Map([["local", client]]));
  store.applyAgents("local", [runnerAgent("working")]);
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  expect(streams.map((s) => [s.id, s.stopped])).toEqual([["w1:p1", false]]);
  const part = { id: "m1", at: 0, text: "Hel" };
  streams[0]?.send(part);
  // No ID: the browser's last event ID stays the transcript's place.
  expect(await next()).toEqual({ message: { type: "reply", reply: part } });
  streams[0]?.send(null);
  expect(await next()).toEqual({ message: { type: "reply", reply: null } });

  // The turn's end stops the stream, and the next turn starts another.
  store.applyAgents("local", [runnerAgent("idle")]);
  expect((await next())?.message.type).toBe("agent");
  expect(streams[0]?.stopped).toBe(true);
  store.applyAgents("local", [runnerAgent("working")]);
  await next();
  expect(streams.map((s) => s.stopped)).toEqual([true, false]);
});

test("an idle agent's page streams nothing, and a page that leaves stops its stream", async () => {
  const { client, streams } = replyMachine();
  const { get, store } = setup(new Map([["local", client]]));
  store.applyAgents("local", [runnerAgent("idle")]);
  const idle = events(await get("storm/w1:p1/live"));
  await idle();
  expect(streams).toEqual([]);

  // Two pages stream each on their own.
  store.applyAgents("local", [runnerAgent("working")]);
  await idle();
  const leave = new AbortController();
  const other = events(await get("storm/w1:p1/live", { signal: leave.signal }));
  await other();
  expect(streams.map((s) => s.stopped)).toEqual([false, false]);
  leave.abort();
  await Bun.sleep(20);
  expect(streams.map((s) => s.stopped)).toEqual([false, true]);
});

test("a reconnect with the session in Last-Event-ID follows on without a page", async () => {
  const { get, followers } = setup();
  const next = events(
    await get("storm/w1:p1/live", { headers: { "Last-Event-ID": "s1 150" } }),
  );
  expect((await next())?.message.type).toBe("agent");
  expect(followers.map((f) => [f.session, f.from])).toEqual([["s1", 150]]);
  followers[0]?.send([reply(150, "after")], 200);
  expect((await next())?.message.type).toBe("entries");

  // An ID of another session gets the newest page.
  const stale = events(
    await get("storm/w1:p1/live", { headers: { "Last-Event-ID": "s0 150" } }),
  );
  await stale();
  expect((await stale())?.message.type).toBe("page");
  expect(followers[1]?.from).toBe(100);
});

test("SSE IDs carry a cursor check, empty batches send cursor events, and malformed IDs get a fresh page", async () => {
  const { get, followers } = setup();
  const check1 = "0123456789abcdef";
  const check2 = "fedcba9876543210";

  // An empty initial batch writes a named cursor event (no message); a
  // non-empty batch writes the three-part ID with data.
  const res = await get("storm/w1:p1/live");
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  const readUntil = async (needle: string) => {
    while (!raw.includes(needle)) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) break;
      raw += decoder.decode(chunk.value, { stream: true });
    }
  };
  await readUntil('"type":"page"');
  followers[0]?.send([], 100, check1);
  await readUntil(`event: cursor\nid: s1 100 ${check1}\ndata:\n\n`);
  expect(raw).not.toContain('"type":"entries"');
  followers[0]?.send([reply(100, "hi")], 150, check2);
  await readUntil(`id: s1 150 ${check2}\ndata:`);
  await reader?.cancel();

  // Resuming with a three-part ID passes offset and check to follow().
  const withCheck = events(
    await get("storm/w1:p1/live", {
      headers: { "Last-Event-ID": `s1 150 ${check2}` },
    }),
  );
  expect((await withCheck())?.message.type).toBe("agent");
  expect(followers[1]?.from).toBe(150);
  expect(followers[1]?.check).toBe(check2);
  followers[1]?.send([reply(150, "next")], 200, check1);
  expect(await withCheck()).toMatchObject({
    id: `s1 200 ${check1}`,
    message: { type: "entries" },
  });

  // Resuming with a wrong check: follow() ends fresh, clearing the ID so the
  // next connect fetches a fresh page.
  const wrong = await get("storm/w1:p1/live", {
    headers: { "Last-Event-ID": `s1 150 ${check1}` },
  });
  await Bun.sleep(10);
  expect(followers[2]?.check).toBe(check1);
  followers[2]?.end({ reason: "cursor check failed", fresh: true });
  expect(await wrong.text()).toEndWith(
    "\n\nevent: cursor\nid: -\ndata:\n\nretry: 2000\n\n",
  );

  // An old two-part ID still resumes without a check.
  const legacy = events(
    await get("storm/w1:p1/live", { headers: { "Last-Event-ID": "s1 150" } }),
  );
  expect((await legacy())?.message.type).toBe("agent");
  expect(followers[3]?.from).toBe(150);
  expect(followers[3]?.check).toBeUndefined();

  // Malformed IDs get a fresh page.
  for (const badId of [
    "s1 150 nothex",
    "s1 150 0123456789abcdef extra",
    "s1 150 012345",
    "s1 abc",
    "-",
  ]) {
    const before = followers.length;
    const stream = events(
      await get("storm/w1:p1/live", { headers: { "Last-Event-ID": badId } }),
    );
    await stream();
    expect((await stream())?.message.type).toBe("page");
    expect(followers[before]?.from).toBe(100);
    expect(followers[before]?.check).toBeUndefined();
  }
  // Trailing space via query parameter (HTTP trims header whitespace) also gets a fresh page.
  {
    const before = followers.length;
    const stream = events(
      await get("storm/w1:p1/live?last-event-id=s1%20150%20"),
    );
    await stream();
    expect((await stream())?.message.type).toBe("page");
    expect(followers[before]?.from).toBe(100);
    expect(followers[before]?.check).toBeUndefined();
  }
});

test("a new stream resumes after the ID that its address names, and the header wins", async () => {
  const { get, followers } = setup();
  const next = events(await get("storm/w1:p1/live?last-event-id=s1%20150"));
  expect((await next())?.message.type).toBe("agent");
  expect(followers.map((f) => f.from)).toEqual([150]);

  // The browser's own reconnect sends its newer ID as the header.
  const again = events(
    await get("storm/w1:p1/live?last-event-id=s1%20150", {
      headers: { "Last-Event-ID": "s1 200" },
    }),
  );
  expect((await again())?.message.type).toBe("agent");
  expect(followers.map((f) => f.from)).toEqual([150, 200]);
});

test("a new session stops the follower and starts over with its newest page", async () => {
  const { get, followers, store } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  store.applySnapshot("local", snapshot([agent("w1:p1", "s2")]));
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: { record: { conversation: { value: "s2" } } },
  });
  expect(await next()).toEqual({
    id: "s2 40",
    message: {
      type: "page",
      session: "s2",
      page: { entries: [reply(0, "fresh")], before: null },
    },
  });
  expect(followers.map((f) => [f.session, f.from, f.stopped])).toEqual([
    ["s1", 100, true],
    ["s2", 40, false],
  ]);
});

test("a runner's agent that names its config folder later starts over with the page from there", async () => {
  const { get, followers, store } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  // The same session, which the harness now names in its profile's folder.
  const named = agent("w1:p1", "s1");
  named.conversation = {
    ...named.conversation,
    configDir: "/profile",
  } as RecordView["conversation"];
  store.applySnapshot("local", snapshot([named]));
  expect((await next())?.message.type).toBe("agent");
  expect((await next())?.message).toMatchObject({
    type: "page",
    session: "s1",
  });
  expect(followers.map((f) => [f.session, f.stopped])).toEqual([
    ["s1", true],
    ["s1", false],
  ]);
});

test("rollout changes resume the stream, and a replaced chain sends a fresh page", async () => {
  const { get, followers, store, pages } = setup();
  const codex: RecordView = {
    ...agent("w1:p1", "s1"),
    harness: "codex",
    conversation: {
      agent: "codex",
      kind: "id",
      value: "s1",
      source: "herdr:codex",
    },
  };
  const initial = pages.s1;
  if (!initial) throw new Error("missing initial page");
  initial.chain = ["root"];
  store.applySnapshot("local", snapshot([codex]));
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  expect(followers[0]?.chain).toEqual(["root"]);
  store.applySnapshot(
    "local",
    snapshot([{ ...codex, status: "idle", seq: 2 }]),
  );
  await next();
  expect(followers).toHaveLength(1); // Status changes need no new transcript read.
  followers[0]?.send([reply(100, "more")], 150);
  await next();
  followers[0]?.end({
    reason: "Codex rollout changed",
    fresh: false,
    restart: true,
    chain: ["root"],
  });
  await Bun.sleep(0);
  expect(followers[1]?.from).toBe(150);
  expect(followers[1]?.chain).toEqual(["root"]);
  followers[1]?.send(
    [{ kind: "rewind", at: 150, n: 0, after: 100, time: null }],
    200,
  );
  expect((await next())?.id).toBe("s1 200");
  pages.s1 = {
    entries: [{ kind: "rewind", at: 150, n: 0, after: 50, time: null }],
    before: null,
    end: 200,
    chain: ["root", "replacement"],
  };
  followers[1]?.end({
    reason: "Codex history was replaced",
    fresh: true,
    restart: true,
  });
  expect(await next()).toMatchObject({
    id: "s1 200",
    message: {
      type: "page",
      session: "s1",
      page: { entries: pages.s1.entries, before: null },
    },
  });
  expect(followers[2]?.chain).toEqual(["root", "replacement"]);
  expect(followers[2]?.from).toBe(200);
});

test("when the agent leaves, the stream sends null and ends", async () => {
  const { get, followers, store } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  store.applyAgents("local", [agent("w1:p2", null)]);
  expect((await next())?.message).toEqual({
    type: "agent",
    agent: null,
    machine: "storm",
    workspace: "alpha",
    name: "main",
    labels: [],
  });
  expect(await next()).toBeNull();
  expect(followers[0]?.stopped).toBe(true);
});

test("when the store only hides the agent, the stream says so and ends", async () => {
  const { get, store } = setup();
  store.setSettings({ showSubAgents: true });
  const worker = {
    ...agent("w1:p4", null),
    runner: agentOf(record({ parent: "w1:p1" })).runner,
  };
  store.applyAgents("local", [agent("w1:p1", "s1"), worker]);
  const next = events(await get("storm/w1:p4/live"));
  await next();
  await next();
  store.setSettings({ showSubAgents: false });
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: null,
    hidden: true,
  });
  expect(await next()).toBeNull();
});

test("when its follower ends, the stream sends the reason and ends, so the browser resumes", async () => {
  const { get, followers } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  followers[0]?.end({ reason: "ssh: connection closed", fresh: false });
  expect(await next()).toEqual({
    message: { type: "error", error: "ssh: connection closed" },
  });
  expect(await next()).toBeNull();
});

test("when its follower's cursor can never work again, the stream clears the event ID and ends", async () => {
  const { get, followers } = setup();
  const res = await get("storm/w1:p1/live", {
    headers: { "Last-Event-ID": "s1 150" },
  });
  // Such as after a sync replaced the file under the same session.
  followers[0]?.end({ reason: "byte 150 does not start a line", fresh: true });
  expect(await res.text()).toEndWith(
    "\n\nevent: cursor\nid: -\ndata:\n\nretry: 2000\n\n",
  );

  // Without an ID, the reconnect gets a fresh page.
  const next = events(await get("storm/w1:p1/live"));
  await next();
  expect(await next()).toEqual({
    id: "s1 100",
    message: {
      type: "page",
      session: "s1",
      page: { entries: [reply(0, "first")], before: null },
    },
  });
  expect(followers.map((f) => f.from)).toEqual([150, 100]);
});

test("the follower stops when the client leaves or the server stops", async () => {
  const { get, followers, server } = setup();
  const leave = new AbortController();
  const next = events(await get("storm/w1:p1/live", { signal: leave.signal }));
  await next();
  await next();
  leave.abort();
  await Bun.sleep(20);
  expect(followers[0]?.stopped).toBe(true);

  const stays = events(await get("storm/w1:p1/live"));
  await stays();
  await stays();
  server.stop(true);
  await Bun.sleep(20);
  expect(followers[1]?.stopped).toBe(true);
});

test("shared followers serve two live streams from one follower and stop on server shutdown", async () => {
  const { get, followers, reader, server } = setup();
  reader.follow = shareFollows(reader.follow);

  const leave1 = new AbortController();
  const next1 = events(
    await get("storm/w1:p1/live", { signal: leave1.signal }),
  );
  await next1(); // agent
  await next1(); // page (end 100)
  expect(followers).toHaveLength(1);

  followers[0]?.send([reply(100, "first")], 150);
  expect(await next1()).toEqual({
    id: "s1 150",
    message: { type: "entries", entries: [reply(100, "first")] },
  });

  // Second stream resumes from 100, shares the follower, and replays 100->150.
  const next2 = events(
    await get("storm/w1:p1/live", { headers: { "Last-Event-ID": "s1 100" } }),
  );
  await next2(); // agent
  expect(followers).toHaveLength(1);
  expect(await next2()).toEqual({
    id: "s1 150",
    message: { type: "entries", entries: [reply(100, "first")] },
  });

  // First client leaves; follower stays open for the second client.
  leave1.abort();
  await Bun.sleep(20);
  expect(followers[0]?.stopped).toBe(false);

  followers[0]?.send([reply(150, "second")], 200);
  expect(await next2()).toEqual({
    id: "s1 200",
    message: { type: "entries", entries: [reply(150, "second")] },
  });

  // Server shutdown closes the remaining stream and stops the underlying follower.
  server.stop(true);
  await Bun.sleep(20);
  expect(followers[0]?.stopped).toBe(true);
});

test("GET subagents lists the agent's subagents with the agent's names", async () => {
  const { get } = setup();
  const res = await get("storm/w1:p1/subagents");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect((await res.json()) as SubagentList).toEqual({
    machine: "storm",
    workspace: "alpha",
    name: "main",
    subagents: [subagent],
  });
  const none = await get("local/w1:p2/subagents");
  expect(((await none.json()) as SubagentList).subagents).toEqual([]);
  expect((await get("storm/w9:p9/subagents")).status).toBe(404);
});

test("GET subagents fills in a subagent's context window from the store when known", async () => {
  const { get, store, reader } = setup();
  store.applySnapshot(
    "local",
    snapshot([
      {
        ...agent("w1:p1", "s1"),
        harness: "antigravity",
        runner: {
          ...agent("w1:p1", "s1").runner,
          model: "gemini-4-neon",
          effort: "high",
          context: { tokens: 12_000, window: 1_000_000 },
        },
      },
    ]),
  );
  reader.listSubagents = async () => [
    {
      ...subagent,
      model: { model: "gemini-4-neon", effort: "xhigh" },
      context: { tokens: 40_000, window: null },
    },
  ];
  const res = await get("storm/w1:p1/subagents");
  const body = (await res.json()) as SubagentList;
  expect(body.subagents[0]?.context).toEqual({
    tokens: 40_000,
    window: 1_000_000,
  });
});

test("GET prompts reads the prompts of the agent's folder, and with all those of every folder", async () => {
  const { get, store } = setup();
  store.applySnapshot(
    "local",
    snapshot([{ ...agent("w1:p1", "s1"), cwd: "/p/app" }]),
  );
  const res = await get("storm/w1:p1/prompts");
  expect(res.headers.get("cache-control")).toBe("no-store");
  // The fake reader names the folder it got.
  const prompt = { text: "fix it", time: 1, harness: "pi" } as const;
  expect((await res.json()) as PromptHistory).toEqual({
    folder: "/p/app",
    prompts: [{ ...prompt, folder: "/p/app" }],
  });
  const all = await get("storm/w1:p1/prompts?all");
  expect((await all.json()) as PromptHistory).toEqual({
    folder: null,
    prompts: [{ ...prompt, folder: null }],
  });
  expect((await get("storm/w9:p9/prompts")).status).toBe(404);
});

test("GET background reads the output of a background task that the agent's view lists", async () => {
  const { get, store } = setup();
  const view = store.agent("local", "w1:p1");
  if (!view) throw new Error("no agent");
  store.setTasks("local", view.record, {
    list: [],
    background: [
      {
        id: "bjchmya29",
        kind: "shell",
        title: "Build",
        status: "running",
        started: null,
        outcome: null,
        output: null,
      },
    ],
  });
  const res = await get("storm/w1:p1/background?id=bjchmya29");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect((await res.json()) as TaskOutput).toEqual({
    output: "output of bjchmya29",
  });
  // Another ID never reaches the reader.
  expect((await get("storm/w1:p1/background?id=b0000000")).status).toBe(404);
  expect((await get("storm/w1:p1/background")).status).toBe(404);
});

test("a subagent's conversation reads as the agent's, by its ID", async () => {
  const { get } = setup();
  const newest = await get("storm/w1:p1/subagents/a1/conversation");
  expect(newest.headers.get("cache-control")).toBe("no-store");
  expect((await newest.json()) as OlderPage).toEqual({
    entries: [reply(0, "sub")],
    before: null,
  });
  const older = await get("storm/w1:p1/subagents/a1/conversation?before=30");
  expect(await older.json()).toEqual({
    entries: [reply(20, "older")],
    before: 0,
  });
  const line = await get("storm/w1:p1/subagents/a1/entry?at=0");
  expect(line.headers.get("cache-control")).toBe("no-store");
  expect(await line.json()).toEqual({ entries: [reply(0, "x".repeat(5_000))] });

  // No such subagent of this agent, as when its file names another parent.
  expect((await get("storm/w1:p1/subagents/a2/conversation")).status).toBe(404);
  expect((await get("storm/w9:p9/subagents/a1/conversation")).status).toBe(404);
  expect((await get("storm/w1:p1/subagents/a1/live")).status).toBe(404);
  expect((await get("storm/w1:p1/subagents/a1/entry?at=x")).status).toBe(400);
  const post = await get("storm/w1:p1/subagents/a1/conversation", {
    method: "POST",
  });
  expect(post.status).toBe(405);
});

test("a subagent ID that could leave its folder gets a 400", async () => {
  const { get } = setup();
  // fetch resolves a plain "..", so it never reaches the server.
  for (const id of ["a.b", "%2E%2E%2Fa", "a%2Fb", "a%20b", "x".repeat(129)]) {
    const res = await get(`storm/w1:p1/subagents/${id}/conversation`);
    expect([id, res.status]).toEqual([id, 400]);
  }
});
