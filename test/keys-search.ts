// Keyboard check of the search page (/search) in headless Chrome. `just keys`
// runs it with the other key checks.
//
// The dashboard gets a stand-in for the search (searchSessions), so no check
// scans a transcript: it answers for two machines, the session's own
// ("local") and "away", which answers later, or times out when a check says
// so. Its sessions hold "TamperMonkey" in several cases, so the switches of
// case, word, and regex change what it finds. Two more hold "Pinecone": an
// agent's and its sub-agent's, which "Show sub-agents" hides, and only the
// sub-agent holds "Rhododendron". "Marigold" is in eight matches of one
// session, whose six newest are tool runs. "Quillwort" is in the real transcript of
// the fake agent "long-e", far above its bottom: in a reply, and deep in the
// output of a Bash call, which the session's config.yaml hides.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { blockPart } from "../src/page/agent-links.ts";
import type { Target } from "../src/server/machine.ts";
import type { SearchSessions } from "../src/server/search.ts";
import {
  buildSearchRegex,
  type SearchQuery,
  type SearchResultJson,
} from "../src/view/search.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  FITS,
  focused,
  js,
  keysOf,
  load,
  press,
  rootIn,
  selected,
  splitWindow,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys-search");
const CLAUDE_DIR = join(session.dir, "claude");
const longSession = crypto.randomUUID();
// The transcript files that the matches of found-a and of the local outside
// session name, and the log of the stand-in for config.yaml's file-opener.
const FOUND_A_FILE = join(session.dir, "found-a.jsonl");
const OUTSIDE_FILE = join(session.dir, "sess-1.jsonl");
const EDITED = join(session.dir, "edited");

setDefaultTimeout(CHECK_MS);

const AWAY: Target = {
  id: "away",
  label: "away",
  session: "none",
  ssh: ["false"],
};
const MINUTE = 60_000;

/** A session as the dashboard answers it, with the fields that the checks leave alone. */
function result(
  fields: Partial<SearchResultJson> &
    Pick<SearchResultJson, "key" | "machine" | "state" | "name" | "snippets">,
  ago: number,
): SearchResultJson {
  return {
    target: fields.machine,
    agentId: null,
    parentId: null,
    harness: "claude",
    model: null,
    workspace: null,
    cwd: "/tmp/search",
    configDir: null,
    work: null,
    switched: null,
    closedAt: null,
    modifiedAt: new Date(Date.now() - ago).toISOString(),
    address: null,
    amaLink: null,
    resumeCommand: null,
    matches: fields.snippets.length,
    ...fields,
  };
}

const at = (ago: number) => new Date(Date.now() - ago).toISOString();
const snippet = (
  kind: "prompt" | "reply" | "tool",
  text: string,
  base: string | null,
  block: string,
  tool?: string,
) => ({
  kind,
  time: at(5 * MINUTE),
  block,
  address: base && `/${base}#block=${block}`,
  amaLink: base && `ama:${base.split("/").slice(1).join(":")}#${block}`,
  text,
  ...(tool ? { tool } : {}),
});

/** Every session that the stand-in knows, by machine. */
const SESSIONS: Record<string, SearchResultJson[]> = {
  local: [
    result(
      {
        key: "local:found-a",
        machine: "local",
        state: "open",
        status: "working",
        agentId: "found-a",
        name: "found-a",
        model: "opus",
        workspace: "search",
        labels: ["ama", "userscripts"],
        aiLabels: ["userscripts"],
        work: "Ports the TamperMonkey script to the extension",
        address: "/agents/local/found-a",
        amaLink: "ama:local:found-a",
        file: FOUND_A_FILE,
        snippets: [
          {
            ...snippet(
              "prompt",
              "Port the TamperMonkey script into the extension's content script.",
              "agents/local/found-a",
              "100.0.abc",
            ),
            file: FOUND_A_FILE,
            line: 12,
          },
          {
            ...snippet(
              "tool",
              "rg -il tampermonkey ~/projects\nuserscripts/timeline.user.js",
              "agents/local/found-a",
              "200.1.abd",
              "Bash",
            ),
            file: FOUND_A_FILE,
            line: 40,
          },
        ],
      },
      2 * MINUTE,
    ),
    result(
      {
        key: "local:gone-b",
        machine: "local",
        state: "closed",
        agentId: "gone-b",
        name: "gone-b",
        labels: ["old"],
        closedAt: at(60 * MINUTE),
        address: "/closed/local/gone-b",
        amaLink: "ama:local:gone-b",
        snippets: [
          snippet(
            "reply",
            "The tampermonkey userscript loads at document-idle.",
            "closed/local/gone-b",
            "300.0.abe",
          ),
        ],
      },
      60 * MINUTE,
    ),
    result(
      {
        key: "local:outside:sess-1",
        machine: "local",
        state: "outside",
        harness: "codex",
        name: "Fix the tampermonkey loader",
        resumeCommand: "codex resume 0a8c41da",
        file: OUTSIDE_FILE,
        snippets: [
          {
            ...snippet("prompt", "Fix the tampermonkey loader", null, "1.0.x"),
            file: OUTSIDE_FILE,
            line: 3,
          },
        ],
      },
      180 * MINUTE,
    ),
    result(
      {
        key: "local:pine-d",
        machine: "local",
        state: "open",
        status: "in_progress",
        agentId: "pine-d",
        name: "pine-d",
        snippets: [snippet("prompt", "Plant the Pinecone", null, "4.0.p")],
      },
      400 * MINUTE,
    ),
    result(
      {
        key: "local:sub-c",
        machine: "local",
        state: "open",
        status: "unsummarized",
        agentId: "sub-c",
        parentId: "pine-d",
        name: "sub-c",
        snippets: [
          snippet("reply", "The Pinecone grew a Rhododendron", null, "5.0.q"),
        ],
      },
      500 * MINUTE,
    ),
    // Only a query that can match empty text finds it.
    result(
      {
        key: "local:outside:emoji",
        machine: "local",
        state: "outside",
        name: "😀 emoji",
        work: "😀😀",
        snippets: [snippet("prompt", "😀 smile 😀", null, "3.0.z")],
      },
      300 * MINUTE,
    ),
    // Newest first: tool runs bury a reply and a prompt.
    result(
      {
        key: "local:many-f",
        machine: "local",
        state: "open",
        status: "idle",
        agentId: "found-a",
        name: "many-f",
        address: "/agents/local/found-a",
        amaLink: "ama:local:found-a",
        snippets: [
          ...[0, 1, 2, 3, 4, 5].map((n) =>
            snippet(
              "tool",
              `echo Marigold ${n}`,
              "agents/local/found-a",
              `${10 + n}.0.t`,
              "Bash",
            ),
          ),
          snippet(
            "reply",
            "The Marigold blooms",
            "agents/local/found-a",
            "8.0.r",
          ),
          snippet(
            "prompt",
            "Plant a Marigold",
            "agents/local/found-a",
            "7.0.p",
          ),
        ],
      },
      800 * MINUTE,
    ),
  ],
  away: [
    result(
      {
        key: "away:outside:sess-2",
        machine: "away",
        state: "outside",
        name: "Tampermonkey on away",
        resumeCommand: "claude --resume 77",
        snippets: [
          snippet(
            "prompt",
            "Why does Tampermonkey skip this page?",
            null,
            "2.0.y",
          ),
        ],
      },
      10 * MINUTE,
    ),
  ],
};

/** The queries that the stand-in got, in order. */
const asked: SearchQuery[] = [];
/** How long "away" takes, and whether it times out. */
const away = { ms: 1500, timesOut: false };
/** How long "local" takes. */
const local = { ms: 0 };

/** The stand-in: each machine's sessions whose snippets match, with the snippets that match. */
const searchSessions: SearchSessions = async (query, _targets, signal) => {
  asked.push(query);
  const label = query.machine;
  if (label === "local" && local.ms)
    await new Promise((done) => setTimeout(done, local.ms));
  if (label === "away") {
    await new Promise((done) => {
      const timer = setTimeout(done, away.ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        done(undefined);
      });
    });
    if (away.timesOut)
      return {
        query,
        machines: [
          {
            id: "away",
            label,
            status: "timeout",
            count: 0,
            unchecked: 0,
            partial: true,
          },
        ],
        results: [],
      };
  }
  const regex = buildSearchRegex(query);
  const has = (text: string) => {
    if (!regex) return false;
    regex.lastIndex = 0;
    return regex.test(text);
  };
  const results = (SESSIONS[label] ?? [])
    .filter((r) => query.state === "all" || r.state === query.state)
    .map((r) => {
      const snippets = r.snippets.filter((s) => has(s.text));
      return { ...r, snippets, matches: snippets.length };
    })
    .filter((r) => r.snippets.length);
  return {
    query,
    machines: [
      {
        id: label,
        label,
        status: "ok",
        count: results.length,
        unchecked: label === "away" ? 3 : 0,
        partial: false,
      },
    ],
    results,
  };
};

/**
 * The Claude transcript of "long-e", and the block parts of its two lines
 * that hold "Quillwort", a reply after 12 turns and the result of a Bash
 * call after 5 more, with 30 turns below it, and of the call's line. Each
 * line has a time of its own.
 */
function longTranscript(): {
  jsonl: string;
  reply: string;
  call: string;
  tool: string;
} {
  let jsonl = "";
  let second = 0;
  /** Adds a line, and returns its block part. */
  const add = (record: object) => {
    const at = Buffer.byteLength(jsonl);
    const time = new Date(Date.UTC(2026, 11, 1, 9, 0, second++)).toISOString();
    jsonl += `${JSON.stringify({ timestamp: time, ...record })}\n`;
    return blockPart({ at, n: 0, time }) ?? "";
  };
  const say = (role: "user" | "assistant", text: string) =>
    add(
      role === "user"
        ? { type: "user", message: { role, content: text } }
        : {
            type: "assistant",
            message: {
              role,
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
            },
          },
    );
  const turns = (from: number, count: number) => {
    for (let i = from; i < from + count; i++) {
      say("user", `Question ${i}`);
      say("assistant", `Answer ${i}.\n\nIt takes a second paragraph.`);
    }
  };
  turns(0, 12);
  const reply = say(
    "assistant",
    "The first paragraph names no plant.\n\nThe second one: the Quillwort grows by the pond.",
  );
  turns(12, 5);
  const call = add({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "bash-q",
          name: "Bash",
          input: { command: "cat plants.log" },
        },
      ],
    },
  });
  const output = Array.from({ length: 80 }, (_, i) =>
    i === 60 ? "line 60: Quillwort spores counted" : `line ${i} of the log`,
  ).join("\n");
  const tool = add({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "bash-q", content: output },
      ],
    },
  });
  turns(17, 30);
  return { jsonl, reply, call, tool };
}
const LONG = longTranscript();

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

const lines = () => keysOf("#results .line");
const address = () => js<string>("location.pathname + location.search");
/** Waits until no machine searches, and the tally counts. */
const searched = () =>
  until(
    `!document.querySelector("#tally .spin") && /in \\d+ session/.test(document.getElementById("tally").textContent)`,
  );

beforeAll(async () => {
  await session.start();
  const workspace = await session.workspace("search", "search", "/tmp");
  await session.agent("found-a", workspace);
  await session.agent("long-e", workspace, {
    folder: "/tmp",
    continue: longSession,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${longSession}.jsonl`), LONG.jsonl);
  await Bun.write(FOUND_A_FILE, "{}\n");
  await Bun.write(OUTSIDE_FILE, "{}\n");
  // Tool calls hide, so a match in one shows them. The file-opener is a
  // stand-in that writes down its arguments, one per line.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `conversation:\n  show-tools: false\nfile-opener: ${JSON.stringify(`printf '%s\\n' >>${EDITED}`)}\n`,
  );
  SESSIONS.local?.push(
    result(
      {
        key: "local:long-e",
        machine: "local",
        state: "open",
        status: "idle",
        agentId: "long-e",
        name: "long-e",
        address: "/agents/local/long-e",
        amaLink: "ama:local:long-e",
        snippets: [
          snippet(
            "reply",
            "The second one: the Quillwort grows by the pond.",
            "agents/local/long-e",
            LONG.reply,
          ),
          snippet(
            "tool",
            "line 60: Quillwort spores counted",
            "agents/local/long-e",
            LONG.tool,
            "Bash",
          ),
        ],
      },
      700 * MINUTE,
    ),
  );
  dashboard = await startTestDashboard(session, 0, [AWAY], { searchSessions });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", dashboard?.url));
    const view = (await res.json()) as AgentsJson;
    return view.groups
      .flatMap((g) => g.agents)
      .some((a) => a.agentId === "long-e" && a.session?.agent === "claude");
  }, "long-e's conversation");
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

beforeEach(() => {
  asked.length = 0;
  away.ms = 1500;
  away.timesOut = false;
  local.ms = 0;
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("the overview's ama menu opens the search, which runs only on RET, on each machine, and shows each as it answers", async () => {
  await load(base);
  await until(`!!document.querySelector('[data-ctl="app"]')`);
  await js(`document.querySelector('[data-ctl="app"]').click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
  await js(
    `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.textContent.startsWith("Search all sessions")).click()`,
  );
  await until(`location.pathname === "/search"`);
  expect(await text("#results .empty")).toContain("Type a query and press RET");
  // The empty search waits for its text in the field.
  await until(`document.activeElement?.id === "q"`);
  await type("TamperMonkey");
  await Bun.sleep(400);
  expect(asked).toEqual([]);

  await press("RET");
  // Each machine gets its own request, side by side.
  await until(`document.querySelectorAll("#results .ses").length === 3`);
  expect(asked.map((q) => q.machine).sort()).toEqual(["away", "local"]);
  expect(await text("#tally")).toContain("so far");
  expect(await js<boolean>(`!!document.querySelector("#tally .spin")`)).toBe(
    true,
  );
  await searched();
  expect(await text("#tally b")).toBe("5 matches in 4 sessions");
  expect(await text("#tally")).toContain(
    "away: 3 older candidates not checked",
  );
  expect(await address()).toBe("/search?q=TamperMonkey");
  expect(await focused()).not.toBe("q");
  // Newest first, each with its state.
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#results .heading .state")].map((el) => el.textContent.trim())`,
    ),
  ).toEqual(["working", "outside", "closed", "outside"]);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#results .ses:first-child .match mark")].map((m) => m.textContent)`,
    ),
  ).toEqual(["TamperMonkey", "tampermonkey"]);
});

test("M-s r opens the search from any page, also from a prompt box, and on the search goes to the query", async () => {
  await load(base);
  await until(`!!document.querySelector('[data-ctl="app"]')`);
  // The ama menu names the key.
  await js(`document.querySelector('[data-ctl="app"]').click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
  expect(
    await js<string>(
      `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.textContent.startsWith("Search all sessions")).querySelector("kbd")?.textContent`,
    ),
  ).toBe("M-s r");
  await press("ESC");
  await until(`!document.querySelector(".menu")?.matches(":popover-open")`);

  await press("M-s r");
  await until(`location.pathname === "/search"`);
  await until(`document.activeElement?.id === "q"`);
  await type("TamperMonkey");
  await press("RET");
  await searched();
  expect(await focused()).not.toBe("q");

  // On the search, the key goes to the query and selects it.
  await press("M-s r");
  await until(`document.activeElement?.id === "q"`);
  expect(
    await js<boolean>(
      `document.activeElement.selectionStart === 0 && document.activeElement.selectionEnd === "TamperMonkey".length`,
    ),
  ).toBe(true);
  expect(await address()).toBe("/search?q=TamperMonkey");

  // From a conversation's prompt box, after the search above left its place
  // in the tab, a new search waits for its text in the field.
  await press("ESC");
  await press("n n");
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  await press("RET");
  await until(`location.pathname === "/agents/local/found-a"`);
  await until(`!!document.querySelector(".window.active #dock textarea")`);
  await js(`document.querySelector(".window.active #dock textarea").focus()`);
  await press("M-s r");
  await until(`location.pathname === "/search"`);
  await until(`document.activeElement?.id === "q"`);
  expect(await address()).toBe("/search");
  expect(await js<string>(`document.activeElement.value`)).toBe("");
});

test("n and p move over the lines, M-n and M-p over the sessions, and TAB folds one, S-TAB all", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  expect(await lines()).toEqual([
    "s:local:found-a",
    "m:local:found-a:0",
    "m:local:found-a:1",
    "s:away:outside:sess-2",
    "m:away:outside:sess-2:0",
    "c:away:outside:sess-2",
    "s:local:gone-b",
    "m:local:gone-b:0",
    "s:local:outside:sess-1",
    "m:local:outside:sess-1:0",
    "c:local:outside:sess-1",
  ]);
  await press("n");
  expect(await selected()).toEqual(["s:local:found-a"]);
  await press("n");
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  await press("M-n");
  expect(await selected()).toEqual(["s:away:outside:sess-2"]);
  await press("p");
  expect(await selected()).toEqual(["m:local:found-a:1"]);
  await press("M-p");
  expect(await selected()).toEqual(["s:local:found-a"]);
  await press("n TAB");
  // The fold takes the selection to its heading.
  expect(await selected()).toEqual(["s:local:found-a"]);
  expect(await lines()).not.toContain("m:local:found-a:0");
  expect(await text("#results .ses:first-child .fold")).toBe("▸");
  await press("TAB");
  expect(await lines()).toContain("m:local:found-a:0");
  await press("S-TAB");
  expect(
    await js<number>(
      `document.querySelectorAll("#results .match, #results .cmd").length`,
    ),
  ).toBe(0);
  await press("S-TAB");
  expect(
    await js<number>(`document.querySelectorAll("#results .match").length`),
  ).toBe(5);
});

test("S-TAB while the search runs folds the sessions that come later too, until S-TAB unfolds them all", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await until(
    `!!document.querySelector('#results [data-key="s:local:found-a"]')`,
  );
  expect(await js<boolean>(`!!document.querySelector("#tally .spin")`)).toBe(
    true,
  );
  await press("S-TAB");
  await searched();
  expect(await lines()).toContain("s:away:outside:sess-2");
  expect(
    await js<number>(
      `document.querySelectorAll("#results :is(.match, .cmd, .more)").length`,
    ),
  ).toBe(0);
  await press("S-TAB");
  expect(
    await js<number>(`document.querySelectorAll("#results .match").length`),
  ).toBe(5);
});

test("the lines have a cursor: C-n and C-f move it, C-s searches their text, and h , goes to a character", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  /** The cursor's line, the text after it in its text node, and the region. */
  const cursor = () =>
    js<{ line: string; after: string; region: string }>(`(() => {
      const s = getSelection();
      const line = s.focusNode?.parentElement?.closest("#results .line");
      return {
        line: line?.dataset.key ?? "",
        after: s.focusNode?.data?.slice(s.focusOffset) ?? "",
        region: s.toString(),
      };
    })()`);
  await press("M-< n");
  expect(await cursor()).toEqual({
    line: "m:local:found-a:0",
    after: "prompt",
    region: "",
  });
  expect(
    await js<boolean>(`document.querySelector(".search-page .point")?.hidden`),
  ).toBe(false);
  await press("C-f C-f");
  expect((await cursor()).after).toBe("ompt");
  // A move into another line selects it.
  await press("C-n");
  expect((await cursor()).line).toBe("m:local:found-a:1");
  expect(await selected()).toEqual(["m:local:found-a:1"]);
  // C-s searches the lines' text, and / still goes to the query.
  await press("C-s");
  await type("loads");
  expect(await cursor()).toMatchObject({
    line: "m:local:gone-b:0",
    region: "loads",
  });
  expect(await selected()).toEqual(["m:local:gone-b:0"]);
  await press("RET");
  expect(await cursor()).toEqual({
    line: "m:local:gone-b:0",
    after: " at document-idle.",
    region: "",
  });
  await press("h ,");
  await type("u");
  expect((await cursor()).after).toBe("ment-idle.");
  await press("C-g /");
  await until(`document.activeElement?.id === "q"`);
});

test("E exports the shown sessions as a grep buffer into $EDITOR", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  await press("E");
  await until(
    `document.getElementById("echo").textContent.startsWith("Opened ")`,
  );
  const file = (await text("#echo"))?.match(/^Opened (\S+) in/)?.[1] ?? "";
  const exported = (await Bun.file(file).text()).split("\n");
  expect(exported[0]).toBe("-*- mode: grep -*-");
  expect(exported[1]).toStartWith('ama search for "TamperMonkey" (literal');
  expect(exported).toContain(
    "found-a · local · claude opus · open · /tmp/search · 2 matches · ama:local:found-a",
  );
  const hit = exported.find((l) => l.startsWith(`${FOUND_A_FILE}:12:prompt `));
  expect(hit).toEndWith(
    "Port the TamperMonkey script into the extension's content script.",
  );
});

test("t c, t w, and t r change the query's switches in the address and search again", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  const pressed = (selector: string) =>
    js<string>(
      `document.querySelector(${JSON.stringify(selector)}).getAttribute("aria-pressed")`,
    );
  await press("t c");
  await until(`location.search === "?q=TamperMonkey&case=smart"`);
  await searched();
  expect(asked.length).toBe(4);
  // Smart case finds only the capitals of the query.
  expect(await text("#tally b")).toBe("1 match in 1 session");
  expect(await pressed('[data-case="smart"]')).toBe("true");
  await press("t c");
  await until(`location.search === "?q=TamperMonkey&case=sensitive"`);
  await press("t c");
  await until(`location.search === "?q=TamperMonkey"`);
  await searched();

  await press("t w");
  await until(`location.search === "?q=TamperMonkey&word=1"`);
  expect(await pressed('[data-act="word"]')).toBe("true");
  await press("t w");
  await until(`location.search === "?q=TamperMonkey"`);

  // A regex that does not compile sends no request.
  await press("/");
  await type("tamper[");
  await press("RET");
  await searched();
  expect(await text("#tally b")).toBe("0 matches in 0 sessions");
  await press("t r");
  await until(`location.search.includes("regex=1")`);
  const before = asked.length;
  expect(await text("#tally")).toContain("The query is no valid regex");
  expect(asked.length).toBe(before);
  expect(await pressed('[data-act="regex"]')).toBe("true");
  await press("/");
  await js(`document.getElementById("q").value = "tamper.onkey"`);
  await press("RET");
  await searched();
  expect(asked.at(-1)).toMatchObject({ q: "tamper.onkey", regex: true });
  expect(await text("#tally b")).toBe("5 matches in 4 sessions");
});

test("RET opens the match at its block, C-o in the other window, and w m copies its link", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  expect(
    await js<string>(
      `document.querySelector('[data-key="m:local:gone-b:0"]').getAttribute("href")`,
    ),
  ).toBe("/closed/local/gone-b#block=300.0.abe&q=TamperMonkey");
  await press("n n");
  await press("w m");
  await untilClipboard("ama:local:found-a#100.0.abc");
  expect(await text("#echo")).toBe("Copied ama:local:found-a#100.0.abc");
  await press("C-o");
  await until(
    `[...document.querySelectorAll(".windows > .window")].length === 2 && location.pathname === "/search"`,
  );
  await until(
    `[...document.querySelectorAll(".windows > .window > .buffer")].some((b) => !b.classList.contains("search-page"))`,
  );
  // The search keeps the keys and its selection.
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  await press("C-x 1");
  await press("RET");
  await until(`location.pathname === "/agents/local/found-a"`);
});

test("RET and w r on an outside session copy its resume command", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  await press("n M-n");
  expect(await selected()).toEqual(["s:away:outside:sess-2"]);
  await press("RET");
  await untilClipboard("claude --resume 77");
  expect(await text("#echo")).toBe("Copied resume command (run on away)");
  await js(`navigator.clipboard.writeText("")`);
  await press("n n");
  expect(await selected()).toEqual(["c:away:outside:sess-2"]);
  await press("w r");
  await untilClipboard("claude --resume 77");
  expect(await address()).toBe("/search?q=TamperMonkey");
});

test("w lists its copies, and copies the file, the file with the line, the match's and the agent's links, and the resume command", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  await press("n n n");
  expect(await selected()).toEqual(["m:local:found-a:1"]);
  await press("w");
  expect(
    (
      await js<string[]>(
        `[...document.querySelectorAll("#echo .prefix-help .key")].map((el) => el.textContent)`,
      )
    ).sort(),
  ).toEqual(["a", "f", "l", "m", "r"]);
  await press("C-g");
  for (const [keys, copied] of [
    ["w f", FOUND_A_FILE],
    ["w l", `${FOUND_A_FILE}:40`],
    ["w m", "ama:local:found-a#200.1.abd"],
    ["w a", "ama:local:found-a"],
  ] as const) {
    await press(keys);
    await untilClipboard(copied);
    expect(await text("#echo")).toBe(`Copied ${copied}`);
  }
  // An open agent has no resume command.
  await press("w r");
  await until(
    `document.getElementById("echo").textContent === "This session has no resume command"`,
  );
  // A closed agent has one, and an outside session no ama: link.
  await press("M-n M-n n");
  expect(await selected()).toEqual(["m:local:gone-b:0"]);
  await js(`navigator.clipboard.writeText("")`);
  await press("w f");
  await until(
    `document.getElementById("echo").textContent === "This session has no file path"`,
  );
  await press("M-n n");
  expect(await selected()).toEqual(["m:local:outside:sess-1:0"]);
  await press("w a");
  await until(
    `document.getElementById("echo").textContent === "This session has no ama: link"`,
  );
  await press("w l");
  await untilClipboard(`${OUTSIDE_FILE}:3`);
  await press("w r");
  await untilClipboard("codex resume 0a8c41da");
});

test("o offers the session file at the match's line and the match in the other window", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  await press("n n");
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((el) => el.textContent)`,
    );
  await press("o");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual([
    `Open the session file: ${FOUND_A_FILE}:12`,
    "Open the match in the other window: found-a",
  ]);
  // M-w copies the active entry's path with its line.
  await press("M-w");
  await untilClipboard(`${FOUND_A_FILE}:12`);
  // RET opens the file with file-opener at the line.
  await press("o");
  await until(`document.getElementById("palette").open`);
  await press("RET");
  await until(
    `document.getElementById("echo").textContent === "Opened ${FOUND_A_FILE}:12"`,
  );
  expect(await Bun.file(EDITED).text()).toBe(`+12\n${FOUND_A_FILE}\n`);
  // The second entry shows the match in the other window, and the search
  // keeps the keys and its selection.
  await press("o");
  await until(`document.getElementById("palette").open`);
  await press("C-n RET");
  await until(
    `[...document.querySelectorAll(".windows > .window")].length === 2 && location.pathname === "/search"`,
  );
  await until(
    `[...document.querySelectorAll(".windows > .window > .buffer")].some((b) => !b.classList.contains("search-page"))`,
  );
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  await press("C-x 1");
  // An outside session offers its file alone.
  await press("M-n M-n M-n n");
  expect(await selected()).toEqual(["m:local:outside:sess-1:0"]);
  await press("o");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual([`Open the session file: ${OUTSIDE_FILE}:3`]);
  await press("C-g");
  // And one without a file has nothing to open.
  await press("M-p M-p M-p n");
  expect(await selected()).toEqual(["m:away:outside:sess-2:0"]);
  await press("o");
  await until(
    `document.getElementById("echo").textContent === "Nothing to open"`,
  );
});

test("a machine that times out says so, and g searches again", async () => {
  away.ms = 100;
  away.timesOut = true;
  await load(new URL("search?q=TamperMonkey", base).href);
  await until(
    `document.getElementById("tally").textContent.includes("timed out")`,
  );
  expect(await text("#tally")).toContain("away: no answer in time");
  expect(await text('#tally [data-act="run"]')).toContain("Search again");
  expect(
    await js<number>(`document.querySelectorAll("#results .ses").length`),
  ).toBe(3);
  away.timesOut = false;
  await press("g");
  await searched();
  expect(await text("#tally b")).toBe("5 matches in 4 sessions");
});

test("the Recently closed page hands its search box's text to the search", async () => {
  await load(new URL("closed", base).href);
  await until(`!!document.getElementById("search-transcripts")`);
  expect(
    await js<boolean>(`document.getElementById("search-transcripts").hidden`),
  ).toBe(true);
  await press("/");
  await type("TamperMonkey");
  await until(`!document.getElementById("search-transcripts").hidden`);
  await js(`document.getElementById("search-transcripts").click()`);
  await until(`location.pathname === "/search"`);
  expect(await address()).toBe("/search?q=TamperMonkey");
  await searched();
  expect(await js<string>(`document.getElementById("q").value`)).toBe(
    "TamperMonkey",
  );
});

test("the page fits a narrow split and a wide window", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  try {
    for (const width of [600, 1280, 400]) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await until(`innerWidth === ${width}`);
      expect(await js<boolean>(FITS)).toBe(true);
    }
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("a regex that matches empty text renders next to an emoji", async () => {
  await load(
    new URL(`search?${new URLSearchParams({ q: "x?", regex: "1" })}`, base)
      .href,
  );
  await searched();
  expect(await lines()).toContain("m:local:outside:emoji:0");
  expect(await text('[data-key="m:local:outside:emoji:0"] .text')).toBe(
    "😀 smile 😀",
  );
});

test("a new search drops the late answer of the one before", async () => {
  away.ms = 2500;
  await load(new URL("search?q=TamperMonkey", base).href);
  await until(`document.querySelectorAll("#results .ses").length === 3`);
  away.ms = 100;
  await press("/");
  await type("loader");
  await press("RET");
  await searched();
  expect(await text("#tally b")).toBe("1 match in 1 session");
  // The first search's answer of "away" comes after the second's.
  await Bun.sleep(2600);
  expect(await lines()).toEqual([
    "s:local:outside:sess-1",
    "m:local:outside:sess-1:0",
    "c:local:outside:sess-1",
  ]);
  expect(await text("#tally b")).toBe("1 match in 1 session");
});

test("two windows show one search, each with its own selection", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  await press("n");
  const two = await splitWindow();
  const one = await js<string>(
    `document.querySelector(".window.active").dataset.window`,
  );
  const selectedIn = (id: string) =>
    js<string[]>(
      `[...${rootIn(id)}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
    );
  // The new window shows the answers without a search of its own.
  expect(
    await js<number>(`${rootIn(two)}.querySelectorAll("#results .ses").length`),
  ).toBe(4);
  const before = asked.length;
  await press("C-x o");
  await press("M-< n n");
  expect(await selectedIn(two)).toEqual(["m:local:found-a:1"]);
  expect(await selectedIn(one)).toEqual(["s:local:found-a"]);
  await press("t c");
  await until(
    `[...document.querySelectorAll("#tally b")].map((b) => b.textContent).join() === "1 match in 1 session,1 match in 1 session"`,
  );
  expect(asked.length).toBe(before + 2);
  expect(
    await js<string>(
      `${rootIn(one)}.querySelector('[data-case="smart"]').getAttribute("aria-pressed")`,
    ),
  ).toBe("true");
  expect(await selectedIn(one)).toEqual(["s:local:found-a"]);
});

test("ESC and C-g in the field put the query back, and a switch takes the typed text", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  const value = () => js<string>(`document.getElementById("q").value`);
  const before = asked.length;
  for (const cancel of ["ESC", "C-g"]) {
    await press("/");
    await type("zzz");
    await press(cancel);
    expect(await value()).toBe("TamperMonkey");
    expect(await focused()).not.toBe("q");
    expect(
      await js<number>(`document.querySelectorAll("#results .ses").length`),
    ).toBe(4);
  }
  // g runs the query that the field shows again.
  await press("g");
  await searched();
  expect(asked.length).toBe(before + 2);
  expect(asked.at(-1)?.q).toBe("TamperMonkey");

  // A menu's pick takes the draft in the field.
  await press("/");
  await type("loader");
  await js(`document.getElementById("state").click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
  await js(
    `[...document.querySelectorAll(".menu .menu-item")].find((b) => b.textContent.includes("outside")).click()`,
  );
  await until(`location.search === "?q=loader&state=outside"`);
  await searched();
  expect(await lines()).toEqual([
    "s:local:outside:sess-1",
    "m:local:outside:sess-1:0",
    "c:local:outside:sess-1",
  ]);
  expect(await value()).toBe("loader");
});

/** Turns the server's "Show sub-agents" on or off with t a, and waits until the page follows. */
async function showSubAgents(on: boolean): Promise<void> {
  const shown = () =>
    js<boolean>(`!!document.querySelector('[data-key="s:local:sub-c"]')`);
  if ((await shown()) === on) return;
  await press("t a");
  await until(
    `!!document.querySelector('[data-key="s:local:sub-c"]') === ${on}`,
  );
}

test("t a shows and hides the sub-agents' sessions, and the tally counts the hidden ones", async () => {
  await load(new URL("search?q=Pinecone", base).href);
  await searched();
  try {
    expect(await lines()).toEqual(["s:local:pine-d", "m:local:pine-d:0"]);
    expect(await text("#tally b")).toBe("1 match in 1 session");
    expect(await text("#tally .hidden-subs")).toBe("1 sub-agent hidden t a");
    expect(await text("#tally .m")).toContain("local 1");
    await showSubAgents(true);
    expect(await lines()).toEqual([
      "s:local:pine-d",
      "m:local:pine-d:0",
      "s:local:sub-c",
      "m:local:sub-c:0",
    ]);
    expect(await text("#tally b")).toBe("2 matches in 2 sessions");
    expect(
      await js<boolean>(`!!document.querySelector("#tally .hidden-subs")`),
    ).toBe(false);
    await showSubAgents(false);
    expect(await text("#tally b")).toBe("1 match in 1 session");

    // A search whose only match is a hidden sub-agent's says how to show it.
    await press("/");
    await type("Rhododendron");
    await press("RET");
    await searched();
    expect(await lines()).toEqual([]);
    expect(await text("#results .empty")).toBe(
      "1 matching sub-agent hidden. Press t a to show them.",
    );
  } finally {
    await showSubAgents(false);
  }
});

test("t s takes the state through all, open, closed, and outside, and searches again", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  expect(await text(".rg-head kbd[data-key='cycle-state']")).toBe("t s");
  const state = () => text("#state .value");
  for (const next of ["open", "closed", "outside"] as const) {
    await press("t s");
    await until(`location.search === "?q=TamperMonkey&state=${next}"`);
    await searched();
    expect(asked.at(-1)?.state).toBe(next);
    expect(await state()).toBe(next);
    expect(await text("#echo")).toBe(`State: ${next}`);
  }
  expect(await lines()).toEqual([
    "s:away:outside:sess-2",
    "m:away:outside:sess-2:0",
    "c:away:outside:sess-2",
    "s:local:outside:sess-1",
    "m:local:outside:sess-1:0",
    "c:local:outside:sess-1",
  ]);
  await press("t s");
  await until(`location.search === "?q=TamperMonkey"`);
  await searched();
  expect(await state()).toBe("all");
  expect(await text("#tally b")).toBe("5 matches in 4 sessions");
});

test("s-k starts the search over, also from the query's field, and drops a late answer", async () => {
  away.ms = 2500;
  await load(new URL("search?q=TamperMonkey&case=smart&state=open", base).href);
  await until(`!!document.querySelector("#results .line")`);
  const value = () => js<string>(`document.getElementById("q").value`);
  const fresh = async () => {
    await until(`location.search === ""`);
    expect(await lines()).toEqual([]);
    expect(await text("#tally")).toBe("");
    expect(await value()).toBe("");
    expect(await focused()).toBe("q");
    expect(await js<string>("document.title")).not.toContain("TamperMonkey");
    expect(await text("#state .value")).toBe("all");
    expect(
      await js<string>(
        `document.querySelector('[data-case="ignore"]').getAttribute("aria-pressed")`,
      ),
    ).toBe("true");
  };
  // From the lines, while "away" still searches: its answer shows nothing.
  await press("s-k");
  await fresh();
  const before = asked.length;
  await Bun.sleep(2600);
  expect(await lines()).toEqual([]);
  expect(asked.length).toBe(before);

  // In the field, with a draft after a search: the draft goes too.
  away.ms = 100;
  await type("TamperMonkey");
  await press("RET");
  await searched();
  await press("/");
  await type("zzz");
  await press("s-k");
  await fresh();
});

test("PgDn and PgUp, C-v and M-v, scroll the page and leave the selection", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  const scrollTop = () =>
    js<number>(`document.querySelector(".window.active > .buffer").scrollTop`);
  try {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 1000,
      height: 320,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await until(`innerHeight === 320`);
    await press("M-< n");
    expect(await selected()).toEqual(["m:local:found-a:0"]);
    const top = await scrollTop();
    for (const [down, up] of [
      ["PgDn", "PgUp"],
      ["C-v", "M-v"],
    ] as const) {
      await press(down);
      expect(await scrollTop()).toBeGreaterThan(top + 100);
      expect(await selected()).toEqual(["m:local:found-a:0"]);
      await press(up);
      expect(await scrollTop()).toBe(top);
      expect(await selected()).toEqual(["m:local:found-a:0"]);
    }
    // M-< takes the first line and the page's top, with the query and the tally.
    await press("M-> PgDn");
    expect(await scrollTop()).toBeGreaterThan(100);
    await press("M-<");
    expect(await selected()).toEqual(["s:local:found-a"]);
    expect(await scrollTop()).toBe(0);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("a session's heading shows its labels as tags, the AI's alone marked", async () => {
  await load(new URL("search?q=TamperMonkey", base).href);
  await searched();
  const labels = await js<[string, string, string[]][]>(
    `[...document.querySelectorAll("#results .heading")].map((head) => [
      head.querySelector(".name").firstChild.textContent,
      head.querySelector(".labels")?.textContent ?? "",
      [...head.querySelectorAll(".labels .label-chip.ai")].map((chip) => chip.textContent),
    ])`,
  );
  expect(labels).toEqual([
    ["found-a", ":ama:userscripts:", ["userscripts"]],
    ["Tampermonkey on away", "", []],
    ["gone-b", ":old:", []],
    ["Fix the tampermonkey loader", "", []],
  ]);
  // The tags stand apart from the name, in the plain weight.
  const [gap, weight] = await js<[number, string]>(
    `(() => {
      const tags = document.querySelector("#results .heading .labels");
      const name = tags.parentElement.firstChild;
      const range = document.createRange();
      range.selectNodeContents(name);
      return [tags.getBoundingClientRect().left - range.getBoundingClientRect().right, getComputedStyle(tags).fontWeight];
    })()`,
  );
  expect(gap).toBeGreaterThan(5);
  expect(weight).toBe("400");
});

test("the longest states, in progress and not summarized, end before the session's name", async () => {
  await load(new URL("search?q=Pinecone", base).href);
  await searched();
  try {
    await showSubAgents(true);
    for (const width of [1280, 600]) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await until(`innerWidth === ${width}`);
      const gaps = await js<[string, number, number][]>(
        `[...document.querySelectorAll("#results .heading")].map((head) => {
          const badge = head.querySelector(".state .badge").getBoundingClientRect();
          const state = head.querySelector(".state").getBoundingClientRect();
          const name = head.querySelector(".name").getBoundingClientRect();
          return [head.querySelector(".state").textContent.trim(), name.left - badge.right, state.right - badge.right];
        })`,
      );
      expect(gaps.map(([label]) => label)).toEqual([
        "in progress",
        "not summarized",
      ]);
      for (const [, beforeName, inside] of gaps) {
        // A clear gap before the name, and no part of the badge cut off.
        expect(beforeName).toBeGreaterThan(5);
        expect(inside).toBeGreaterThanOrEqual(0);
      }
    }
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
    await showSubAgents(false);
  }
});

/**
 * Where the point is on the conversation page of the active window: whether
 * the block `key` is selected and holds it, the 9 characters from it, and
 * whether it shows between the mode line and the prompt box, which does not
 * have the keys.
 */
const point = (key: string) =>
  js<{
    selected: boolean;
    inBlock: boolean;
    collapsed: boolean;
    word: string;
    inView: boolean;
    cursor: boolean;
    prompt: boolean;
    output: boolean;
  }>(`(() => {
    const root = document.querySelector(".window.active > .buffer");
    const block = root.querySelector('#entries > [data-key=${JSON.stringify(key)}]');
    const s = getSelection();
    const node = s.focusNode;
    const text = node?.nodeType === Node.TEXT_NODE ? node.data : "";
    const range = document.createRange();
    if (node) {
      range.setStart(node, s.focusOffset);
      range.setEnd(node, Math.min(s.focusOffset + 1, text.length));
    }
    const box = range.getBoundingClientRect();
    const top = root.querySelector("header").getBoundingClientRect().bottom;
    const bottom = root.querySelector("#dock").getBoundingClientRect().top;
    return {
      selected: !!block?.classList.contains("selected"),
      inBlock: !!block?.contains(node),
      collapsed: s.isCollapsed,
      word: text.slice(s.focusOffset, s.focusOffset + 9),
      inView: box.height > 0 && box.top >= top && box.bottom <= bottom,
      cursor: !root.querySelector(".point")?.hidden,
      prompt: root.querySelector("#dock").contains(document.activeElement),
      output: !!node?.parentElement?.closest("pre.output"),
    };
  })()`);

/** The selected line of the search page in the active window, and whether it shows below the mode line. */
const searchLine = () =>
  js<{ key: string; inView: boolean }>(`(() => {
    const root = document.querySelector(".window.active > .buffer");
    const line = root.querySelector("#results .selected");
    const box = line.getBoundingClientRect();
    const top = root.querySelector("header").getBoundingClientRect().bottom;
    return {
      key: line.dataset.key,
      inView: box.top >= top && box.bottom <= root.getBoundingClientRect().bottom,
    };
  })()`);

test("RET on a match puts the point on it in view, and the way back selects the match again without a search", async () => {
  await load(new URL("search?q=Quillwort", base).href);
  await searched();
  expect(await lines()).toEqual([
    "s:local:long-e",
    "m:local:long-e:0",
    "m:local:long-e:1",
  ]);
  const replyKey = `${LONG.reply.split(".")[0]} 0`;
  // The call's block shows its result, under the call's key.
  const callKey = `${LONG.call.split(".")[0]} 0`;

  // A reply's match, in its second paragraph, far above the bottom.
  await press("n n");
  expect(await selected()).toEqual(["m:local:long-e:0"]);
  const searches = asked.length;
  await press("RET");
  await until(`location.pathname === "/agents/local/long-e"`);
  await waitFor(async () => {
    const at = await point(replyKey);
    return at.selected && at.inBlock && at.word === "Quillwort" && at.inView;
  }, "the point on the reply's match");
  // Two frames later, after the blocks around it laid out, and after the
  // agent's status came: still there, and the prompt box took no keys.
  await Bun.sleep(300);
  expect(await point(replyKey)).toMatchObject({
    selected: true,
    inBlock: true,
    collapsed: true,
    word: "Quillwort",
    inView: true,
    cursor: true,
    prompt: false,
  });
  expect(await js<string>("location.hash")).toBe("");

  // C-x ← goes back to the search, at the match, without a search.
  await press("C-x <left>");
  await until(`location.pathname === "/search"`);
  await until(`!!document.querySelector("#results .selected")`);
  expect(await searchLine()).toEqual({ key: "m:local:long-e:0", inView: true });
  expect(await address()).toBe("/search?q=Quillwort");
  expect(await text("#tally b")).toBe("2 matches in 1 session");

  // A match deep in the output of a hidden tool call.
  await press("n");
  expect(await selected()).toEqual(["m:local:long-e:1"]);
  await press("RET");
  await until(`location.pathname === "/agents/local/long-e"`);
  await waitFor(async () => {
    const at = await point(callKey);
    return at.selected && at.inBlock && at.word === "Quillwort" && at.inView;
  }, "the point on the output's match");
  await Bun.sleep(300);
  expect(await point(callKey)).toMatchObject({
    word: "Quillwort",
    collapsed: true,
    inView: true,
    cursor: true,
    prompt: false,
    output: true,
  });
  expect(
    await js<boolean>(
      `document.querySelector('.window.active #entries > [data-key="${callKey}"]').open`,
    ),
  ).toBe(true);

  // Back goes back to the search, at that match.
  await js("history.back()");
  await until(`location.pathname === "/search"`);
  await until(`!!document.querySelector("#results .selected")`);
  expect(await searchLine()).toEqual({ key: "m:local:long-e:1", inView: true });
  expect(asked.length).toBe(searches);
});

test("a search that still runs on the way back selects the match again once its machine answers", async () => {
  away.ms = 3000;
  await load(new URL("search?q=TamperMonkey", base).href);
  await until(`document.querySelectorAll("#results .ses").length === 3`);
  await press("n n");
  expect(await selected()).toEqual(["m:local:found-a:0"]);
  // Away still searches when the window leaves.
  await press("RET");
  await until(`location.pathname === "/agents/local/found-a"`);
  // On the way back, the search runs again, and away answers first.
  away.ms = 100;
  local.ms = 1500;
  await press("C-x <left>");
  await until(`location.pathname === "/search"`);
  await until(`document.querySelectorAll("#results .ses").length === 1`);
  await searched();
  expect(await selected()).toEqual(["m:local:found-a:0"]);
});

test("a session shows five matches, its prompts and replies kept, and RET on its last line shows all or fewer", async () => {
  await load(new URL("search?q=Marigold", base).href);
  await searched();
  const preview = [
    "s:local:many-f",
    "m:local:many-f:0",
    "m:local:many-f:1",
    "m:local:many-f:2",
    "m:local:many-f:6",
    "m:local:many-f:7",
    "e:local:many-f",
  ];
  const all = [
    "s:local:many-f",
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((n) => `m:local:many-f:${n}`),
    "e:local:many-f",
  ];
  const kinds = () =>
    js<string[]>(
      `[...document.querySelectorAll("#results .match .kind")].map((el) => el.textContent)`,
    );
  const more = () => text('[data-key="e:local:many-f"]');
  expect(await lines()).toEqual(preview);
  expect(await kinds()).toEqual(["tool", "tool", "tool", "reply", "prompt"]);
  expect(await more()).toBe("▸ 3 more matches");

  // w a on the last line copies the agent's link, as on its heading.
  await press("M-< M->");
  expect(await selected()).toEqual(["e:local:many-f"]);
  await press("w a");
  await untilClipboard("ama:local:found-a");

  // RET on it shows all, newest first, at the first new one.
  await press("RET");
  expect(await lines()).toEqual(all);
  expect(await selected()).toEqual(["m:local:many-f:3"]);
  expect(await more()).toBe("▾ Show fewer matches");

  // The way back from a match that only the expanded session shows.
  await press("n");
  expect(await selected()).toEqual(["m:local:many-f:4"]);
  await press("RET");
  await until(`location.pathname === "/agents/local/found-a"`);
  await press("C-x <left>");
  await until(`location.pathname === "/search"`);
  await until(`!!document.querySelector("#results .selected")`);
  expect(await lines()).toEqual(all);
  expect(await selected()).toEqual(["m:local:many-f:4"]);

  // RET on "Show fewer" shows the preview again, and stays on its line.
  await press("M->");
  await press("RET");
  expect(await lines()).toEqual(preview);
  expect(await selected()).toEqual(["e:local:many-f"]);
  expect(await more()).toBe("▸ 3 more matches");

  // A click does the same.
  await js(`document.querySelector('[data-key="e:local:many-f"]').click()`);
  expect(await lines()).toEqual(all);
  await js(`document.querySelector('[data-key="e:local:many-f"]').click()`);
  expect(await lines()).toEqual(preview);
});
