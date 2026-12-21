import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPromptHistory } from "./history.ts";

let home: string;
// Stands in for ["ssh", …, "host"]: a machine whose home is `home`.
let machine: string[];

const lines = (...records: object[]) =>
  records.map((r) => `${JSON.stringify(r)}\n`).join("");
const at = (minute: number) => Date.UTC(2026, 10, 10, 10, minute);
const iso = (minute: number) => new Date(at(minute)).toISOString();
const THREAD = "01a1c246-6344-70d2-85ca-21b8b374222f";

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  machine = ["env", `HOME=${home}`];
  const write = (path: string, text: string) =>
    Bun.write(join(home, path), text);
  await write(
    ".claude/history.jsonl",
    lines(
      { display: "same text", timestamp: at(1), project: "/p/app" },
      {
        display: "Read [Pasted text #1 +2 lines] and [Pasted text #2]",
        pastedContents: {
          "1": { id: 1, type: "text", content: "a\nb" },
          "2": { id: 2, type: "text", contentHash: "c0ffee" },
        },
        timestamp: at(2),
        project: "/p/app/worktree",
      },
      // Claude deleted the paste from its cache, so the mark stays.
      {
        display: "Old [Pasted text #1 +9 lines]",
        pastedContents: { "1": { id: 1, contentHash: "gone" } },
        timestamp: at(3),
        project: "/p/app",
      },
      { display: "In a sibling folder", timestamp: at(4), project: "/p/app2" },
    ),
  );
  await write(".claude/paste-cache/c0ffee.txt", "cached\npaste\n");
  await write(
    ".codex/history.jsonl",
    lines(
      { session_id: THREAD, ts: at(5) / 1000, text: "same text" },
      { session_id: "unknown", ts: at(6) / 1000, text: "No rollout left" },
    ),
  );
  await write(
    `.codex/sessions/2026/11/10/rollout-2026-11-10T11-00-00-${THREAD}.jsonl`,
    lines({ type: "session_meta", payload: { id: THREAD, cwd: "/p/app" } }),
  );
  await write(
    ".pi/agent/sessions/--p-app--/2026-11-10T10-07-00-000Z_x.jsonl",
    lines(
      { type: "session", version: 3, id: "x", cwd: "/p/app" },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: iso(7),
        message: { role: "user", content: [{ type: "text", text: "From Pi" }] },
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: iso(7),
        message: { role: "assistant", content: [{ type: "text", text: "Hi" }] },
      },
    ),
  );
  await write(
    ".grok/sessions/%2Fp%2Fapp/s1/updates.jsonl",
    lines({
      timestamp: at(8) / 1000,
      params: {
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "From Grok" },
        },
      },
    }),
  );
});

afterAll(() => rm(home, { recursive: true }));

test("readPromptHistory lists the prompts of every harness in a folder and below it, newest first, each text once", async () => {
  const prompts = await readPromptHistory("/p/app", machine);
  expect(prompts.map((p) => [p.text, p.harness, p.folder])).toEqual([
    ["From Grok", "grok", "/p/app"],
    ["From Pi", "pi", "/p/app"],
    ["same text", "codex", "/p/app"],
    ["Old [Pasted text #1 +9 lines]", "claude", "/p/app"],
    ["Read a\nb and cached\npaste", "claude", "/p/app/worktree"],
  ]);
  expect(prompts[0]?.time).toBe(at(8));
});

test("readPromptHistory with no folder lists every folder, also prompts whose folder is unknown", async () => {
  const prompts = await readPromptHistory(null, machine);
  expect(prompts.map((p) => [p.text, p.folder])).toEqual([
    ["From Grok", "/p/app"],
    ["From Pi", "/p/app"],
    ["No rollout left", null],
    ["same text", "/p/app"],
    ["In a sibling folder", "/p/app2"],
    ["Old [Pasted text #1 +9 lines]", "/p/app"],
    ["Read a\nb and cached\npaste", "/p/app/worktree"],
  ]);
});

test("readPromptHistory finds nothing on a machine without any harness", async () => {
  const empty = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  expect(await readPromptHistory(null, ["env", `HOME=${empty}`])).toEqual([]);
  await rm(empty, { recursive: true });
});

test("readPromptHistory reads the prompts of runner agents from their transcripts, in their config folders", async () => {
  const id = "45454545-4545-4545-8545-454545454545";
  const thread = "01a1c246-6344-70d2-85ca-454545454545";
  const write = (path: string, text: string) =>
    Bun.write(join(home, path), text);
  await write(
    `claude-work/projects/-p-runner/${id}.jsonl`,
    lines(
      {
        type: "user",
        timestamp: iso(9),
        message: { role: "user", content: "From a runner's Claude" },
      },
      // A tool result is a user line too, but no prompt.
      {
        type: "user",
        timestamp: iso(9),
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "output" },
          ],
        },
      },
      // Codex's terminal history holds this text too, at minute 5.
      {
        type: "user",
        timestamp: iso(0),
        message: { role: "user", content: "same text" },
      },
    ),
  );
  const prompt = (minute: number, message: string) => ({
    timestamp: iso(minute),
    type: "event_msg",
    payload: { type: "user_message", message },
  });
  await write(
    `codex-work/sessions/2026/11/10/rollout-2026-11-10T11-00-00-${thread}.jsonl`,
    lines(prompt(10, "From a runner's Codex")),
  );
  // A rewind's rollout holds only the lines after it.
  await write(
    `codex-work/sessions/2026/11/10/rollout-2026-11-10T11-30-00-${thread}_01a1c246-6344-70d2-85ca-000000000001.jsonl`,
    lines(prompt(11, "After the rewind")),
  );
  const session = "bc56e7fb-2640-48be-b17f-454545454545";
  await write(
    `gemini-work/antigravity-cli/brain/${session}/.system_generated/logs/transcript_full.jsonl`,
    lines(
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: iso(12),
        content:
          "<USER_REQUEST>\nFrom a runner's Antigravity\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe time.\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: iso(12),
        content: "A reply, no prompt",
      },
    ),
  );
  const runner = (agent: string, value: string, folder: string) => ({
    conversation: {
      agent,
      kind: "id",
      value,
      configDir: join(home, folder),
    },
    cwd: "/p/runner",
  });
  const prompts = await readPromptHistory("/p/runner", machine, undefined, [
    runner("claude", id, "claude-work"),
    runner("codex", thread, "codex-work"),
    runner("antigravity", session, "gemini-work"),
    // An agent without a conversation yet reads nothing.
    { conversation: null, cwd: "/p/runner" },
  ]);
  expect(prompts.map((p) => [p.text, p.harness, p.time])).toEqual([
    ["From a runner's Antigravity", "antigravity", at(12)],
    ["After the rewind", "codex", at(11)],
    ["From a runner's Codex", "codex", at(10)],
    ["From a runner's Claude", "claude", at(9)],
    ["same text", "claude", at(0)],
  ]);
  const all = await readPromptHistory(null, machine, undefined, [
    runner("claude", id, "claude-work"),
  ]);
  // The text that both hold lists once, at its newest time.
  expect(all.filter((p) => p.text === "same text")).toEqual([
    { text: "same text", time: at(5), harness: "codex", folder: "/p/app" },
  ]);

  // Without rg on PATH, the grep fallback reads the same runner prompts.
  const noRgPath = (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir && !existsSync(join(dir, "rg")))
    .join(":");
  const withoutRg = ["env", `HOME=${home}`, `PATH=${noRgPath}`];
  const fallback = await readPromptHistory("/p/runner", withoutRg, undefined, [
    runner("claude", id, "claude-work"),
    runner("codex", thread, "codex-work"),
    runner("antigravity", session, "gemini-work"),
  ]);
  expect(fallback.map((p) => [p.text, p.harness, p.time])).toEqual([
    ["From a runner's Antigravity", "antigravity", at(12)],
    ["After the rewind", "codex", at(11)],
    ["From a runner's Codex", "codex", at(10)],
    ["From a runner's Claude", "claude", at(9)],
    ["same text", "claude", at(0)],
  ]);
});

test("readPromptHistory caches closed runners by cacheKey, skips runners outside folder, and reads open runners live", async () => {
  const closedId = "56565656-5656-4656-8656-565656565656";
  const openId = "67676767-6767-4767-8767-676767676767";
  const otherId = "78787878-7878-4878-8878-787878787878";
  const closedFile = join(
    home,
    `cache-work/projects/-p-cache/${closedId}.jsonl`,
  );
  const openFile = join(home, `cache-work/projects/-p-cache/${openId}.jsonl`);
  const otherFile = join(home, `cache-work/projects/-p-other/${otherId}.jsonl`);
  const userLine = (minute: number, content: string) =>
    lines({
      type: "user",
      timestamp: iso(minute),
      message: { role: "user", content },
    });
  await Bun.write(closedFile, userLine(1, "Closed prompt"));
  await Bun.write(openFile, userLine(2, "Open prompt 1"));
  await Bun.write(otherFile, userLine(3, "Other folder prompt"));

  const runners = [
    {
      conversation: {
        agent: "claude",
        kind: "id",
        value: closedId,
        configDir: join(home, "cache-work"),
      },
      cwd: "/p/cache",
      cacheKey: "local\0closed-1",
    },
    {
      conversation: {
        agent: "claude",
        kind: "id",
        value: openId,
        configDir: join(home, "cache-work"),
      },
      cwd: "/p/cache",
    },
    {
      conversation: {
        agent: "claude",
        kind: "id",
        value: otherId,
        configDir: join(home, "cache-work"),
      },
      cwd: "/p/other",
      cacheKey: "local\0other-1",
    },
  ];
  const cache = new Map();

  const first = await readPromptHistory(
    "/p/cache",
    machine,
    undefined,
    runners,
    cache,
  );
  expect(first.map((p) => p.text)).toEqual(["Open prompt 1", "Closed prompt"]);
  // Only the runner inside /p/cache was scanned and cached; /p/other was skipped.
  expect(cache.has("local\0closed-1")).toBe(true);
  expect(cache.has("local\0other-1")).toBe(false);

  // Deleting the closed transcript still returns its cached prompt, while a
  // new prompt appended to the open runner shows up immediately.
  await rm(closedFile);
  await Bun.write(
    openFile,
    userLine(2, "Open prompt 1") + userLine(4, "Open prompt 2"),
  );
  const second = await readPromptHistory(
    "/p/cache",
    machine,
    undefined,
    runners,
    cache,
  );
  expect(second.map((p) => p.text)).toEqual([
    "Open prompt 2",
    "Open prompt 1",
    "Closed prompt",
  ]);

  // A runner whose conversation is an explicit file path (such as Pi) matches
  // even when that file sits outside the runner's configDir.
  const piFile = join(home, "elsewhere/session.jsonl");
  await Bun.write(
    piFile,
    lines(
      { type: "session", version: 3, id: "p1", cwd: "/p/pi" },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: iso(5),
        message: {
          role: "user",
          content: [{ type: "text", text: "Pi path prompt" }],
        },
      },
    ),
  );
  const piPrompts = await readPromptHistory("/p/pi", machine, undefined, [
    {
      conversation: {
        agent: "pi",
        kind: "path",
        value: piFile,
        configDir: join(home, "other-pi-config"),
      },
      cwd: "/p/pi",
    },
  ]);
  expect(piPrompts.map((p) => [p.text, p.harness])).toEqual([
    ["Pi path prompt", "pi"],
  ]);
});
