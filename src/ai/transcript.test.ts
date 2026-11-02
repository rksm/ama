import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Agent,
  buildExcerpt,
  type Message,
  readTranscript,
} from "./transcript.ts";

const fixtures = join(import.meta.dir, "fixtures");
// Stands in for ["ssh", …, "host"]: a machine whose home is fixtures/home.
const machine = ["env", `HOME=${join(fixtures, "home")}`];

function agent(name: string, kind: string, value: string): Agent {
  return {
    agent: name,
    agent_session: { agent: name, kind, value },
    pane_id: "w1:p1",
    cwd: "/tmp/demo",
    agent_status: "idle",
  };
}

test("claude: real prompts and replies, latest real time", async () => {
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  expect(await readTranscript(claude, machine)).toEqual({
    // Not the synthetic entry at 12:00, not the last line at 10:04:50.
    lastActivity: "2026-10-30T10:05:00.000Z",
    excerpt: [
      "User:\nAdd a dark mode to the settings page.",
      "Agent:\nI'll look at the settings page first.",
      "User:\n/review the theme toggle",
      "Agent:\nThe toggle works. PR: https://github.com/example/app/pull/7",
      "Agent:\nShould I merge it?",
    ].join("\n\n"),
  });
});

test("codex: item_completed events, without injected context", async () => {
  const codex = agent("codex", "id", "22222222-2222-4222-8222-222222222222");
  expect(await readTranscript(codex, machine)).toEqual({
    lastActivity: "2026-10-30T09:02:00.000Z",
    excerpt: [
      "User:\nFix the flaky login test.",
      "Agent:\nI'll run the test first.",
      "Agent:\nThe test waited on a timer. I fixed it, and all tests pass.",
    ].join("\n\n"),
  });
});

test("codex: an archived session in the older event format", async () => {
  const codex = agent("codex", "id", "33333333-3333-4333-8333-333333333333");
  expect(await readTranscript(codex, machine)).toEqual({
    lastActivity: "2026-04-01T08:01:00.000Z",
    excerpt:
      "User:\nUpdate the README.\n\nAgent:\nDone. The README lists the new flags.",
  });
});

test("pi: the active branch only", async () => {
  const pi = agent("pi", "path", join(fixtures, "pi", "session.jsonl"));
  expect(await readTranscript(pi, null)).toEqual({
    lastActivity: "2026-10-29T08:02:30.000Z",
    excerpt: [
      "User:\nPlan the database migration.",
      "Agent:\nHere is a plan in three steps.",
      "User:\nWrite step one.",
      "Agent:\nStep one is written.",
    ].join("\n\n"),
  });
});

test("grok: typed prompts and replies, no times", async () => {
  const grok = agent("grok", "id", "44444444-4444-4444-8444-444444444444");
  expect(await readTranscript(grok, machine)).toEqual({
    lastActivity: null,
    excerpt: [
      "User:\nRename the config flag.",
      "Agent:\nI'll find the flag.",
      "Agent:\nThe flag is renamed.",
    ].join("\n\n"),
  });
});

test("no transcript: unknown agent, no session, or no file", async () => {
  const none = { lastActivity: null, excerpt: null };
  expect(await readTranscript(agent("opencode", "id", "x"), machine)).toEqual(
    none,
  );
  expect(
    await readTranscript({ pane_id: "w1:p2", agent_status: "idle" }, null),
  ).toEqual(none);
  expect(
    await readTranscript(agent("claude", "id", "missing"), machine),
  ).toEqual(none);
  // Quotes keep a hostile session value from running as shell code.
  expect(
    await readTranscript(agent("pi", "path", "x'; echo hi; '"), null),
  ).toEqual(none);
});

test("a failing remote command is an error, not a missing transcript", async () => {
  const claude = agent("claude", "id", "11111111-1111-4111-8111-111111111111");
  await expect(
    readTranscript(claude, ["sh", "-c", "exit 255"]),
  ).rejects.toThrow("(255)");
});

test("excerpt: last three prompts, then the newest replies up to 12k", () => {
  const messages: Message[] = [];
  for (let i = 1; i <= 5; i++) {
    messages.push({ role: "user", text: `prompt ${i}`, time: null });
    for (let j = 1; j <= 3; j++) {
      messages.push({
        role: "assistant",
        text: `${i}.${j} ${"x".repeat(2500)}`,
        time: null,
      });
    }
  }
  const excerpt = buildExcerpt(messages) ?? "";
  expect(excerpt).not.toContain("prompt 2");
  expect(excerpt).toContain("prompt 3");
  expect(excerpt).toContain("prompt 5");
  // 12k minus the prompts leaves room for four replies of 2.5k.
  const replies = excerpt.match(/\d\.\d x/g);
  expect(replies).toEqual(["4.3 x", "5.1 x", "5.2 x", "5.3 x"]);
  expect(excerpt.startsWith("[…]\n\nUser:\nprompt 3")).toBe(true);
});

test("excerpt: clips a long message at both ends", () => {
  const long = `start ${"y".repeat(10_000)} end`;
  const excerpt =
    buildExcerpt([{ role: "assistant", text: long, time: null }]) ?? "";
  expect(excerpt.length).toBeLessThan(3_100);
  expect(excerpt).toStartWith("Agent:\nstart");
  expect(excerpt).toEndWith("end");
  expect(excerpt).toContain("\n[…]\n");
});

test("excerpt: nothing to show", () => {
  expect(buildExcerpt([])).toBeNull();
});
