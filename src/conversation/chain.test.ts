import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetTraffic, trafficCounts } from "../shared/traffic.ts";
import {
  activeEntries,
  chainFollow,
  chainLine,
  chainPage,
  machineFollow,
  newestOffset,
  type OwnPart,
  readChain,
  toPage,
  toStint,
} from "./chain.ts";
import { type Entry, rewindRanges, viewPrefix } from "./entries.ts";
import { branchStartPrefix, branchStartText, markerText } from "./marker.ts";
import {
  type Agent,
  type ConversationRef,
  LINE_BYTES,
  newestPage,
  type Page,
  type Ssh,
  shellQuote,
} from "./read.ts";

// The fixtures in fixtures/chain are one conversation of three stints: it
// began in Claude Code, switched to Codex, and then to Pi. Each later
// transcript starts with an imported part that ends at its marker.
const M2 = "hs-2a2a2a2a-0000-4000-8000-000000000002";
const M3 = "hs-3b3b3b3b-0000-4000-8000-000000000003";

let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "ama-chain-test-"));
});
afterAll(() => rm(home, { recursive: true }));

/** Copies the fixtures into a folder of the test's own, and names the chain there. */
async function chainFixture(folder: string) {
  const dir = join(home, folder);
  await cp(join(import.meta.dir, "fixtures", "chain"), dir, {
    recursive: true,
  });
  const path = (name: string) => join(dir, name);
  const conversation = (agent: string) => ({
    agent,
    kind: "path",
    value: path(`${agent}.jsonl`),
  });
  const size = async (name: string) => (await stat(path(name))).size;
  const stint = { profile: "p", model: null, switchedAt: 0 };
  const ref: ConversationRef = {
    ...conversation("pi"),
    marker: M3,
    earlier: [
      {
        ...stint,
        conversation: conversation("claude"),
        marker: null,
        start: 0,
        end: await size("claude.jsonl"),
      },
      {
        ...stint,
        conversation: conversation("codex"),
        marker: M2,
        start: offsetOf("codex.jsonl", M2),
        // Without the line that a resume appended after the switch.
        end: (await size("codex.jsonl")) - lastLine("codex.jsonl"),
      },
    ],
  };
  return { ref, path };
}

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", "chain", name));

/** The size of the fixture's last line, with its newline. */
function lastLine(name: string): number {
  const bytes = fixture(name);
  return bytes.length - bytes.lastIndexOf(10, bytes.length - 2) - 1;
}

/** The byte offset of the fixture's first line that holds `text`. */
function offsetOf(name: string, text: string): number {
  const bytes = fixture(name);
  return bytes.lastIndexOf(10, bytes.indexOf(text)) + 1;
}

const part = (start: number, end: number, at: number) =>
  ({
    conversation: { agent: "x", kind: "id", value: "v" },
    start,
    end,
    at,
  }) satisfies OwnPart;

test("the page's offsets map to a stint's and back, over own parts of fixed sizes", () => {
  const parts = [part(0, 100, 0), part(40, 90, 100), part(10, 30, 150)];
  expect(toStint(parts, 0)).toEqual({ stint: 0, at: 0 });
  expect(toStint(parts, 99)).toEqual({ stint: 0, at: 99 });
  expect(toStint(parts, 100)).toEqual({ stint: 1, at: 40 });
  expect(toStint(parts, 149)).toEqual({ stint: 1, at: 89 });
  expect(toStint(parts, 150)).toEqual({ stint: 2, at: 10 });
  // The newest stint's end, where following starts.
  expect(toStint(parts, 170)).toEqual({ stint: 2, at: 30 });
  expect(toStint(parts, 171)).toBeNull();
  for (let at = 0; at <= 170; at++) {
    const found = toStint(parts, at);
    expect(found && toPage(parts, found.stint, found.at)).toBe(at);
  }
  // Before a marker, in the imported part, is no part of the page.
  expect(toPage(parts, 1, 39)).toBeNull();
  expect(toPage(parts, 1, 91)).toBeNull();
  expect(toPage(parts, 3, 0)).toBeNull();
  // An empty stint holds no offset.
  const empty = [part(0, 100, 0), part(0, 0, 100), part(10, 30, 100)];
  expect(toStint(empty, 100)).toEqual({ stint: 2, at: 10 });
});

test("a chain of three stints in mixed formats, here and over SSH", async () => {
  const { ref } = await chainFixture("three");
  const claudeEnd = (await stat(ref.earlier?.[0]?.conversation.value ?? ""))
    .size;
  const codexStart = offsetOf("codex.jsonl", M2);
  const codexEnd = ref.earlier?.[1]?.end ?? 0;
  const piStart = offsetOf("pi.jsonl", M3);
  const piEnd = (await stat(ref.value)).size;
  const expected = [
    { start: 0, end: claudeEnd, at: 0 },
    { start: codexStart, end: codexEnd, at: claudeEnd },
    { start: piStart, end: piEnd, at: claudeEnd + codexEnd - codexStart },
  ];
  for (const ssh of [null, ["env", `HOME=${home}`]]) {
    expect(await readChain(ref, ssh)).toMatchObject(expected);
  }
  // A marker's line starts the stint's own part.
  const parts = await readChain(ref, null);
  expect(toStint(parts, claudeEnd)).toEqual({ stint: 1, at: codexStart });
  expect(parts[2]?.conversation).toEqual({
    agent: "pi",
    kind: "path",
    value: ref.value,
  });
});

test("the newest stint grows, and the offsets before it stay", async () => {
  const { ref } = await chainFixture("growing");
  const before = await readChain(ref, null);
  await appendFile(ref.value, '{"type":"label","id":"p8","parentId":"p7"}\n');
  const after = await readChain(ref, null);
  expect(after.map((p) => p.at)).toEqual(before.map((p) => p.at));
  expect((after[2]?.end ?? 0) - (before[2]?.end ?? 0)).toBe(43);
  expect(toStint(after, before[1]?.at ?? -1)).toEqual(
    toStint(before, before[1]?.at ?? -1),
  );
});

test("an earlier stint whose transcript is gone keeps its recorded range, and the offsets after it hold", async () => {
  const { ref, path } = await chainFixture("gone");
  const before = await readChain(ref, null);
  await rm(path("codex.jsonl"));
  const parts = await readChain(ref, null);
  expect(parts).toEqual(before);
  expect(parts[1]).toMatchObject({
    start: ref.earlier?.[1]?.start,
    end: ref.earlier?.[1]?.end,
  });
  expect(toStint(parts, parts[1]?.at ?? -1)?.stint).toBe(1);
  // The newest stint's own part is empty without its transcript.
  await rm(ref.value);
  expect((await readChain(ref, null))[2]).toMatchObject({ start: 0, end: 0 });
});

/** The active entries' kinds and texts, per stint, to compare at a glance. */
const outline = (stints: Awaited<ReturnType<typeof activeEntries>>) =>
  stints.map(({ harness, model, entries }) => ({
    harness,
    model,
    entries: entries.map((e) =>
      e.kind === "prompt" || e.kind === "reply" || e.kind === "thinking"
        ? `${e.kind}: ${e.text}`
        : e.kind === "divider"
          ? `divider: ${e.label}`
          : e.kind === "call"
            ? `call: ${e.tool} ${JSON.stringify(e.arguments)}`
            : e.kind === "result"
              ? `result: ${e.output}`
              : e.kind,
    ),
  }));

test("the active entries of a chain start at its newest compaction", async () => {
  const { ref } = await chainFixture("active");
  const earlier = (ref.earlier ?? []).map((s, i) => ({
    ...s,
    model: ["claude-opus-5-5", "gpt-6.2-sol"][i] ?? null,
  }));
  const chain = { ...ref, earlier };
  for (const ssh of [null, ["env", `HOME=${home}`]]) {
    expect(outline(await activeEntries(chain, "xiaomi/mimo", ssh))).toEqual([
      {
        harness: "codex",
        model: "gpt-6.2-sol",
        entries: [
          "divider: Compacted",
          // The prompt that Codex's replacement history kept.
          "prompt: Now fix it.",
          "prompt: Add a changelog line.",
          "reply: Added.",
          "divider: Interrupted",
        ],
      },
      {
        harness: "pi",
        model: "xiaomi/mimo",
        entries: [
          "divider: Switched from Codex · gpt-6.2-sol to Pi · openrouter/xiaomi/mimo",
          "prompt: Is the changelog right?",
          'call: read {"path":"CHANGELOG.md"}',
          "result: ## 4.12.4\n- Fix the retry delay.",
          "reply: Yes, it names the fix.",
        ],
      },
    ]);
  }
  const [compacted] = await activeEntries(chain, null, null);
  expect(compacted?.entries[0]).toMatchObject({
    text: "Summary: the retry test was flaky, and its delay is fixed.",
  });
});

test("without a compaction, every stint hands its own part, without what a rewind dropped", async () => {
  const { ref, path } = await chainFixture("rewound");
  const claude = { ...(ref.earlier?.[0]?.conversation ?? ref) };
  const [own] = await activeEntries(claude, "claude-opus-5-5", null);
  expect(outline(own ? [own] : [])).toEqual([
    {
      harness: "claude",
      model: "claude-opus-5-5",
      entries: [
        "prompt: Find the flaky test.",
        "reply: I will run the tests.",
        'call: Bash {"command":"bun test","description":"Run the tests"}',
        "result: 3 pass\n1 fail: retry.test.ts",
        "thinking: The retry test is the flaky one.",
        "reply: The retry test fails.",
        "prompt: Keep the test. Here is the screenshot.",
        "reply: Got the screenshot.",
      ],
    },
  ]);
  // A stint whose transcript is gone hands nothing.
  await rm(path("claude.jsonl"));
  const stints = await activeEntries(
    { ...ref, earlier: ref.earlier?.slice(0, 1) },
    null,
    null,
  );
  expect(stints.map((s) => s.entries.length)).toEqual([0, 5]);
});

test("a line above 1 MB comes whole, with its image", async () => {
  const path = join(home, "large.jsonl");
  const data = "A".repeat(1_500_000);
  await writeFile(
    path,
    `${JSON.stringify({
      type: "user",
      uuid: "l1",
      parentUuid: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: "A large screenshot." },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data },
          },
        ],
      },
    })}\n`,
  );
  const [stint] = await activeEntries(
    { agent: "claude", kind: "path", value: path },
    null,
    ["env", `HOME=${home}`],
  );
  const [prompt] = stint?.entries ?? [];
  expect(prompt?.kind === "prompt" && prompt.images[0]?.data).toBe(
    `data:image/png;base64,${data}`,
  );
});

test("a Claude rewind back to the marker drops the turns after it", async () => {
  const path = join(home, "rewind-to-marker.jsonl");
  const id = "hs-4c4c4c4c-0000-4000-8000-000000000004";
  const user = (
    uuid: string,
    parent: string | null,
    content: unknown,
    more = {},
  ) =>
    JSON.stringify({
      type: "user",
      uuid,
      parentUuid: parent,
      message: { role: "user", content },
      ...more,
    });
  const reply = (
    uuid: string,
    parent: string,
    text: string,
    model = "claude-opus-5-5",
  ) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      parentUuid: parent,
      message: {
        id: `msg_${uuid}`,
        role: "assistant",
        model,
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
      },
    });
  const marker = markerText(
    id,
    { harness: "codex", model: null },
    { harness: "claude", model: null },
  );
  await writeFile(
    path,
    `${[
      user("i1", null, "An imported prompt."),
      reply("i2", "i1", "An imported reply."),
      user("m", "i2", marker, { isMeta: true }),
      // The line that a plain resume adds after the marker.
      reply("s", "m", "No response requested.", "<synthetic>"),
      user("o1", "s", "Remember SALTGLASS."),
      reply("o2", "o1", "Noted."),
      // The rewind to the first own prompt resumes at the marker.
      user("o3", "m", "What do you know?"),
      reply("o4", "o3", "The imported part."),
    ].join("\n")}\n`,
  );
  const [own] = await activeEntries(
    { agent: "claude", kind: "path", value: path, marker: id },
    null,
    ["env", `HOME=${home}`],
  );
  expect(outline(own ? [own] : [])[0]?.entries).toEqual([
    "divider: Switched from Codex to Claude Code",
    "prompt: What do you know?",
    "reply: The imported part.",
  ]);
});

test("Claude Code's kept lines follow its summary, as a list or as a segment", async () => {
  const user = (
    uuid: string,
    parent: string | null,
    text: string,
    more = {},
  ) => ({
    type: "user",
    uuid,
    parentUuid: parent,
    message: { role: "user", content: text },
    ...more,
  });
  const reply = (uuid: string, parent: string, text: string) => ({
    type: "assistant",
    uuid,
    parentUuid: parent,
    message: {
      id: `msg_${uuid}`,
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
  const transcript = (compactMetadata: object) => [
    user("c1", null, "An old prompt."),
    reply("c2", "c1", "An old reply."),
    user("c3", "c2", "A kept prompt."),
    reply("c4", "c3", "A kept reply."),
    {
      type: "system",
      subtype: "compact_boundary",
      uuid: "b1",
      parentUuid: null,
      compactMetadata,
    },
    user("s1", "b1", "Summary: the old work.", { isCompactSummary: true }),
    user("c5", "s1", "A new prompt."),
  ];
  const expected = [
    "divider: Compacted",
    "prompt: A kept prompt.",
    "reply: A kept reply.",
    "prompt: A new prompt.",
  ];
  for (const [name, metadata] of [
    ["list", { preservedMessages: { anchorUuid: "s1", uuids: ["c3", "c4"] } }],
    [
      "segment",
      {
        preservedSegment: { headUuid: "c3", anchorUuid: "s1", tailUuid: "c4" },
      },
    ],
  ] as const) {
    const path = join(home, `claude-${name}.jsonl`);
    await writeFile(
      path,
      `${transcript(metadata)
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
    );
    const [own] = await activeEntries(
      { agent: "claude", kind: "path", value: path },
      null,
      null,
    );
    expect(outline(own ? [own] : [])[0]?.entries).toEqual(expected);
  }
});

test("Pi's kept entries start at the compaction's firstKeptEntryId, without an older summary", async () => {
  const message = (
    id: string,
    parentId: string | null,
    role: string,
    text: string,
  ) => ({
    type: "message",
    id,
    parentId,
    message: {
      role,
      content: [{ type: "text", text }],
      ...(role === "assistant" && { stopReason: "stop" }),
    },
  });
  const path = join(home, "pi-compacted.jsonl");
  await writeFile(
    path,
    `${[
      { type: "session", version: 3, id: "s" },
      message("p1", null, "user", "An old prompt."),
      message("p2", "p1", "assistant", "An old reply."),
      message("p3", "p2", "user", "A kept prompt."),
      message("p4", "p3", "assistant", "A kept reply."),
      {
        type: "compaction",
        id: "p5",
        parentId: "p4",
        summary: "Summary: the old work.",
        firstKeptEntryId: "p3",
      },
      message("p6", "p5", "user", "A new prompt."),
      // A second compaction, whose kept range holds the first one.
      {
        type: "compaction",
        id: "p7",
        parentId: "p6",
        summary: "Summary: the newer work.",
        firstKeptEntryId: "p3",
      },
      message("p8", "p7", "user", "The newest prompt."),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n")}\n`,
  );
  const [own] = await activeEntries(
    { agent: "pi", kind: "path", value: path },
    null,
    ["env", `HOME=${home}`],
  );
  expect(outline(own ? [own] : [])[0]?.entries).toEqual([
    "divider: Compacted",
    "prompt: A kept prompt.",
    "reply: A kept reply.",
    "prompt: A new prompt.",
    "prompt: The newest prompt.",
  ]);
  expect(own?.entries[0]).toMatchObject({ text: "Summary: the newer work." });
});

test("a compaction right after a switch keeps lines of the imported part too", async () => {
  const id = "hs-5d5d5d5d-0000-4000-8000-000000000005";
  const marker = markerText(
    id,
    { harness: "codex", model: null },
    { harness: "pi", model: null },
  );
  const message = (
    id: string,
    parentId: string | null,
    role: string,
    text: string,
  ) => ({
    type: "message",
    id,
    parentId,
    message: {
      role,
      content: [{ type: "text", text }],
      ...(role === "assistant" && { stopReason: "stop" }),
    },
  });
  const pi = join(home, "pi-kept-imported.jsonl");
  await writeFile(
    pi,
    `${[
      { type: "session", version: 3, id: "s" },
      message("p1", null, "user", "An imported prompt."),
      message("p2", "p1", "assistant", "An imported reply."),
      {
        type: "custom_message",
        id: "p3",
        parentId: "p2",
        customType: "harness-switch",
        content: marker,
        display: false,
      },
      message("p4", "p3", "user", "An own prompt."),
      {
        type: "compaction",
        id: "p5",
        parentId: "p4",
        summary: "Summary.",
        firstKeptEntryId: "p2",
      },
      message("p6", "p5", "user", "A new prompt."),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n")}\n`,
  );
  const [piStint] = await activeEntries(
    { agent: "pi", kind: "path", value: pi, marker: id },
    null,
    null,
  );
  expect(outline(piStint ? [piStint] : [])[0]?.entries).toEqual([
    "divider: Compacted",
    "reply: An imported reply.",
    "divider: Switched from Codex to Pi",
    "prompt: An own prompt.",
    "prompt: A new prompt.",
  ]);

  // Claude Code's segment runs from an imported line to an own one.
  const user = (
    uuid: string,
    parent: string | null,
    content: string,
    more = {},
  ) => ({
    type: "user",
    uuid,
    parentUuid: parent,
    message: { role: "user", content },
    ...more,
  });
  const claude = join(home, "claude-kept-imported.jsonl");
  await writeFile(
    claude,
    `${[
      user("i1", null, "An imported prompt."),
      {
        type: "assistant",
        uuid: "i2",
        parentUuid: "i1",
        message: {
          id: "msg_i2",
          role: "assistant",
          content: [{ type: "text", text: "An imported reply." }],
          stop_reason: "end_turn",
        },
      },
      user(
        "m",
        "i2",
        markerText(
          id,
          { harness: "codex", model: null },
          { harness: "claude", model: null },
        ),
        { isMeta: true },
      ),
      user("o1", "m", "An own prompt."),
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "b1",
        parentUuid: null,
        compactMetadata: {
          preservedSegment: {
            headUuid: "i2",
            anchorUuid: "s1",
            tailUuid: "o1",
          },
        },
      },
      user("s1", "b1", "Summary.", { isCompactSummary: true }),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n")}\n`,
  );
  const [claudeStint] = await activeEntries(
    { agent: "claude", kind: "path", value: claude, marker: id },
    null,
    null,
  );
  expect(outline(claudeStint ? [claudeStint] : [])[0]?.entries).toEqual([
    "divider: Compacted",
    "reply: An imported reply.",
    "divider: Switched from Codex to Claude Code",
    "prompt: An own prompt.",
  ]);
});

test("Codex's kept copies find the newest prompt of their text, also with an image, a view block, or the marker of a branch's start", async () => {
  const path = join(home, "codex-kept.jsonl");
  // A branch's first prompt from Clippy's box: the marker, then the block.
  const view =
    branchStartPrefix(
      branchStartText({
        agent: "b2",
        name: "try b",
        parent: "a1",
        parentName: "relay",
        turns: 2,
        folder: "/tmp/relay",
      }),
    ) + viewPrefix('{"tab":"x"}');
  const prompt = (ordinal: number, turn: string, text: string) => ({
    ordinal,
    type: "event_msg",
    payload: {
      type: "item_completed",
      turn_id: turn,
      item: {
        type: "UserMessage",
        id: `i${ordinal}`,
        content: [{ type: "text", text }],
      },
    },
  });
  const copy = (...texts: string[]) => ({
    type: "message",
    role: "user",
    content: texts.map((text) =>
      text === "IMAGE"
        ? { type: "input_image", image_url: "data:image/png;base64,AAAA" }
        : { type: "input_text", text },
    ),
  });
  await writeFile(
    path,
    `${[
      { ordinal: 0, type: "session_meta", payload: { id: "t" } },
      prompt(1, "t1", "Go on."),
      prompt(2, "t2", "Go on."),
      prompt(3, "t3", `${view}Look at this.`),
      {
        ordinal: 4,
        type: "compacted",
        payload: {
          message: "Summary.",
          replacement_history: [
            copy("Go on."),
            copy("<image>", "IMAGE", "</image>", `${view}Look at this.`),
          ],
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n")}\n`,
  );
  const [stint] = await activeEntries(
    { agent: "codex", kind: "path", value: path },
    null,
    null,
  );
  expect(
    stint?.entries.map((e) =>
      e.kind === "prompt" ? `${e.id} ${e.text}` : e.kind,
    ),
  ).toEqual(["divider", "t2 Go on.", "t3 Look at this."]);
});

/** An entry at a glance, for the page's reads. */
const brief = (e: Entry) =>
  e.kind === "prompt" || e.kind === "reply"
    ? `${e.kind}: ${e.text}`
    : e.kind === "divider"
      ? `divider: ${e.label}`
      : e.kind === "call"
        ? `call: ${e.tool}`
        : e.kind;

/** Every page of the chain, from the newest back to the first, oldest entry first. */
async function allPages(agent: Agent, ssh: Ssh = null) {
  const pages: Page[] = [];
  let page = await chainPage(agent, ssh, null);
  while (page) {
    pages.unshift(page);
    if (page.before === null) break;
    page = await chainPage(agent, ssh, page.before);
  }
  expect(pages[0]?.before ?? null).toBeNull();
  // An older page ends with the newer page's first line again, inside one
  // stint, and the page keeps an entry once by its place, as here.
  const seen = new Set<string>();
  const entries = pages
    .toReversed()
    .flatMap((p) => p.entries.toReversed())
    .filter((e) => !seen.has(`${e.at} ${e.n}`) && !!seen.add(`${e.at} ${e.n}`))
    .reverse();
  return { pages, entries };
}

/** Each entry once: no two share their place, and the places grow. */
function expectOnceInOrder(entries: Entry[]) {
  const keys = entries.map((e) => [e.at, e.n] as const);
  for (const [i, [at, n]] of keys.entries()) {
    const [lastAt = -1, lastN = -1] = keys[i - 1] ?? [];
    expect(at > lastAt || (at === lastAt && n > lastN)).toBe(true);
  }
}

test("the pages of a chain of three stints give each own entry once, in order, and nothing of an imported part", async () => {
  const { ref, path } = await chainFixture("pages");
  // A resume of the Codex thread appended a reply after the stint's end.
  await appendFile(
    path("codex.jsonl"),
    `${JSON.stringify({ timestamp: "2026-11-25T11:00:00.000Z", ordinal: 11, type: "event_msg", payload: { type: "item_completed", turn_id: "t9", item: { type: "AgentMessage", id: "i9", content: [{ type: "text", text: "After the switch." }], phase: "final_answer" } } })}\n`,
  );
  const earlier = (ref.earlier ?? []).map((s, i) => ({
    ...s,
    model: ["claude-opus-5-5", "gpt-6.2-sol"][i] ?? null,
  }));
  const agent = {
    conversation: { ...ref, earlier },
    runner: { model: "openrouter/xiaomi/mimo" },
  };
  for (const ssh of [null, ["env", `HOME=${home}`]]) {
    const { pages, entries } = await allPages(agent, ssh);
    const parts = await readChain(agent.conversation, ssh);
    // Each page names the stints, with the record's model for the newest.
    for (const page of pages)
      expect(page.stints).toEqual([
        { at: 0, harness: "claude", model: "claude-opus-5-5" },
        { at: parts[1]?.at ?? -1, harness: "codex", model: "gpt-6.2-sol" },
        {
          at: parts[2]?.at ?? -1,
          harness: "pi",
          model: "openrouter/xiaomi/mimo",
        },
      ]);
    // One page per stint, the newest last.
    expect(pages.map((p) => p.before)).toEqual([
      null,
      parts[1]?.at ?? -1,
      parts[2]?.at ?? -1,
    ]);
    expect(pages.map((p) => p.entries.map(brief))).toEqual([
      [
        "prompt: Find the flaky test.",
        "reply: I will run the tests.",
        "call: Bash",
        "result",
        "thinking",
        "reply: The retry test fails.",
        "prompt: Delete the test.",
        "reply: Deleted.",
        "rewind",
        "prompt: Keep the test. Here is the screenshot.",
        "reply: Got the screenshot.",
      ],
      [
        "divider: Switched from Claude Code · claude-opus-5-5 to Codex · gpt-6.2-sol",
        "prompt: Now fix it.",
        "call: shell",
        "result",
        "reply: Fixed the retry delay.",
        "divider: Compacted",
        "prompt: Add a changelog line.",
        "reply: Added.",
        "divider: Interrupted",
      ],
      [
        "divider: Switched from Codex · gpt-6.2-sol to Pi · openrouter/xiaomi/mimo",
        "prompt: Is the changelog right?",
        "call: read",
        "result",
        "reply: Yes, it names the fix.",
      ],
    ]);
    expectOnceInOrder(entries);
    // Each entry lies in its own stint's part of the page's transcript.
    for (const [i, page] of pages.entries())
      for (const e of page.entries) expect(toStint(parts, e.at)?.stint).toBe(i);
    // The newest page ends where following starts: at the newest stint's end.
    expect(pages[2]?.end).toBe(
      (parts[2]?.at ?? 0) + (parts[2]?.end ?? 0) - (parts[2]?.start ?? 0),
    );
    // A single line reads by the page's offset, in every stint.
    for (const e of entries.filter((e) => e.kind !== "rewind")) {
      const line = await chainLine(agent, ssh, e.at);
      expect(line?.find((l) => l.n === e.n)).toMatchObject({
        kind: e.kind,
        at: e.at,
      });
    }
  }
  // The Claude stint's rewind keeps its offsets: it is the first stint.
  const rewind = (await allPages(agent)).entries.find(
    (e) => e.kind === "rewind",
  );
  expect(rewind).toMatchObject({
    after: offsetOf("claude.jsonl", '"uuid":"c4"'),
  });
  // An offset of an imported part, or past the chain, names no line.
  const parts = await readChain(agent.conversation, null);
  expect(await chainLine(agent, null, (parts[2]?.end ?? 0) + 1000)).toBeNull();
});

test("a stint of many pages pages back into the stint before, through each one's own part", async () => {
  const dir = join(home, "many");
  await mkdir(dir);
  const line = (
    uuid: string,
    parent: string | null,
    text: string,
    meta = false,
  ) =>
    JSON.stringify({
      type: "user",
      uuid,
      parentUuid: parent,
      isSidechain: false,
      ...(meta && { isMeta: true }),
      sessionId: "5d9e3c1a-0000-4000-8000-00000000c1a0",
      timestamp: "2026-11-25T10:00:00.000Z",
      message: { role: "user", content: text },
    });
  const prompts = (prefix: string, count: number, parent: string | null) =>
    Array.from({ length: count }, (_, i) =>
      line(
        `${prefix}${i}`,
        i === 0 ? parent : `${prefix}${i - 1}`,
        // 1 MB, a page's first window, holds about 50 of them.
        `${prefix} ${i} ${"x".repeat(20_000)}`,
      ),
    );
  const first = join(dir, "first.jsonl");
  const second = join(dir, "second.jsonl");
  await writeFile(first, `${prompts("a", 250, null).join("\n")}\n`);
  const firstEnd = (await stat(first)).size;
  // A later resume of the first stint's conversation wrote on after its end.
  await appendFile(first, `${prompts("late", 3, "a249").join("\n")}\n`);
  const marker = markerText(
    M2,
    { harness: "pi", model: null },
    { harness: "claude", model: null },
  );
  await writeFile(
    second,
    `${[
      ...prompts("imported", 3, null),
      line("m", "imported2", marker, true),
      ...prompts("b", 250, "m"),
    ].join("\n")}\n`,
  );
  const conversation = (value: string) => ({
    agent: "claude",
    kind: "path",
    value,
  });
  const agent: Agent = {
    conversation: {
      ...conversation(second),
      marker: M2,
      earlier: [
        {
          conversation: conversation(first),
          marker: null,
          start: 0,
          end: firstEnd,
          profile: "p",
          model: null,
          switchedAt: 0,
        },
      ],
    },
  };
  const { pages, entries } = await allPages(agent);
  // Each stint takes two pages.
  expect(pages.length).toBe(4);
  expectOnceInOrder(entries);
  expect(entries.map((e) => brief(e).split(" ").slice(0, 3).join(" "))).toEqual(
    [
      ...Array.from({ length: 250 }, (_, i) => `prompt: a ${i}`),
      "divider: Switched from",
      ...Array.from({ length: 250 }, (_, i) => `prompt: b ${i}`),
    ],
  );
});

test("an earlier stint whose transcript is gone reads as one divider, and the stints around it as usual", async () => {
  const { ref, path } = await chainFixture("gone-pages");
  const earlier = (ref.earlier ?? []).map((s, i) => ({
    ...s,
    model: ["claude-opus-5-5", "gpt-6.2-sol"][i] ?? null,
  }));
  const agent = { conversation: { ...ref, earlier } };
  const before = await allPages(agent);
  await rm(path("codex.jsonl"));
  const { pages, entries } = await allPages(agent);
  expect(pages[1]?.entries).toEqual([
    {
      kind: "divider",
      label: "Codex · gpt-6.2-sol: the transcript is deleted",
      text: "",
      time: null,
      at: before.pages[1]?.entries[0]?.at ?? -1,
      n: 0,
    },
  ]);
  // The other stints keep their entries and their offsets.
  expect([pages[0], pages[2]]).toEqual([before.pages[0], before.pages[2]]);
  expectOnceInOrder(entries);
  // A cursor that an earlier page gave inside the gone stint gets it too.
  const inside = before.pages[1]?.entries[3]?.at ?? -1;
  expect(await chainPage(agent, null, inside)).toEqual(pages[1] ?? null);
  // A line of the gone stint names nothing.
  expect(
    await chainLine(agent, null, pages[1]?.entries[0]?.at ?? -1),
  ).toBeNull();
  // Without the newest stint's transcript, the chain reads as no transcript.
  await rm(ref.value);
  expect(await chainPage(agent, null, null)).toBeNull();
});

test("after an empty first stint, the next stint's page is the first", async () => {
  const { ref } = await chainFixture("empty-first");
  const [claude, codex] = ref.earlier ?? [];
  if (!claude || !codex) throw new Error("the fixture has two earlier stints");
  const agent = {
    conversation: { ...ref, earlier: [{ ...claude, end: 0 }, codex] },
  };
  const { pages } = await allPages(agent);
  expect(pages.map((p) => p.entries[0] && brief(p.entries[0]))).toEqual([
    "divider: Switched from Claude Code · claude-opus-5-5 to Codex · gpt-6.2-sol",
    "divider: Switched from Codex · gpt-6.2-sol to Pi · openrouter/xiaomi/mimo",
  ]);
});

test("an earlier stint that cannot be read fails its own page and the switch, and no other read", async () => {
  const { ref, path } = await chainFixture("unreadable");
  // A rollout whose header is cut: the chain's lookup refuses it.
  await writeFile(path("codex.jsonl"), '{"timestamp":\n');
  const agent = { conversation: ref };
  const newest = await chainPage(agent, null, null);
  expect(newest?.entries.map(brief)[0]).toStartWith("divider: Switched from");
  const parts = await readChain(ref, null);
  await expect(chainPage(agent, null, parts[2]?.at ?? -1)).rejects.toThrow(
    "header is not complete",
  );
  expect(await chainPage(agent, null, parts[1]?.at ?? -1)).toMatchObject({
    before: null,
  });
  await expect(activeEntries(ref, null, null)).rejects.toThrow(
    "header is not complete",
  );
  // A plain read of the newest stint, as for Rewind and Edit, reads no earlier stint.
  expect(await newestOffset(agent, null, parts[2]?.at ?? -1)).toEqual({
    at: parts[2]?.start ?? -1,
  });
});

test("a newest stint without its marker reads whole", async () => {
  const { ref } = await chainFixture("no-marker");
  const { marker: _, ...newest } = ref;
  const agent = { conversation: newest };
  const { pages } = await allPages(agent);
  expect(pages.at(-1)?.entries.map(brief)).toEqual([
    "prompt: Add a changelog line.",
    "reply: Added.",
    "divider: Switched from Codex · gpt-6.2-sol to Pi · openrouter/xiaomi/mimo",
    "prompt: Is the changelog right?",
    "call: read",
    "result",
    "reply: Yes, it names the fix.",
  ]);
});

test("the live follower reads the newest stint with the page's offsets", async () => {
  const { ref } = await chainFixture("follow");
  const agent = { conversation: ref };
  const page = await chainPage(agent, null, null);
  const parts = await readChain(ref, null);
  const newest = parts[2] as OwnPart;
  const got: { entries: Entry[]; end: number; check?: string }[] = [];
  const starts: { end: number; check?: string }[] = [];
  const follower = chainFollow(
    agent,
    null,
    page?.end ?? -1,
    (entries, end, check) => {
      if (entries.length) got.push({ entries, end, check });
      else starts.push({ end, check });
    },
  );
  const added = JSON.stringify({
    id: "p8",
    parentId: "p7",
    timestamp: "2026-11-25T10:38:00.000Z",
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: "Thanks." }],
      timestamp: 8,
    },
  });
  // Wait for the initial empty batch with check before appending.
  for (let i = 0; i < 50 && !starts.length; i++) await Bun.sleep(20);
  expect(starts).toHaveLength(1);
  expect(starts[0]?.end).toBe(page?.end);
  expect(starts[0]?.check).toMatch(/^[0-9a-f]{16}$/);
  await appendFile(ref.value, `${added}\n`);
  for (let i = 0; i < 50 && !got.length; i++) await Bun.sleep(50);
  follower.stop();
  expect(got.map((g) => g.entries.map(brief))).toEqual([["prompt: Thanks."]]);
  expect(got[0]?.entries[0]?.at).toBe(page?.end);
  const endAfter =
    newest.at + newest.end - newest.start + Buffer.byteLength(added) + 1;
  expect(got[0]?.end).toBe(endAfter);
  expect(got[0]?.check).toMatch(/^[0-9a-f]{16}$/);
  expect((await follower.ended).reason).toBe("stopped");
  // Resuming a chain with the matching check succeeds; a wrong check ends fresh.
  const okStarts: (string | undefined)[] = [];
  const ok = chainFollow(
    agent,
    null,
    endAfter,
    (_entries, _end, check) => okStarts.push(check),
    undefined,
    3,
    got[0]?.check,
  );
  for (let i = 0; i < 50 && !okStarts.length; i++) await Bun.sleep(20);
  expect(okStarts[0]).toBe(got[0]?.check);
  ok.stop();
  await ok.ended;
  const badCheck = chainFollow(
    agent,
    null,
    endAfter,
    () => {},
    undefined,
    3,
    "0000000000000000",
  );
  expect(await badCheck.ended).toMatchObject({ fresh: true });
  // A cursor in an earlier stint can never follow: the page starts over.
  const old = chainFollow(agent, null, 0, () => {});
  expect(await old.ended).toMatchObject({ fresh: true });
});

test("a Pi rewind back into the imported part folds the stint's own entries before it, and no earlier stint's", async () => {
  const { ref } = await chainFixture("pi-rewind");
  // A branch from the imported reply: Pi left the marker behind.
  await appendFile(
    ref.value,
    `${JSON.stringify({ id: "p8", parentId: "p2", timestamp: "2026-11-25T10:38:00.000Z", type: "message", message: { role: "user", content: [{ type: "text", text: "Start over." }], timestamp: 8 } })}\n`,
  );
  const agent = { conversation: ref };
  const { pages, entries } = await allPages(agent);
  const parts = await readChain(ref, null);
  const rewind = entries.findLast((e) => e.kind === "rewind");
  expect(rewind).toMatchObject({ after: (parts[2]?.at ?? 0) - 1 });
  const ranges = rewindRanges(entries);
  const kept = entries.filter(
    (e) => !ranges.some((r) => r.after < e.at && e.at < r.at),
  );
  // Only the Claude stint's own rewind folds an entry of the earlier stints.
  const own = (stint: Page | undefined) =>
    (stint?.entries ?? []).filter(
      (e) =>
        e.kind !== "rewind" &&
        !ranges.some(
          (r) => r.after < e.at && e.at < r.at && r.at <= (stint?.end ?? 0),
        ),
    );
  const startOver = kept.filter((e) => brief(e) === "prompt: Start over.");
  expect(kept.filter((e): boolean => e.kind !== "rewind")).toEqual([
    ...own(pages[0]),
    ...own(pages[1]),
    ...startOver,
  ]);
  expect(startOver).toHaveLength(1);
  expect(own(pages[0]).length).toBe((pages[0]?.entries.length ?? 0) - 3);
  expect(own(pages[1])).toEqual(pages[1]?.entries ?? []);
});

test("Rewind and Edit find the newest stint's offset, and name the stint of an earlier entry", async () => {
  const { ref } = await chainFixture("offsets");
  const earlier = (ref.earlier ?? []).map((s, i) => ({
    ...s,
    model: ["claude-opus-5-5", "gpt-6.2-sol"][i] ?? null,
  }));
  const agent = { conversation: { ...ref, earlier } };
  const parts = await readChain(agent.conversation, null);
  const newest = parts[2] as OwnPart;
  expect(await newestOffset(agent, null, 0)).toEqual({
    ranIn: "Claude Code · claude-opus-5-5",
  });
  expect(await newestOffset(agent, null, parts[1]?.at ?? -1)).toEqual({
    ranIn: "Codex · gpt-6.2-sol",
  });
  expect(await newestOffset(agent, null, newest.at + 10)).toEqual({
    at: newest.start + 10,
  });
  expect(await newestOffset(agent, null, newest.at + 10_000)).toBeNull();
  // A conversation without a chain keeps its offsets, without a read.
  const plain = {
    conversation: { agent: "pi", kind: "path", value: "/gone.jsonl" },
  };
  expect(await newestOffset(plain, null, 42)).toEqual({ at: 42 });
});

test("activeEntries loads Antigravity prompt and tool-result images from the brain folder", async () => {
  const fixtures = join(import.meta.dir, "fixtures", "home");
  const fakeHome = ["env", `HOME=${fixtures}`];
  const stints = await activeEntries(
    {
      agent: "antigravity",
      kind: "id",
      value: "20f424f3-aca5-472f-85ac-7fdaa75405fe",
    },
    "gemini-3.8-flash-high",
    fakeHome,
  );
  expect(stints).toHaveLength(1);
  const entries = stints[0]?.entries ?? [];
  const prompts = entries.filter((e) => e.kind === "prompt");
  expect(prompts[0]?.images).toHaveLength(1);
  expect(prompts[0]?.images[0]?.data).toStartWith(
    "data:image/png;base64,iVBOR",
  );
  expect(prompts[1]?.images).toHaveLength(2);
  const results = entries.filter((e) => e.kind === "result");
  expect(results.find((r) => r.id === "6")?.images).toHaveLength(1);
  expect(results.find((r) => r.id === "13")?.images).toHaveLength(1);
});

const MAIN = new URL("../main.ts", import.meta.url).pathname;

async function fakeMachine(name: string, amaBody: string): Promise<string[]> {
  const bin = join(home, `bin-${name}`);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "ama"), `#!/bin/sh\n${amaBody}\n`, { mode: 0o755 });
  return ["env", `HOME=${home}`, `PATH=${bin}:${process.env.PATH}`];
}

function realMachine(name: string): Promise<string[]> {
  return fakeMachine(
    name,
    `exec ${shellQuote(process.execPath)} ${shellQuote(MAIN)} "$@"`,
  );
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(20);
  }
  throw new Error("timed out waiting for condition");
}

function piPrompt(id: string, parentId: string | null, text: string): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-11-25T10:30:00.000Z",
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    },
  });
}

test("machineFollow matches chainFollow for a growing file, resume checks, bad offset, rewinds, truncation, and replacement", async () => {
  const ssh = await realMachine("grow");
  const file = join(home, "mf-grow.jsonl");
  const l0 = piPrompt("e0", null, "zero");
  await writeFile(file, `${l0}\n`);
  const end0 = Buffer.byteLength(l0) + 1;
  const agent: Agent = {
    conversation: { agent: "pi", kind: "path", value: file },
  };

  // Run local chainFollow and remote machineFollow side by side on the same file.
  const localBatches: { entries: Entry[]; end: number; check?: string }[] = [];
  const remoteBatches: { entries: Entry[]; end: number; check?: string }[] = [];
  const local = chainFollow(agent, null, end0, (entries, end, check) =>
    localBatches.push({ entries, end, check }),
  );
  const remote = machineFollow(agent, ssh, end0, (entries, end, check) =>
    remoteBatches.push({ entries, end, check }),
  );
  try {
    await until(() => localBatches.length === 1 && remoteBatches.length === 1);
    expect(remoteBatches[0]).toEqual(localBatches[0]);

    const l1 = piPrompt("e1", "e0", "one 🎉");
    await appendFile(file, `${l1}\n`);
    await until(() => localBatches.length === 2 && remoteBatches.length === 2);
    expect(remoteBatches[1]).toEqual(localBatches[1]);

    // A rewind entry (branch back to e0) in the new bytes arrives the same on both.
    const l2 = piPrompt("e2", "e0", "rewound branch");
    await appendFile(file, `${l2}\n`);
    await until(() => localBatches.length === 3 && remoteBatches.length === 3);
    expect(remoteBatches[2]).toEqual(localBatches[2]);
    expect(remoteBatches[2]?.entries.some((e) => e.kind === "rewind")).toBe(
      true,
    );
  } finally {
    local.stop();
    remote.stop();
    await Promise.all([local.ended, remote.ended]);
  }

  // Resume with valid check succeeds; wrong check ends fresh; non-line-start offset ends fresh.
  const last = remoteBatches.at(-1);
  const okStarts: (string | undefined)[] = [];
  const ok = machineFollow(
    agent,
    ssh,
    last?.end ?? 0,
    (_e, _end, check) => okStarts.push(check),
    undefined,
    3,
    last?.check,
  );
  await until(() => okStarts.length === 1);
  expect(okStarts[0]).toBe(last?.check);
  ok.stop();
  await ok.ended;

  const wrongCheck = machineFollow(
    agent,
    ssh,
    last?.end ?? 0,
    () => {},
    undefined,
    3,
    "0000000000000000",
  );
  expect(await wrongCheck.ended).toMatchObject({ fresh: true });

  const badOffset = machineFollow(agent, ssh, 3, () => {});
  expect(await badOffset.ended).toMatchObject({
    reason: "byte 3 does not start a line",
    fresh: true,
  });

  // Truncation during live machineFollow: zero wrong-offset entries, ends fresh.
  const tFile = join(home, "mf-trunc.jsonl");
  const tl0 = piPrompt("e0", null, "before trunc");
  const tl1 = piPrompt("e1", "e0", "more text here");
  await writeFile(tFile, `${tl0}\n${tl1}\n`);
  const tEnd = Buffer.byteLength(`${tl0}\n${tl1}\n`);
  const tAgent: Agent = {
    conversation: { agent: "pi", kind: "path", value: tFile },
  };
  let tStarted = false;
  const tWrong: Entry[] = [];
  const tFollow = machineFollow(
    tAgent,
    ssh,
    tEnd,
    (entries) => {
      if (!entries.length) tStarted = true;
      else tWrong.push(...entries);
    },
    undefined,
    0.1,
  );
  await until(() => tStarted);
  await writeFile(tFile, `${piPrompt("e0", null, "new")}\n`);
  expect(await tFollow.ended).toMatchObject({ fresh: true });
  expect(tWrong).toEqual([]);

  // Replacement (new inode at same path) during live machineFollow: zero wrong-offset entries, ends fresh.
  const rFile = join(home, "mf-replace.jsonl");
  await writeFile(rFile, `${tl0}\n${tl1}\n`);
  const rAgent: Agent = {
    conversation: { agent: "pi", kind: "path", value: rFile },
  };
  let rStarted = false;
  const rWrong: Entry[] = [];
  const rFollow = machineFollow(
    rAgent,
    ssh,
    tEnd,
    (entries) => {
      if (!entries.length) rStarted = true;
      else rWrong.push(...entries);
    },
    undefined,
    0.1,
  );
  await until(() => rStarted);
  const rTmp = join(home, "mf-replace.tmp");
  await writeFile(rTmp, `${piPrompt("e0", null, "replaced")}\n`);
  await rename(rTmp, rFile);
  expect(await rFollow.ended).toMatchObject({ fresh: true });
  expect(rWrong).toEqual([]);
});

test("machineFollow passes Codex chain growth/replacement and Claude session change through unchanged", async () => {
  const ssh = await realMachine("rotations");
  const id = "eeeeeeee-1111-4111-8111-111111111111";
  const dir = join(home, ".codex/sessions/2026/11/06");
  await mkdir(dir, { recursive: true });
  const meta = (history_base?: unknown) =>
    JSON.stringify({
      type: "session_meta",
      payload: { id, history_base },
      padding: "x".repeat(80),
    });
  const msg = (text: string) =>
    JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: text },
    });
  const r1Lines = [meta(), msg("One"), msg("Two")];
  const r1Text = `${r1Lines.join("\n")}\n`;
  await writeFile(join(dir, `rollout-2026-11-06T10-00-00-${id}.jsonl`), r1Text);
  const r1End = Buffer.byteLength(r1Text);
  const r1Off1 = Buffer.byteLength(r1Lines[0] ?? "") + 1;
  const r1Off2 = r1Off1 + Buffer.byteLength(r1Lines[1] ?? "") + 1;
  const codexAgent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const page = await newestPage(codexAgent, ["env", `HOME=${home}`]);

  let cursor = r1End;
  let lastCheck: string | undefined;
  const arrived: Entry[] = [];
  let started = false;
  let follower = machineFollow(
    codexAgent,
    ssh,
    r1End,
    (entries, end, check) => {
      cursor = end;
      lastCheck = check;
      if (!entries.length) started = true;
      else arrived.push(...entries);
    },
    page?.chain,
    0.1,
  );
  try {
    await until(() => started);
    // Grow the Codex chain while keeping its prefix.
    await writeFile(
      join(dir, `rollout-2026-11-06T10-01-00-${id}_aaaa.jsonl`),
      `${meta({ thread_id: id, end_byte_offset: r1Off2 })}\n`,
    );
    const rotated = await follower.ended;
    expect(rotated).toMatchObject({
      reason: "Codex rollout changed",
      fresh: false,
      restart: true,
    });
    expect(rotated.chain).toEqual(page?.chain);

    // Follow on with rotated.chain and lastCheck: receives rewind entry.
    follower = machineFollow(
      codexAgent,
      ssh,
      cursor,
      (entries, end, check) => {
        cursor = end;
        lastCheck = check;
        arrived.push(...entries);
      },
      rotated.chain,
      0.1,
      lastCheck,
    );
    await until(() => arrived.some((e) => e.kind === "rewind"));

    // Replace the chain with a second rewind skipping the intermediate file.
    await writeFile(
      join(dir, `rollout-2026-11-06T10-02-00-${id}_bbbb.jsonl`),
      `${meta({ thread_id: id, end_byte_offset: r1Off1 })}\n`,
    );
    const second = await follower.ended;
    expect(second).toMatchObject({ restart: true, fresh: false });
    follower = machineFollow(
      codexAgent,
      ssh,
      cursor,
      () => {},
      second.chain,
      0.1,
      lastCheck,
    );
    expect(await follower.ended).toMatchObject({
      reason: "Codex history was replaced",
      fresh: true,
      restart: true,
    });
  } finally {
    follower.stop();
    await follower.ended;
  }

  // Claude changed sessions passes through as fresh restart.
  const cid = "cccccccc-2222-4222-8222-222222222222";
  const c1 = join(home, ".claude/projects/mf-p1");
  const c2 = join(home, ".claude/projects/mf-p2");
  await mkdir(c1, { recursive: true });
  await mkdir(c2, { recursive: true });
  const cLine = JSON.stringify({
    type: "user",
    uuid: "u1",
    parentUuid: null,
    timestamp: "2026-11-06T10:00:00.000Z",
    message: { role: "user", content: "hi" },
  });
  await writeFile(join(c1, `${cid}.jsonl`), `${cLine}\n`);
  const claudeAgent: Agent = {
    conversation: { agent: "claude", kind: "id", value: cid },
  };
  let cStarted = false;
  const cFollow = machineFollow(
    claudeAgent,
    ssh,
    Buffer.byteLength(cLine) + 1,
    (entries) => {
      if (!entries.length) cStarted = true;
    },
    undefined,
    0.1,
  );
  await until(() => cStarted);
  await Bun.sleep(50);
  await writeFile(join(c2, `${cid}.jsonl`), `${cLine}\n`);
  expect(await cFollow.ended).toEqual({
    reason: "Claude changed sessions",
    fresh: true,
    restart: true,
  });
});

test("machineFollow keeps large lines, Antigravity deferred images, and cache-miss seeds off the wire", async () => {
  const ssh = await realMachine("wire");

  // 1. Line > LINE_BYTES: only clipped {kind: "large"} crosses the wire, check still valid.
  const bigFile = join(home, "mf-large.jsonl");
  const first = piPrompt("e0", null, "start");
  await writeFile(bigFile, `${first}\n`);
  const end0 = Buffer.byteLength(first) + 1;
  const piAgent: Agent = {
    conversation: { agent: "pi", kind: "path", value: bigFile },
  };
  resetTraffic();
  const largeBatches: { entries: Entry[]; end: number; check?: string }[] = [];
  let largeStarted = false;
  const largeFollow = machineFollow(
    piAgent,
    ssh,
    end0,
    (entries, end, check) => {
      if (!entries.length) largeStarted = true;
      else largeBatches.push({ entries, end, check });
    },
  );
  const big = piPrompt("e1", "e0", "z".repeat(2 * LINE_BYTES));
  try {
    await until(() => largeStarted);
    await appendFile(bigFile, `${big}\n`);
    await until(() => largeBatches.length === 1);
  } finally {
    largeFollow.stop();
    await largeFollow.ended;
  }
  expect(largeBatches[0]?.entries).toMatchObject([
    { kind: "large", at: end0, bytes: big.length },
  ]);
  const bigCounts = trafficCounts().find(
    (c) => c.operation === "following on the machine",
  );
  expect(bigCounts?.received ?? 0).toBeLessThan(10_000);
  // Rolling check after the >1 MB line validates on resume.
  const resumeAfterBig: string[] = [];
  const checkBig = machineFollow(
    piAgent,
    ssh,
    largeBatches[0]?.end ?? 0,
    (_e, _end, check) => {
      if (check) resumeAfterBig.push(check);
    },
    undefined,
    3,
    largeBatches[0]?.check,
  );
  await until(() => resumeAfterBig.length === 1);
  expect(resumeAfterBig[0]).toBe(largeBatches[0]?.check);
  checkBig.stop();
  await checkBig.ended;

  // 2. Antigravity: small image loads on machine, >LINE_BYTES image stays deferred off the wire.
  const agyId = "agy-mf-images";
  const agyDir = join(home, "agy-mf");
  const brain = join(agyDir, "brain", agyId);
  const logDir = join(brain, ".system_generated/logs");
  await mkdir(join(brain, ".user_uploaded"), { recursive: true });
  await mkdir(logDir, { recursive: true });
  const smallPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  await writeFile(join(brain, ".user_uploaded", "small.png"), smallPng);
  await writeFile(
    join(brain, ".user_uploaded", "huge.png"),
    Buffer.alloc(LINE_BYTES + 4096, 0x42),
  );
  const agyPath = join(logDir, "transcript_full.jsonl");
  const agy0 = JSON.stringify({
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    content: "<USER_REQUEST>\nhi\n</USER_REQUEST>",
  });
  await writeFile(agyPath, `${agy0}\n`);
  const agyAgent: Agent = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: agyId,
      configDir: agyDir,
    },
  };
  resetTraffic();
  const agyEntries: Entry[] = [];
  let agyStarted = false;
  const agyFollow = machineFollow(
    agyAgent,
    ssh,
    Buffer.byteLength(agy0) + 1,
    (entries) => {
      if (!entries.length) agyStarted = true;
      else agyEntries.push(...entries);
    },
  );
  try {
    await until(() => agyStarted);
    await appendFile(
      agyPath,
      `${JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nsmall\n</USER_REQUEST>",
        media: [
          {
            mime_type: "image/png",
            uri: join(brain, ".user_uploaded/small.png"),
          },
        ],
      })}\n${JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nhuge\n</USER_REQUEST>",
        media: [
          {
            mime_type: "image/png",
            uri: join(brain, ".user_uploaded/huge.png"),
          },
        ],
      })}\n`,
    );
    await until(() => agyEntries.length >= 2);
  } finally {
    agyFollow.stop();
    await agyFollow.ended;
  }
  expect(agyEntries[0]).toMatchObject({
    kind: "prompt",
    text: "small",
    images: [
      {
        mime: "image/png",
        data: `data:image/png;base64,${smallPng.toString("base64")}`,
      },
    ],
  });
  expect(agyEntries[1]).toMatchObject({
    kind: "prompt",
    text: "huge",
    images: [],
    imageLine: { bytes: LINE_BYTES + 4096, count: 1 },
  });
  const agyCounts = trafficCounts().find(
    (c) => c.operation === "following on the machine",
  );
  expect(agyCounts?.received ?? 0).toBeLessThan(10_000);

  // 3. Cache-miss dividers computed on the machine match local follow.
  const missFile = join(home, "mf-miss.jsonl");
  const piReply = (
    id: string,
    parentId: string,
    ts: number,
    input: number,
    cacheRead: number,
    cacheWrite: number,
  ) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: new Date(ts).toISOString(),
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-5-5",
        stopReason: "stop",
        content: [{ type: "text", text: `reply ${id}` }],
        timestamp: ts,
        usage: {
          input,
          output: 5,
          cacheRead,
          cacheWrite,
          totalTokens: input + 5 + cacheRead + cacheWrite,
        },
      },
    });
  const m0 = piPrompt("p0", null, "hello");
  const m1 = piReply("r0", "p0", 1_000_000, 100_000, 0, 0);
  await writeFile(missFile, `${m0}\n${m1}\n`);
  const mEnd = Buffer.byteLength(`${m0}\n${m1}\n`);
  const missAgent: Agent = {
    conversation: { agent: "pi", kind: "path", value: missFile },
  };
  const localMiss: Entry[] = [];
  const remoteMiss: Entry[] = [];
  let localReady = false;
  let remoteReady = false;
  const fLocal = chainFollow(missAgent, null, mEnd, (entries) => {
    if (!entries.length) localReady = true;
    else localMiss.push(...entries);
  });
  const fRemote = machineFollow(missAgent, ssh, mEnd, (entries) => {
    if (!entries.length) remoteReady = true;
    else remoteMiss.push(...entries);
  });
  try {
    await until(() => localReady && remoteReady);
    // 1 hour later with dropped cacheRead -> cache miss divider.
    const m2 = piPrompt("p1", "r0", "next");
    const m3 = piReply("r1", "p1", 1_000_000 + 3600_000, 100_500, 0, 0);
    await appendFile(missFile, `${m2}\n${m3}\n`);
    await until(
      () =>
        localMiss.some((e) => e.kind === "divider") &&
        remoteMiss.some((e) => e.kind === "divider"),
    );
  } finally {
    fLocal.stop();
    fRemote.stop();
    await Promise.all([fLocal.ended, fRemote.ended]);
  }
  expect(remoteMiss).toEqual(localMiss);
  expect(remoteMiss.some((e) => e.kind === "divider" && e.miss)).toBe(true);
});

test("machineFollow handles subagent follows and harness-switch chains", async () => {
  const ssh = await realMachine("sub-chain");

  // 1. Subagent follow.
  const parentId = "aaaaaaaa-3333-4333-8333-333333333333";
  const subDir = join(home, ".claude/projects/mf-sub", parentId, "subagents");
  await mkdir(subDir, { recursive: true });
  const parentFile = join(home, ".claude/projects/mf-sub", `${parentId}.jsonl`);
  const subFile = join(subDir, "agent-sub1.jsonl");
  const uLine = (uuid: string, parentUuid: string | null, text: string) =>
    JSON.stringify({
      type: "user",
      uuid,
      parentUuid,
      timestamp: "2026-11-06T10:00:00.000Z",
      message: { role: "user", content: text },
    });
  await writeFile(parentFile, `${uLine("p0", null, "parent")}\n`);
  const s0 = uLine("s0", null, "sub start");
  await writeFile(subFile, `${s0}\n`);
  const subAgent: Agent = {
    conversation: { agent: "claude", kind: "id", value: parentId },
    subagent: "sub1",
  };
  const subEntries: Entry[] = [];
  let subStarted = false;
  const subFollow = machineFollow(
    subAgent,
    ssh,
    Buffer.byteLength(s0) + 1,
    (entries) => {
      if (!entries.length) subStarted = true;
      else subEntries.push(...entries);
    },
  );
  try {
    await until(() => subStarted);
    await appendFile(subFile, `${uLine("s1", "s0", "sub live")}\n`);
    await until(() => subEntries.length === 1);
  } finally {
    subFollow.stop();
    await subFollow.ended;
  }
  expect(subEntries).toMatchObject([{ kind: "prompt", text: "sub live" }]);

  // 2. Harness-switch chain follow: maps page offsets and ends fresh for `from` before newest stint.
  const { ref } = await chainFixture("mf-chain");
  const chainAgent = { conversation: ref };
  const page = await chainPage(chainAgent, null, null);
  const parts = await readChain(ref, null);
  const newest = parts[2] as OwnPart;
  const got: { entries: Entry[]; end: number; check?: string }[] = [];
  let chainStarted = false;
  const cFollow = machineFollow(
    chainAgent,
    ssh,
    page?.end ?? -1,
    (entries, end, check) => {
      if (!entries.length) chainStarted = true;
      else got.push({ entries, end, check });
    },
  );
  const added = piPrompt("p8", "p7", "chain remote");
  try {
    await until(() => chainStarted);
    await appendFile(ref.value, `${added}\n`);
    await until(() => got.length === 1);
  } finally {
    cFollow.stop();
    await cFollow.ended;
  }
  expect(got[0]?.entries[0]?.at).toBe(page?.end);
  expect(got[0]?.end).toBe(
    newest.at + newest.end - newest.start + Buffer.byteLength(added) + 1,
  );
  expect(got[0]?.check).toMatch(/^[0-9a-f]{16}$/);

  const beforeNewest = machineFollow(chainAgent, ssh, 0, () => {});
  expect(await beforeNewest.ended).toMatchObject({ fresh: true });
});

test("machineFollow stop() before and after hello leaves no orphans, and handles fallback and SSH failures", async () => {
  // 1. stop() before hello (slow ama blocked before printing hello) leaves no orphan.
  const marker = `ama-stop-before-hello-${process.pid}`;
  const slowSsh = await fakeMachine(
    marker,
    `p=''; trap 'kill \${p:+"$p"} 2>/dev/null; wait 2>/dev/null' EXIT; trap 'exit 0' HUP INT TERM; sleep 30 & p=$!; wait $p`,
  );
  const dummyFile = join(home, "mf-stop.jsonl");
  const l0 = piPrompt("e0", null, "first");
  await writeFile(dummyFile, `${l0}\n`);
  const dummyAgent: Agent = {
    conversation: { agent: "pi", kind: "path", value: dummyFile },
  };
  const early = machineFollow(dummyAgent, slowSsh, 0, () => {});
  await Bun.sleep(50);
  early.stop();
  expect(await early.ended).toEqual({ reason: "stopped", fresh: false });
  await until(() => Bun.spawnSync(["pgrep", "-f", marker]).exitCode === 1);

  // Also stop() synchronously on real ama before hello arrives.
  const ssh = await realMachine("stop-after");
  const immediate = machineFollow(
    dummyAgent,
    ssh,
    Buffer.byteLength(l0) + 1,
    () => {},
  );
  immediate.stop();
  expect(await immediate.ended).toEqual({ reason: "stopped", fresh: false });
  await until(() => Bun.spawnSync(["pgrep", "-f", dummyFile]).exitCode === 1);

  // 2. stop() after hello on real ama leaves no tail/sh/ama referencing the file.
  let started = false;
  const active = machineFollow(
    dummyAgent,
    ssh,
    Buffer.byteLength(l0) + 1,
    (entries) => {
      if (!entries.length) started = true;
    },
  );
  await until(() => started);
  active.stop();
  expect(await active.ended).toEqual({ reason: "stopped", fresh: false });
  await until(() => Bun.spawnSync(["pgrep", "-f", dummyFile]).exitCode === 1);

  // 3. Machine lacks the command (exit 2 or exit 127 before hello) -> falls back to remote chainFollow.
  const olderSsh = await fakeMachine(
    "older",
    'echo "ama: no command agent follow" >&2; exit 2',
  );
  const noAmaPath = (process.env.PATH ?? "")
    .split(":")
    .filter((p) => p && !existsSync(join(p, "ama")))
    .join(":");
  const missingSsh = ["env", `HOME=${home}`, `PATH=${noAmaPath}`];

  for (const [label, fallbackSsh] of [
    ["older", olderSsh],
    ["missing", missingSsh],
  ] as const) {
    const fPath = join(home, `mf-fallback-${label}.jsonl`);
    await writeFile(fPath, `${l0}\n`);
    const end0 = Buffer.byteLength(l0) + 1;
    const fAgent: Agent = {
      conversation: { agent: "pi", kind: "path", value: fPath },
    };
    const batches: { entries: Entry[]; end: number; check?: string }[] = [];
    let fbStarted = false;
    const fb = machineFollow(
      fAgent,
      fallbackSsh,
      end0,
      (entries, end, check) => {
        if (!entries.length) fbStarted = true;
        else batches.push({ entries, end, check });
      },
    );
    try {
      await until(() => fbStarted);
      const l1 = piPrompt("e1", "e0", `via ${label}`);
      await appendFile(fPath, `${l1}\n`);
      await until(() => batches.length === 1);
      expect(batches[0]?.entries).toMatchObject([
        { kind: "prompt", text: `via ${label}`, at: end0 },
      ]);
      expect(batches[0]?.check).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      fb.stop();
      await fb.ended;
    }
  }

  // 4. SSH failure (255), broken command (exit 1 before hello), and mid-stream drop (255 after hello) -> non-fresh end.
  const sshDown = ["sh", "-c", "exit 255"];
  expect(
    await machineFollow(dummyAgent, sshDown, 0, () => {}).ended,
  ).toMatchObject({
    fresh: false,
  });

  const brokenSsh = await fakeMachine("broken", 'echo "boom" >&2; exit 1');
  expect(
    await machineFollow(dummyAgent, brokenSsh, 0, () => {}).ended,
  ).toMatchObject({
    fresh: false,
  });

  const dropSsh = await fakeMachine(
    "drop",
    'read _line; printf \'{"type":"hello"}\\n\'; exit 255',
  );
  expect(
    await machineFollow(dummyAgent, dropSsh, 0, () => {}).ended,
  ).toMatchObject({
    fresh: false,
  });

  // 5. Unreadable agent (no conversation) delegates without spawning ama.
  const noTranscript = machineFollow({}, brokenSsh, 0, () => {});
  expect(await noTranscript.ended).toEqual({
    reason: "no transcript",
    fresh: true,
  });
});
