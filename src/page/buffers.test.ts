import { describe, expect, test } from "bun:test";
import type { AgentView, Change, TargetInfo } from "../server/state.ts";
import {
  addressIn,
  bufferKind,
  bufferOf,
  closedBuffers,
  closedRecently,
  conversationAgent,
  forgetBuffer,
  type History,
  killBuffer,
  NO_BUFFERS,
  nextBuffer,
  previousBuffer,
  rankBuffers,
  readPlace,
  readTabBuffers,
  rememberPlace,
  replaceBuffer,
  showBuffer,
  type TabBuffers,
  tabMarks,
  touchBuffer,
} from "./buffers.ts";

const A = "/agents/storm/a";
const B = "/agents/storm/b";

test("an address names a buffer by its path alone", () => {
  expect(bufferKind("/")).toBe("overview");
  expect(bufferKind("/closed")).toBe("recently-closed");
  expect(bufferKind("/stats")).toBe("stats");
  expect(bufferKind("/search")).toBe("search");
  expect(bufferKind("/notes")).toBe("notes");
  expect(bufferKind("/routines/storm/mail")).toBe("routine");
  expect(bufferKind("/routines/new")).toBe("routine-new");
  expect(bufferKind("/routines/storm/mail/edit")).toBe("routine-edit");
  expect(bufferKind("/status")).toBe("status");
  expect(bufferKind("/status/log/runner/storm/a-1")).toBe("status-log");
  expect(bufferKind("/status/log/server/storm")).toBe("status-log");
  expect(bufferKind("/status/log/subsystem/copilot")).toBe("status-log");
  expect(bufferKind("/agents/storm/a")).toBe("agent");
  expect(bufferKind("/agents/storm/a/subagents/x")).toBe("subagent");
  expect(bufferKind("/closed/storm/a")).toBe("closed-agent");
  for (const address of [
    "",
    "/?q=1",
    "/agents/storm",
    "/closed/a",
    "/status/log/",
    "/status/log/nope/storm",
    "/status/log/runner/storm/a-1?source=unit",
    "/routines/new#workspace=home",
    "/routines/storm/mail/edit/x",
    "x",
  ]) {
    expect(bufferKind(address)).toBeUndefined();
  }
});

test("a conversation's address names its agent, a subagent's its parent, and a closed agent's none", () => {
  expect(conversationAgent("/agents/storm%20one/a-1?x=1#y")).toEqual({
    machine: "storm one",
    id: "a-1",
  });
  expect(conversationAgent("/agents/storm/a-1/subagents/s9")).toEqual({
    machine: "storm",
    id: "a-1",
  });
  for (const other of [
    "/",
    "/closed",
    "/closed/storm/c-2",
    "/#workspace=storm%3Aw1",
  ])
    expect(conversationAgent(other)).toBeUndefined();
});

test("a shown buffer goes first in the recent order, once", () => {
  let tab = touchBuffer(NO_BUFFERS, "/");
  tab = touchBuffer(tab, A);
  tab = touchBuffer(tab, B);
  expect(tab.recent).toEqual([B, A, "/"]);
  expect(touchBuffer(tab, "/").recent).toEqual(["/", B, A]);
  expect(touchBuffer(tab, B).recent).toEqual([B, A, "/"]);
  expect(NO_BUFFERS.recent).toEqual([]);
});

test("a killed buffer loses its rank and its place", () => {
  let tab: TabBuffers = { recent: [B, A, "/"], places: {} };
  tab = rememberPlace(tab, A, { selected: "e1", scrollY: 40 });
  tab = rememberPlace(tab, "/", { selected: undefined, scrollY: 0 });
  expect(tab.places[A]).toEqual({ selected: "e1", scrollY: 40 });
  tab = rememberPlace(tab, A, { selected: "e2", scrollY: 90 });
  expect(tab.places[A]).toEqual({ selected: "e2", scrollY: 90 });

  const killed = forgetBuffer(tab, A);
  expect(killed.recent).toEqual([B, "/"]);
  expect(killed.places).toEqual({ "/": { selected: undefined, scrollY: 0 } });
  expect(forgetBuffer(killed, "/closed")).toEqual(killed);
});

test("the tab's buffers survive a round trip through JSON", () => {
  let tab: TabBuffers = { recent: [A, "/", "/closed/storm/c"], places: {} };
  tab = rememberPlace(tab, "/", { selected: "storm:a", scrollY: 120.5 });
  tab = rememberPlace(tab, "/closed/storm/c", {
    selected: undefined,
    scrollY: 0,
  });
  // A conversation that followed its bottom, with block and prompt selections.
  tab = rememberPlace(tab, A, {
    selected: "7",
    scrollY: 900,
    bottom: true,
    text: {
      anchor: { key: "7", node: 0, offset: 2 },
      focus: { key: "7", node: 0, offset: 8 },
      marked: true,
    },
    prompt: { start: 1, end: 4, direction: "backward" },
    focus: "prompt",
  });
  // A place with the first item in view.
  tab = rememberPlace(tab, "/closed", {
    selected: "x",
    scrollY: 40,
    anchor: { key: "y", y: -12.5 },
  });
  expect(readTabBuffers(JSON.stringify(tab))).toEqual(tab);
});

test("saved buffers that do not fit read as none", () => {
  const good = { recent: [A], places: { [A]: { scrollY: 0 } } };
  expect(readTabBuffers(JSON.stringify(good))).toEqual({
    recent: [A],
    places: { [A]: { selected: undefined, scrollY: 0 } },
  });
  const bad: unknown[] = [
    null,
    [],
    "text",
    { recent: [A] },
    { places: {} },
    { recent: "/", places: {} },
    { recent: ["/nowhere"], places: {} },
    { recent: [A, A], places: {} },
    { recent: [3], places: {} },
    { recent: [], places: [] },
    { recent: [], places: { "/nowhere": { scrollY: 0 } } },
    { recent: [], places: { [A]: null } },
    { recent: [], places: { [A]: { scrollY: "0" } } },
    { recent: [], places: { [A]: { selected: 4, scrollY: 0 } } },
    { recent: [], places: { [A]: { scrollY: 0, bottom: "yes" } } },
    { recent: [], places: { [A]: { scrollY: 0, anchor: { key: 1, y: 0 } } } },
    { recent: [], places: { [A]: { scrollY: 0, anchor: { key: "k" } } } },
    { recent: [], places: { [A]: { scrollY: 0, text: "bad" } } },
    {
      recent: [],
      places: {
        [A]: {
          scrollY: 0,
          text: {
            anchor: { key: "7", node: -1, offset: 0 },
            focus: { key: "7", node: 0, offset: 0 },
          },
        },
      },
    },
    {
      recent: [],
      places: { [A]: { scrollY: 0, prompt: { start: 0, end: -1 } } },
    },
    {
      recent: [],
      places: {
        [A]: { scrollY: 0, prompt: { start: 0, end: 1, direction: "up" } },
      },
    },
    { recent: [], places: { [A]: { scrollY: 0, focus: "elsewhere" } } },
  ];
  for (const data of bad) {
    expect(readTabBuffers(JSON.stringify(data))).toEqual(NO_BUFFERS);
  }
  expect(readTabBuffers(null)).toEqual(NO_BUFFERS);
  expect(readTabBuffers("{not json")).toEqual(NO_BUFFERS);
});

test("a place reads back with its known fields, or not at all", () => {
  const place = {
    selected: "7",
    scrollY: 900,
    bottom: true,
    anchor: { key: "7", y: -3 },
    text: {
      anchor: { key: "7", node: 0, offset: 2 },
      focus: { key: "7", node: 1, offset: 0 },
    },
    note: {
      anchor: { key: "note:plan", node: 2, offset: 5 },
      focus: { key: "note:plan", node: 2, offset: 5 },
    },
    prompt: { start: 1, end: 4 },
    focus: "list" as const,
  };
  expect(readPlace(JSON.parse(JSON.stringify(place)))).toEqual(place);
  expect(readPlace({ scrollY: 5, extra: true })).toEqual({
    selected: undefined,
    scrollY: 5,
  });
  for (const bad of [
    undefined,
    null,
    "place",
    { scrollY: Number.NaN },
    { scrollY: 0, selected: 1 },
    { scrollY: 0, text: { anchor: { key: "7" } } },
    { scrollY: 0, note: "note:plan" },
  ])
    expect(readPlace(bad)).toBeUndefined();
});

const C = "/closed";

test("showing a buffer puts the shown one on the back list", () => {
  let window: History = { address: "/", back: [], forward: [] };
  window = showBuffer(window, A);
  window = showBuffer(window, B);
  expect(window).toEqual({ address: B, back: ["/", A], forward: [] });
  expect(showBuffer(window, B)).toEqual(window);
  // A buffer of the back list moves to its end, so each shows once.
  expect(showBuffer(window, "/")).toEqual({
    address: "/",
    back: [A, B],
    forward: [],
  });
});

test("a window's history keeps each buffer's arguments, and holds each buffer once", () => {
  const D = "/?status=done";
  let window: History = { address: D, back: [], forward: [] };
  window = showBuffer(window, `${C}?search=x`);
  expect(window).toEqual({ address: `${C}?search=x`, back: [D], forward: [] });
  // The same buffer with other arguments takes them and keeps the history.
  window = showBuffer(window, `${C}?search=y`);
  expect(window).toEqual({ address: `${C}?search=y`, back: [D], forward: [] });
  window = showBuffer(window, A);
  expect(window).toEqual({
    address: A,
    back: [D, `${C}?search=y`],
    forward: [],
  });
  // previous-buffer and next-buffer bring the arguments back.
  window = previousBuffer(window);
  expect(window).toEqual({
    address: `${C}?search=y`,
    back: [D],
    forward: [A],
  });
  window = previousBuffer(window);
  expect(window).toEqual({
    address: D,
    back: [],
    forward: [`${C}?search=y`, A],
  });
  expect(nextBuffer(window)).toEqual({
    address: `${C}?search=y`,
    back: [D],
    forward: [A],
  });
  // A buffer that the back list holds with other arguments moves to its end.
  expect(
    showBuffer({ address: A, back: [`${C}?search=x`, "/"], forward: [] }, C),
  ).toEqual({ address: C, back: ["/", A], forward: [] });
  // A killed buffer goes with its arguments.
  expect(
    killBuffer([{ address: `${C}?search=x`, back: [D], forward: [] }], C),
  ).toEqual([{ address: D, back: [], forward: [] }]);
  expect(
    killBuffer([{ address: A, back: [`${C}?search=x`], forward: [D] }], C),
  ).toEqual([{ address: A, back: [], forward: [D] }]);
  expect(bufferOf("/?a=1#b")).toBe("/");
  expect(bufferOf(A)).toBe(A);
});

test("showing a buffer keeps the window's other fields", () => {
  const window: History & { id: string } = {
    id: "w1",
    address: "/",
    back: [],
    forward: [],
  };
  expect(showBuffer(window, A)).toEqual({
    id: "w1",
    address: A,
    back: ["/"],
    forward: [],
  });
});

test("previous-buffer and next-buffer step and stop at the ends", () => {
  const start: History = { address: B, back: ["/", A], forward: [] };
  expect(nextBuffer(start)).toBe(start);
  const once = previousBuffer(start);
  expect(once).toEqual({ address: A, back: ["/"], forward: [B] });
  const twice = previousBuffer(once);
  expect(twice).toEqual({ address: "/", back: [], forward: [A, B] });
  expect(previousBuffer(twice)).toBe(twice);
  expect(nextBuffer(twice)).toEqual(once);
  expect(nextBuffer(nextBuffer(twice))).toEqual(start);
  // A buffer shown after a step back empties the forward list.
  expect(showBuffer(once, C)).toEqual({
    address: C,
    back: ["/", A],
    forward: [],
  });
});

test("a killed buffer leaves the back and forward lists of every window", () => {
  const windows = [
    { id: "w1", address: B, back: ["/", A], forward: [C] },
    { id: "w2", address: "/", back: [], forward: [A] },
  ];
  expect(killBuffer(windows, A)).toEqual([
    { id: "w1", address: B, back: ["/"], forward: [C] },
    { id: "w2", address: "/", back: [], forward: [] },
  ]);
});

test("each window that shows a killed buffer shows its previous one", () => {
  const windows = [
    { id: "w1", address: B, back: ["/", A], forward: [C] },
    { id: "w2", address: B, back: [C], forward: [] },
    { id: "w3", address: A, back: [B], forward: [] },
  ];
  expect(killBuffer(windows, B)).toEqual([
    { id: "w1", address: A, back: ["/"], forward: [C] },
    { id: "w2", address: C, back: [], forward: [] },
    { id: "w3", address: A, back: [], forward: [] },
  ]);
});

test("a window without a previous buffer shows the overview", () => {
  const windows = [
    { id: "w1", address: A, back: [], forward: ["/", B] },
    { id: "w2", address: A, back: [], forward: [] },
  ];
  expect(killBuffer(windows, A)).toEqual([
    { id: "w1", address: "/", back: [], forward: [B] },
    { id: "w2", address: "/", back: [], forward: [] },
  ]);
  // The overview itself can go, and comes back.
  const overview = [{ id: "w1", address: "/", back: [], forward: [A] }];
  expect(killBuffer(overview, "/")).toEqual(overview);
  // A kill in one window, as of a buffer whose state each window keeps,
  // leaves the window's other fields.
  const remembering = {
    id: "w1",
    address: "/?show=done",
    back: [A],
    forward: [],
    memory: { "/closed": {} },
  };
  expect(killBuffer([remembering], "/")).toEqual([
    { ...remembering, address: A, back: [] },
  ]);
  // A window that shows the buffer with arguments shows `fallback`.
  expect(
    killBuffer(
      [{ id: "w1", address: `${A}#x`, back: [], forward: [] }],
      A,
      "/#w",
    ),
  ).toEqual([{ id: "w1", address: "/#w", back: [], forward: [] }]);
});

test("the buffer menu lists closed agents of the last 7 days", () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  expect(closedRecently(now - 7 * day, now)).toBe(true);
  expect(closedRecently(now - 7 * day - 1, now)).toBe(false);
  expect(closedRecently(now, now)).toBe(true);
});

test("the buffer menu lists buffers never shown in the overview's order", () => {
  expect(
    rankBuffers({
      recent: [],
      shown: new Set(),
      open: [A, B],
      closed: ["/closed/storm/new", "/closed/storm/old"],
    }),
  ).toEqual([
    "/",
    "/closed",
    "/stats",
    "/quota",
    "/routines",
    "/routines/timeline",
    "/search",
    "/notes",
    "/status",
    A,
    B,
    "/closed/storm/new",
    "/closed/storm/old",
  ]);
});

test("the buffer menu puts recent buffers first and shown ones last", () => {
  const sub = `${A}/subagents/s`;
  const gone = "/agents/storm/gone";
  expect(
    rankBuffers({
      // B is recent and shown; gone and its subagent closed, and an old
      // closed agent left the last 7 days.
      recent: [
        B,
        "/closed/storm/new",
        sub,
        `${gone}/subagents/t`,
        gone,
        "/",
        "/closed/storm/old",
        A,
      ],
      shown: new Set([A, B]),
      open: [A, B, "/agents/storm/c"],
      closed: ["/closed/storm/new"],
    }),
  ).toEqual([
    "/closed/storm/new",
    sub,
    "/",
    "/closed",
    "/stats",
    "/quota",
    "/routines",
    "/routines/timeline",
    "/search",
    "/notes",
    "/status",
    "/agents/storm/c",
    B,
    A,
  ]);
});

test("the buffer menu lists the routine editors that the recent order holds", () => {
  const edit = "/routines/storm/mail/edit";
  const ranked = rankBuffers({
    recent: [edit, "/routines/new", "/routines/storm/mail"],
    shown: new Set(),
    open: [],
    closed: [],
  });
  expect(ranked.slice(0, 3)).toEqual([edit, "/routines/new", "/"]);
  // The opened routine is no entry of the menu.
  expect(ranked).not.toContain("/routines/storm/mail");
});

describe("the buffers of the agents that closed", () => {
  const agent = (id: string, parent: string | null = null) =>
    ({ record: { id, runner: { parent } } }) as unknown as AgentView;
  const info = (status: TargetInfo["status"]) =>
    ({ id: "m", label: "storm", status }) as TargetInfo;
  const store = (status: TargetInfo["status"]) =>
    new Map([
      [
        "m",
        {
          info: info(status),
          agents: new Map([
            ["a", agent("a")],
            ["w", agent("w", "a")],
          ]),
        },
      ],
    ]);
  const state = (status: TargetInfo["status"], agents: AgentView[]) =>
    ({
      type: "state",
      state: {
        showSubAgents: true,
        targets: [{ ...info(status), agents }],
      },
    }) as unknown as Change;

  test("an online machine's removed agent closed", () => {
    const remove = { type: "agents", target: "m", upsert: [], remove: ["a"] };
    expect(closedBuffers(store("online"), true, remove as Change)).toEqual([
      "/agents/storm/a",
    ]);
    // The new state of an online machine lacks the agent.
    expect(closedBuffers(store("online"), true, state("online", []))).toEqual([
      "/agents/storm/a",
      "/agents/storm/w",
    ]);
  });

  test("a machine that is not online lists no agents yet, so none closed", () => {
    const remove = { type: "agents", target: "m", upsert: [], remove: ["a"] };
    expect(closedBuffers(store("connecting"), true, remove as Change)).toEqual(
      [],
    );
    // After a server restart, the first state of a machine that connects.
    for (const status of ["connecting", "offline"] as const)
      expect(closedBuffers(store("online"), true, state(status, []))).toEqual(
        [],
      );
  });

  test("a sub-agent that the store only hides did not close", () => {
    const remove = { type: "agents", target: "m", upsert: [], remove: ["w"] };
    expect(closedBuffers(store("online"), false, remove as Change)).toEqual([]);
  });
});

test("a buffer's address with its arguments comes from the first window whose lists hold it", () => {
  const own: History = { address: A, back: [`${C}?search=x`], forward: [] };
  const other: History = { address: "/?status=done", back: [], forward: [] };
  expect(addressIn([own, other], C)).toBe(`${C}?search=x`);
  expect(addressIn([own, other], "/")).toBe("/?status=done");
  expect(addressIn([own, other], B)).toBeUndefined();
});

test("replaceBuffer swaps a window's shown buffer in place and deduplicates history", () => {
  const win = {
    id: "w1",
    address: A,
    back: ["/", "/closed/storm/c1"],
    forward: [B, "/closed/storm/c1#x"],
    focus: "list" as const,
  };
  expect(replaceBuffer(win, "/closed/storm/c1")).toEqual({
    id: "w1",
    address: "/closed/storm/c1",
    back: ["/"],
    forward: [B],
    focus: "list",
  });
  expect(
    replaceBuffer(
      { id: "w2", address: A, back: ["/"], forward: [B] },
      "/closed/storm/c2",
    ),
  ).toEqual({
    id: "w2",
    address: "/closed/storm/c2",
    back: ["/"],
    forward: [B],
  });
});

describe("tabMarks", () => {
  const agent = (
    id: string,
    opts: {
      status?: "idle" | "working" | "blocked";
      unread?: boolean;
      silenced?: boolean;
      manualStatus?: "done" | "needs_you" | "in_progress" | null;
    } = {},
  ) =>
    ({
      record: {
        id,
        status: opts.status ?? "idle",
        unread: opts.unread ?? false,
      },
      silenced: opts.silenced ?? false,
      manualStatus: opts.manualStatus ?? null,
      summary: null,
    }) as unknown as AgentView;

  const targets = new Map([
    [
      "local",
      {
        info: { id: "local", label: "storm", status: "online" } as TargetInfo,
        agents: new Map([
          ["u", agent("u", { status: "idle", unread: true })],
          ["b", agent("b", { status: "blocked" })],
          ["s", agent("s", { status: "blocked", silenced: true })],
          ["m", agent("m", { status: "blocked", manualStatus: "done" })],
          ["i", agent("i", { status: "idle" })],
          ["w", agent("w", { status: "working" })],
        ]),
      },
    ],
  ]);

  /** The overview's list (main.ts, overviewRows), which these tests do not need. */
  const none = () => [];

  test("counts distinct unread, blocked, and working agents among the shown buffers", () => {
    expect(
      tabMarks(
        ["/closed", "/stats", "/quota", "/closed/storm/c1"],
        targets,
        none,
      ),
    ).toEqual({ unread: 0, blocked: 0, working: 0 });
    expect(
      tabMarks(
        ["/agents/storm/u", "/agents/storm/b", "/agents/storm/w"],
        targets,
        none,
      ),
    ).toEqual({ unread: 1, blocked: 1, working: 1 });
    // Two splits on the same agent, by label and ID, or with its subagent, count once.
    expect(
      tabMarks(
        [
          "/agents/storm/u",
          "/agents/local/u",
          "/agents/storm/u/subagents/sub1",
          "/agents/storm/b",
          "/agents/storm/b#block=1.0.a",
        ],
        targets,
        none,
      ),
    ).toEqual({ unread: 1, blocked: 1, working: 0 });
  });

  test("follows the overview's status rules: silenced and manual status override blocked", () => {
    expect(
      tabMarks(
        ["/agents/storm/s", "/agents/storm/m", "/agents/storm/i"],
        targets,
        none,
      ),
    ).toEqual({ unread: 0, blocked: 0, working: 0 });
    expect(
      tabMarks(["/agents/unknown/x", "/agents/storm/gone"], targets, none),
    ).toEqual({ unread: 0, blocked: 0, working: 0 });
  });

  test("an overview window adds the unread and blocked agents of its filtered list, not its working ones", () => {
    const local = targets.get("local");
    if (!local) throw new Error("no machine local");
    const listed = (address: string) =>
      address === "/?show=all"
        ? ["u", "b", "w"].flatMap((id) => {
            const agent = local.agents.get(id);
            return agent ? [{ target: local.info, agent }] : [];
          })
        : [];
    expect(tabMarks(["/?show=all"], targets, listed)).toEqual({
      unread: 1,
      blocked: 1,
      working: 0,
    });
    // An agent both listed and shown in a conversation window counts once,
    // and the window counts it as working.
    expect(
      tabMarks(
        ["/?show=all", "/agents/storm/u", "/agents/storm/w"],
        targets,
        listed,
      ),
    ).toEqual({ unread: 1, blocked: 1, working: 1 });
    // An overview whose filters list no agent marks nothing.
    expect(tabMarks(["/?show=done"], targets, listed)).toEqual({
      unread: 0,
      blocked: 0,
      working: 0,
    });
  });
});
