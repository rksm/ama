// The messages to Robert on a made-up routine. The send is a stand-in:
// no test reaches Telegram.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../server/config.ts";
import type { RichText } from "../../view/rich-text.ts";
import type { LogEntry, RoutineRun } from "../../view/routines.ts";
import { routineCommand } from "./commands.ts";
import { createRoutine } from "./files.ts";
import { git } from "./git.ts";
import {
  addJournal,
  journalOf,
  machinePost,
  type Post,
  Refused,
  sendDigest,
  tellRobert,
} from "./messages.ts";
import { outboxDir, readOutbox } from "./outbox.ts";
import { type RoutineContext, SEAMS } from "./seams.ts";
import { LOG, readLines, routinesStateDir, writeRun } from "./store.ts";
import { type Machine, routineContext, tickRoutine } from "./tick.ts";

let dir = "";
let m: Machine;
let ctx: RoutineContext;
/** The texts that went out, and the messages with their spans. */
let sent: string[] = [];
let messages: RichText[] = [];
const DASHBOARD = "https://storm.example.ts.net:8443";
const post = (settings: Partial<Post["settings"]> = {}): Post => ({
  settings: { ...DEFAULT_CONFIG.routines, dashboard: DASHBOARD, ...settings },
  send: async (message) => {
    sent.push(message.text);
    messages.push(message);
  },
});
const LIMITS =
  "budget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 0.5\nrun:\n  max-minutes: 5";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-messages-"));
  const env = {
    ...process.env,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_ROUTINES_DIR: join(dir, "repo"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
    AMA_CONFIG: join(dir, "config.yaml"),
  };
  m = { session: env.AMA_SESSION, repo: env.AMA_ROUTINES_DIR, env };
  // A snapshot without prices of its own, not this machine's: the tick's
  // limits let the triage ask.
  await mkdir(join(dir, "run"));
  await writeFile(
    join(dir, "run", "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
  ctx = routineContext(m, "bike-watch");
  sent = [];
  messages = [];
  await createRoutine(m.repo, "bike-watch", m.env);
  await setTell("tell: now");
  expect(await routineCommand(["resume", "bike-watch"], m.env)).toBe(0);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes the routine's settings and commits the folder, which the tick reads as of its last commit (P27). */
async function setTell(tell: string) {
  await writeFile(
    join(ctx.folder, "ROUTINE.md"),
    `---\n${tell}\n${LIMITS}\n---\nWatch for the bike.\n`,
  );
  await commit();
}
async function commit() {
  await git(m.repo, ["add", "-A"], m.env);
  await git(m.repo, ["commit", "--quiet", "-m", "settings"], m.env);
}

const told = async () =>
  (await readLines<LogEntry>(ctx.state, LOG)).flatMap((e) =>
    e.kind === "told" ? [`${e.why} ${e.delivery}: ${e.text}`] : [],
  );

test("a machine without a bot puts the message into the log book as not sent", async () => {
  const none = machinePost(m.session, m.env);
  expect(none.send).toBeNull();
  await tellRobert(ctx, { why: "urgent", text: "proxy down", run: null }, none);
  expect(await told()).toEqual(["urgent not-sent: proxy down"]);
});

test("a message carries the link to its routine, and a question the link to its run", async () => {
  await tellRobert(
    ctx,
    { why: "urgent", text: "bike-watch: Cube", run: null },
    post(),
  );
  await tellRobert(
    ctx,
    { why: "needs-you", text: "may I buy it?", run: 4 },
    post(),
  );
  const machine = encodeURIComponent(hostname());
  expect(sent).toEqual([
    `bike-watch: Cube\n${DASHBOARD}/routines/${machine}/bike-watch`,
    `may I buy it?\n${DASHBOARD}/agents/${machine}/bike-watch-r4`,
  ]);
  expect(await told()).toEqual([
    "urgent sent: bike-watch: Cube",
    "needs-you sent: may I buy it?",
  ]);
  // Telegram's limit counts UTF-16 units, the link included.
  await tellRobert(
    ctx,
    { why: "urgent", text: "🚲".repeat(3000), run: null },
    post(),
  );
  const long = sent.at(-1) ?? "";
  expect(long.length).toBeLessThanOrEqual(4096);
  expect(long).toEndWith(`🚲…\n${DASHBOARD}/routines/${machine}/bike-watch`);
});

test("a run's tell is Markdown and goes as spans; an urgent title stays as typed", async () => {
  const link = `${DASHBOARD}/routines/${encodeURIComponent(hostname())}/bike-watch`;
  await tellRobert(
    ctx,
    {
      why: "tell",
      text: "# PRs\n- [Fix](https://x.org/1) by **Zach**",
      run: 1,
    },
    post(),
  );
  await tellRobert(ctx, { why: "tell", text: "found **one**", run: 1 }, post());
  await tellRobert(
    ctx,
    { why: "urgent", text: "bike-watch: **down**", run: null },
    post(),
  );
  // A heading at the start keeps a line of its own after the routine's name.
  expect(messages).toEqual([
    {
      text: `bike-watch:\nPRs\n- Fix by Zach\n${link}`,
      spans: [
        { type: "bold", offset: 12, length: 3 },
        { type: "text_link", offset: 18, length: 3, url: "https://x.org/1" },
        { type: "bold", offset: 25, length: 4 },
      ],
    },
    {
      text: `bike-watch: found one\n${link}`,
      spans: [{ type: "bold", offset: 18, length: 3 }],
    },
    { text: `bike-watch: **down**\n${link}`, spans: [] },
  ]);
  // The log book keeps the text as the run wrote it.
  expect(await told()).toContain("tell sent: found **one**");
  // The cut at Telegram's limit leaves no span past the text.
  await tellRobert(
    ctx,
    { why: "tell", text: `**${"a".repeat(5000)}** [b](https://b.org)`, run: 1 },
    post(),
  );
  const long = messages.at(-1) ?? { text: "", spans: [] };
  expect(long.text.length).toBeLessThanOrEqual(4096);
  expect(long.spans).toEqual([
    { type: "bold", offset: 12, length: long.text.indexOf("…") - 12 },
  ]);
});

test("a message that Telegram refuses for its spans goes once more as plain text", async () => {
  const calls: RichText[] = [];
  const refusing = (error: Error): Post => ({
    ...post({ dashboard: null }),
    send: async (message) => {
      calls.push(message);
      if (message.spans.length > 0) throw error;
    },
  });
  const refused = new Refused("Telegram answered 400: can't parse entities");
  await tellRobert(
    ctx,
    { why: "tell", text: "**one** [PR](https://x.org/1)", run: 1 },
    refusing(refused),
  );
  // The plain text keeps each link's address.
  expect(calls).toEqual([
    {
      text: "bike-watch: one PR",
      spans: [
        { type: "bold", offset: 12, length: 3 },
        { type: "text_link", offset: 16, length: 2, url: "https://x.org/1" },
      ],
    },
    { text: "bike-watch: one PR (https://x.org/1)", spans: [] },
  ]);
  // Another error does not send again: a timeout may have reached Telegram.
  await tellRobert(
    ctx,
    { why: "tell", text: "**two**", run: 1 },
    refusing(new Error("no answer from Telegram: timeout")),
  );
  expect(calls).toHaveLength(3);
  // When the plain text fails too, its error counts.
  const always: Post = {
    ...post({ dashboard: null }),
    send: async (message) => {
      calls.push(message);
      throw message.spans.length > 0 ? refused : new Error("chat not found");
    },
  };
  await tellRobert(ctx, { why: "tell", text: "**three**", run: 1 }, always);
  expect(calls).toHaveLength(5);
  const log = await readLines<LogEntry>(ctx.state, LOG);
  expect(log.at(-1)).toMatchObject({
    delivery: "failed",
    error: "chat not found",
  });
  expect(await told()).toEqual([
    "tell sent: **one** [PR](https://x.org/1)",
    "tell failed: **two**",
    "tell failed: **three**",
  ]);
});

test("beyond the limit a message waits for the digest, but questions and urgent events come through", async () => {
  const limited = post({ messagesPerDay: 1, dashboard: null });
  await tellRobert(ctx, { why: "tell", text: "found one", run: 1 }, limited);
  await tellRobert(
    ctx,
    { why: "failed", text: "run 2 failed", run: 2 },
    limited,
  );
  await tellRobert(
    ctx,
    { why: "urgent", text: "stolen again", run: null },
    limited,
  );
  await tellRobert(
    ctx,
    { why: "change", text: "asks to change trigger", run: 3 },
    limited,
  );
  expect(sent).toEqual([
    "bike-watch: found one",
    "stolen again",
    "asks to change trigger",
  ]);
  expect(await told()).toContain("failed digest: run 2 failed");
});

test("a run's tell tells once per key, and follows tell: digest", async () => {
  const message = {
    why: "tell" as const,
    text: "found one",
    run: 1,
    key: "ad-77",
  };
  await tellRobert(ctx, message, post());
  await tellRobert(ctx, { ...message, run: 2 }, post());
  expect(sent).toHaveLength(1);
  await setTell("tell: digest 18:00");
  await tellRobert(ctx, { ...message, key: "ad-78" }, post());
  expect(sent).toHaveLength(1);
  expect(await told()).toContain("tell digest: found one");
});

test("a send that a crash cut is unknown, and ama never sends it again; a failed send stays failed", async () => {
  const journal = join(routinesStateDir(m.session, m.env), ".messages");
  await mkdir(journal, { recursive: true });
  await appendFile(
    join(journal, "journal.jsonl"),
    `${JSON.stringify({ id: "x", at: 1, routine: "bike-watch", why: "broken", text: "it broke", run: null, key: null, to: "chat" })}\n`,
  );
  const failing: Post = {
    ...post(),
    send: async () => {
      throw new Error("Telegram answered 401: Unauthorized");
    },
  };
  await tellRobert(
    ctx,
    { why: "works", text: "works again", run: null },
    failing,
  );
  await tellRobert(ctx, { why: "urgent", text: "down", run: null }, post());
  expect(await told()).toEqual([
    "broken unknown: it broke",
    "works failed: works again",
    "urgent sent: down",
  ]);
  expect(sent).toHaveLength(1);
  const log = await readLines<LogEntry>(ctx.state, LOG);
  expect(log.find((e) => e.kind === "told" && e.why === "works")).toMatchObject(
    {
      error: "Telegram answered 401: Unauthorized",
    },
  );
});

test("the digest: once a day at its time, with what each routine did, what waits, the cost, and the held messages", async () => {
  await setTell("tell: digest 18:00");
  const at = (h: number) => new Date(2026, 11, 6, h).getTime();
  const run = (
    n: number,
    verdict: RoutineRun["verdict"],
    line: string,
  ): RoutineRun => ({
    n,
    agent: `bike-watch-r${n}`,
    events: [],
    planned: at(9),
    checked: at(9),
    startedAt: at(9),
    workSince: at(9),
    endedAt: verdict === "needs-you" ? null : at(10),
    commitError: null,
    verdict,
    line,
    dollars: n === 1 ? 0.25 : null,
    resumes: 0,
    reminded: null,
    askedSeq: null,
    commit: null,
    forgotten: null,
  });
  await writeRun(ctx.state, run(1, "done", "Cube at 450 € on Kleinanzeigen"));
  await writeRun(ctx.state, run(2, "quiet", ""));
  await tellRobert(
    ctx,
    { why: "tell", text: "found **one**", run: 1 },
    post(),
    at(10),
  );

  const failing: Post = {
    ...post(),
    send: async () => {
      throw new Error("Telegram answered 502: Bad Gateway");
    },
  };
  await tellRobert(
    ctx,
    { why: "works", text: "works again", run: null },
    failing,
    at(11),
  );

  await sendDigest(m, post(), at(17));
  expect(sent).toEqual([]);
  // A digest that fails goes once a day, and the next one covers its time.
  await sendDigest(m, failing, at(18));
  await sendDigest(m, post(), at(20));
  expect(sent).toEqual([]);
  await sendDigest(m, post(), at(18 + 24));
  expect(sent).toEqual([
    [
      `Routines on ${hostname()}, since 2026-12-05 18:00`,
      "Cost: $0.25, and 1 run without a cost yet",
      "bike-watch: 2 runs (1 done, 1 quiet)",
      "- done: Cube at 450 € on Kleinanzeigen",
      "- found one",
      "- works again (could not go out then)",
      `${DASHBOARD}/routines/log`,
    ].join("\n"),
  ]);
  // A held message's spans move to its place in the digest.
  expect(messages[0]?.spans).toEqual([
    {
      type: "bold",
      offset: (sent[0] ?? "").indexOf("- found one") + 8,
      length: 3,
    },
  ]);
  await sendDigest(m, post(), at(20 + 24));
  expect(sent).toHaveLength(1);
});

test("the digest goes at a routine's digest time in its tz", async () => {
  const before = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    // 16:00 in Tokyo is 08:00 in Berlin in December.
    await setTell("tell: digest 16:00\ntz: Asia/Tokyo");
    const at = (iso: string) => Date.parse(iso);
    await tellRobert(
      ctx,
      { why: "tell", text: "found one", run: 1 },
      post(),
      at("2026-12-08T05:00:00Z"),
    );
    await sendDigest(m, post(), at("2026-12-08T06:59:00Z"));
    expect(sent).toEqual([]);
    await sendDigest(m, post(), at("2026-12-08T07:00:00Z"));
    expect(sent).toHaveLength(1);
    // On 2027-03-28, 18:00 in New York falls on none of Berlin's 23 hours,
    // and the digest waits for the next day, not for 18:00 in Berlin.
    await setTell("tell: digest 18:00\ntz: America/New_York");
    await tellRobert(
      ctx,
      { why: "tell", text: "found another", run: 2 },
      post(),
      at("2027-03-28T05:00:00Z"),
    );
    await sendDigest(m, post(), at("2027-03-28T21:00:00Z"));
    expect(sent).toHaveLength(1);
    await sendDigest(m, post(), at("2027-03-28T22:00:00Z"));
    expect(sent).toHaveLength(2);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("the tick tells an urgent event at once, before the triage, and once also when the next tick sees it again", async () => {
  await setTell(
    "every: 5m\ntrigger:\n  triage:\n    ask: Is it my bike?\n    wake-on: [mine]",
  );
  await writeFile(
    join(ctx.folder, "trigger"),
    `#!/bin/sh\necho '{"id":"p1","title":"Proxy down","urgent":true}'\n`,
  );
  await chmod(join(ctx.folder, "trigger"), 0o755);
  await commit();
  const order: string[] = [];
  const seams = {
    ...SEAMS,
    async triage() {
      order.push("triage");
      return "none";
    },
    async tell(c: RoutineContext, message: Parameters<typeof tellRobert>[1]) {
      order.push(`tell ${message.text}`);
      await tellRobert(c, message, post({ dashboard: null }));
    },
  };
  await tickRoutine(m, "bike-watch", seams);
  expect(order).toEqual(["tell bike-watch: Proxy down", "triage"]);
  // A question that the tick takes again from the outbox after a crash
  // tells once; the same question asked anew tells again.
  const question = { why: "needs-you" as const, text: "mine?", run: 1 };
  const plain = post({ dashboard: null });
  await tellRobert(ctx, { ...question, key: "needs-you r1 100" }, plain);
  await tellRobert(ctx, { ...question, key: "needs-you r1 100" }, plain);
  await tellRobert(ctx, { ...question, key: "needs-you r1 200" }, plain);
  expect(sent).toEqual(["bike-watch: Proxy down", "mine?", "mine?"]);
  // As after a crash before the seen-list took the event.
  await rm(join(ctx.state, "seen"), { force: true });
  await rm(join(ctx.state, "routine.json"));
  expect(await routineCommand(["resume", "bike-watch"], m.env)).toBe(0);
  await tickRoutine(m, "bike-watch", seams);
  expect(order.filter((o) => o.startsWith("tell"))).toHaveLength(2);
  expect(sent).toEqual(["bike-watch: Proxy down", "mine?", "mine?"]);
});

test("ama routine tell leaves the message in the run's outbox, and refuses a bad key", async () => {
  // A login profile, as agent-1's, sets AMA_SESSION to another session:
  // the outbox comes from the runner's AMA_ROUTINE_OUTBOX alone.
  const env = {
    ...m.env,
    AMA_SESSION: "agent-1",
    AMA_AGENT: "bike-watch-r3",
    AMA_ROUTINE_OUTBOX: outboxDir(ctx.state, 3),
  };
  expect(await routineCommand(["tell", "a", "b"], { ...m.env })).toBe(1);
  expect(
    await routineCommand(["tell", "ad-4711", "Maybe", "your", "bike"], env),
  ).toBe(0);
  expect(await routineCommand(["tell", "ad 4711", "Maybe"], env)).toBe(2);
  expect(await routineCommand(["tell", "ad-4712"], env)).toBe(2);
  // A sandboxed run's commands see no AMA_ROUTINES_DIR, which a test
  // session's repo needs.
  expect(
    await routineCommand(["tell", "ad-4713", "Seen"], {
      ...env,
      AMA_ROUTINES_DIR: undefined,
      AMA_SESSION: "ama-test-1-1",
    }),
  ).toBe(0);
  const { requests } = await readOutbox(outboxDir(ctx.state, 3));
  // Two requests of one millisecond come in either order.
  expect(requests).toHaveLength(2);
  expect(requests.map((r) => r.request)).toEqual(
    expect.arrayContaining([
      {
        kind: "tell",
        at: expect.any(Number),
        key: "ad-4711",
        text: "Maybe your bike",
      },
      { kind: "tell", at: expect.any(Number), key: "ad-4713", text: "Seen" },
    ]),
  );
});

test("a move carries the journal's lines: what the digest told goes into no digest again, and the rest goes to the end of the target's", async () => {
  await setTell("tell: digest 18:00");
  const at = (h: number) => new Date(2026, 11, 6, h).getTime();
  const tell = (text: string, h: number) =>
    tellRobert(ctx, { why: "tell", text, run: null }, post(), at(h));
  await tell("told", 10);
  await sendDigest(m, post(), at(18));
  expect(sent).toHaveLength(1);
  await tell("held", 19);
  const moved = await journalOf(m.session, m.env, { name: "bike-watch" });
  expect(moved.map((l) => ("to" in l ? `${l.to} ${l.text}` : l))).toEqual([
    "none told",
    "digest held",
  ]);

  // The target's journal has a later line of its own, which stays first,
  // and a second call adds nothing.
  const target = `ama-test-${process.pid}-2`;
  const own = {
    id: "own",
    at: at(23),
    to: "none" as const,
    routine: null,
    why: "digest",
    text: "",
    key: null,
    run: null,
  };
  await addJournal(target, m.env, [own]);
  await addJournal(target, m.env, moved);
  await addJournal(target, m.env, moved);
  const lines = await readLines<{ id: string }>(
    join(routinesStateDir(target, m.env), ".messages"),
    "journal.jsonl",
  );
  expect(lines.map((l) => l.id)).toEqual(["own", ...moved.map((l) => l.id)]);
});

test("silent and paused routines send no Telegram messages and are left out of digests", async () => {
  expect(await routineCommand(["silent", "bike-watch"], m.env)).toBe(0);
  await tellRobert(
    ctx,
    { why: "tell", text: "Finished in flight", run: 1, key: "k-silent" },
    post(),
  );
  expect(sent).toEqual([]);
  const log = await readLines<LogEntry>(ctx.state, LOG);
  const entry = log.findLast((e) => e.kind === "told");
  expect(entry).toMatchObject({ kind: "told", delivery: "silenced" });

  // Digest ignores silent and paused routines completely.
  const evening = new Date(2026, 11, 6, 19).getTime();
  await sendDigest(m, post(), evening);
  expect(sent).toEqual([]);

  expect(await routineCommand(["pause", "bike-watch"], m.env)).toBe(0);
  await tellRobert(
    ctx,
    { why: "urgent", text: "Should not send", run: null, key: "k-paused" },
    post(),
  );
  expect(sent).toEqual([]);
});
