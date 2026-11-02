// The conversation routes through a real server on a free port, with a store
// that the test fills and a fake transcript reader.

import { afterEach, expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import type { Page } from "../conversation/read.ts";
import type { HerdrAgent, Snapshot, Target } from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import type {
  ConversationReader,
  LiveMessage,
  OlderPage,
} from "./conversation.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
const remote: Target = { id: "d8f90e", label: "agent-1", ssh: ["ssh"] };

function agent(pane: string, session: string | null): HerdrAgent {
  return {
    pane_id: pane,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: "working",
    agent_session: session
      ? { source: "herdr:claude", agent: "claude", kind: "id", value: session }
      : undefined,
    state_change_seq: 1,
  };
}

function reply(at: number, text: string): Entry {
  return { kind: "reply", text, final: true, time: null, at, n: 0 };
}

function snapshot(agents: HerdrAgent[]): Snapshot {
  return {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "main" }],
    agents,
  };
}

interface FakeFollower {
  session: string | undefined;
  from: number;
  send: (entries: Entry[], end: number) => void;
  /** Ends the follower as a dropped SSH connection would. */
  end: (reason: string) => void;
  stopped: boolean;
}

/** Transcripts by session: s1 and s2 have one; an agent without a session has none. */
function fakeReader() {
  const pages: Record<string, Page> = {
    s1: { entries: [reply(0, "first")], before: null, end: 100 },
    s2: { entries: [reply(0, "fresh")], before: null, end: 40 },
  };
  const followers: FakeFollower[] = [];
  const reader: ConversationReader = {
    async newestPage(agent) {
      return pages[agent.agent_session?.value ?? ""] ?? null;
    },
    async olderPage(agent, _ssh, before) {
      if (!pages[agent.agent_session?.value ?? ""]) return null;
      return { entries: [reply(before - 10, "older")], before: 0, end: before };
    },
    async lineEntries(agent, _ssh, at) {
      if (!pages[agent.agent_session?.value ?? ""] || at !== 0) return null;
      return [reply(0, "x".repeat(5_000))];
    },
    follow(agent, _ssh, from, onEntries) {
      const ended = Promise.withResolvers<string>();
      const follower: FakeFollower = {
        session: agent.agent_session?.value,
        from,
        send: onEntries,
        end: ended.resolve,
        stopped: false,
      };
      followers.push(follower);
      return {
        ended: ended.promise,
        stop() {
          follower.stopped = true;
          ended.resolve("stopped");
        },
      };
    },
  };
  return { reader, followers };
}

let stop = () => {};
afterEach(() => stop());

function setup() {
  const store = new Store(7, [local, remote]);
  store.applySnapshot(
    "local",
    snapshot([agent("w1:p1", "s1"), agent("w1:p2", null)]),
  );
  const { reader, followers } = fakeReader();
  const refresher = new Refresher(store, [local, remote], {
    client: {} as RefreshClient,
    effort: "low",
    concurrency: 1,
    save: () => {},
  });
  const server = serve({
    port: 0,
    store,
    refresher,
    targets: [local, remote],
    actions: {} as ActionClient,
    conversations: reader,
  });
  stop = () => server.stop(true);
  const base = `http://127.0.0.1:${server.port}/api/agents`;
  const get = (path: string, init?: RequestInit) =>
    fetch(`${base}/${path}`, init);
  return { store, reader, followers, server, get };
}

/** Reads a live stream one event at a time; null when the stream ended. */
function events(res: Response) {
  if (!res.body) throw new Error("no body");
  const body = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async (): Promise<{ id?: string; message: LiveMessage } | null> => {
    while (!buffer.includes("\n\n")) {
      const { value, done } = await body.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const lines = buffer.slice(0, end).split("\n");
    buffer = buffer.slice(end + 2);
    const id = lines.find((l) => l.startsWith("id: "))?.slice(4);
    const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "";
    return { id, message: JSON.parse(data) };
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
});

test("an offset must be a whole number", async () => {
  const { get } = setup();
  for (const query of [
    "",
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
});

test("without a transcript, the reads answer 404 and the stream sends no page", async () => {
  const { get, followers } = setup();
  expect((await get("storm/w1:p2/conversation?before=10")).status).toBe(404);
  expect((await get("storm/w1:p2/entry?at=0")).status).toBe(404);
  expect((await get("storm/w1:p1/entry?at=7")).status).toBe(404);
  expect((await get("storm/w9:p9/conversation?before=10")).status).toBe(404);
  expect((await get("agent-1/w1:p1/live")).status).toBe(404);

  const next = events(await get("storm/w1:p2/live"));
  expect((await next())?.message.type).toBe("agent");
  // An empty ID: a reconnect gets a fresh page.
  expect(await next()).toEqual({
    id: "",
    message: { type: "page", session: null, page: null },
  });
  expect(followers).toEqual([]);
});

test("a reader error answers 502 on the reads and an error message on the stream", async () => {
  const { get, reader, store } = setup();
  const refused = async (): Promise<never> => {
    throw new Error("ssh: connection refused");
  };
  reader.olderPage = refused;
  reader.newestPage = refused;
  const res = await get("storm/w1:p1/conversation?before=10");
  expect([res.status, await res.json()]).toEqual([
    502,
    { error: "ssh: connection refused" },
  ]);

  const next = events(await get("storm/w1:p1/live"));
  await next();
  expect((await next())?.message).toEqual({
    type: "error",
    error: "ssh: connection refused",
  });
  // The stream goes on with the agent's changes.
  store.applyAgents("local", [{ ...agent("w1:p1", "s1"), name: "fixer" }]);
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: { herdr: { name: "fixer" } },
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
  expect(first?.message).toMatchObject({
    type: "agent",
    agent: { herdr: { pane_id: "w1:p1" } },
    machine: "storm",
    workspace: "alpha",
    tab: "main",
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

test("a new session stops the follower and starts over with its newest page", async () => {
  const { get, followers, store } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  store.applySnapshot("local", snapshot([agent("w1:p1", "s2")]));
  expect((await next())?.message).toMatchObject({
    type: "agent",
    agent: { herdr: { agent_session: { value: "s2" } } },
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
    tab: "main",
  });
  expect(await next()).toBeNull();
  expect(followers[0]?.stopped).toBe(true);
});

test("the stream ends when its follower ends, so the browser reconnects", async () => {
  const { get, followers } = setup();
  const next = events(await get("storm/w1:p1/live"));
  await next();
  await next();
  followers[0]?.end("ssh: connection closed");
  expect(await next()).toBeNull();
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
