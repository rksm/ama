import { heapStats } from "bun:jsc";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resetTraffic, trafficCounts } from "../shared/traffic.ts";
import {
  type CacheMiss,
  type Entry,
  rewindRanges,
  viewPrefix,
} from "./entries.ts";
import { branchStartPrefix, branchStartText } from "./marker.ts";
import {
  type Agent,
  follow,
  lineEntries,
  NoAnswer,
  newestPage,
  olderPage,
  parseLines,
  piContextWindow,
  promptsWith,
  summaryItems as readSummaryItems,
  readsTranscript,
  readTaskOutput,
  readTasks,
  runScript,
  shellQuote,
  spanPage,
  transcriptPaths,
} from "./read.ts";
import { emptyFold, foldTurns, readTurnItems } from "./stats.ts";

// The Pi parser turns each line below into one prompt entry. The tests that
// check entries depend on it.

const MB = 1_048_576;
let home: string;
// Stands in for ["ssh", …, "host"]: a machine whose home is `home`.
let machine: string[];

/** Apply the same history walk as the summary client to the reader's bounded tail. */
async function summaryItems(agent: Agent, ssh: string[]) {
  const items = await readSummaryItems(agent, ssh);
  if (!items) return null;
  const ranges = rewindRanges(items.recent);
  return {
    ...items,
    recent: items.recent.filter(
      (i) => !ranges.some((r) => r.after < i.at && i.at < r.at),
    ),
  };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  machine = ["env", `HOME=${home}`];
});
afterAll(() => rm(home, { recursive: true }));

function pi(path: string): Agent {
  return { conversation: { agent: "pi", kind: "path", value: path } };
}

/** A Pi prompt line. Each line's parent is the line before, so no branch changes. */
function piLine(i: number, text: string): string {
  return JSON.stringify({
    type: "message",
    id: `e${i}`,
    parentId: i === 0 ? null : `e${i - 1}`,
    timestamp: "2026-11-02T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

/** Writes the lines, each with its newline, and returns the path and the byte offset of each line. */
async function transcript(name: string, lines: string[], rest = "") {
  const path = resolve(home, name);
  await writeFile(path, lines.map((l) => `${l}\n`).join("") + rest);
  const offsets: number[] = [];
  let at = 0;
  for (const line of lines) {
    offsets.push(at);
    at += Buffer.byteLength(line) + 1;
  }
  return { path, offsets, end: at };
}

/** About 1.8 MB, ending with a line that is still being written. */
function longSession() {
  const lines = Array.from({ length: 3000 }, (_, i) =>
    piLine(i, `prompt ${i} ${"x".repeat(400)}`),
  );
  return transcript("long.jsonl", lines, piLine(3000, "half").slice(0, 40));
}

const text = (e: Entry | undefined) => (e?.kind === "prompt" ? e.text : null);

test("the newest page drops the cut first line and leaves out a partial last line", async () => {
  const { path, offsets, end } = await longSession();
  const page = await newestPage(pi(path), machine);
  // The first window holds the last MB. It cuts the line it starts in.
  const windowStart = end + 40 - MB;
  const first = offsets.findIndex((o) => o > windowStart);
  expect(page?.end).toBe(end);
  expect(page?.before).toBe(offsets[first] ?? -1);
  expect(page?.entries.map((e) => e.at)).toEqual(offsets.slice(first));
  expect(text(page?.entries.at(-1))).toStartWith("prompt 2999 ");
});

test("older pages reach the file's start", async () => {
  const { path, offsets } = await longSession();
  let page = await newestPage(pi(path), machine);
  // As the page does: an older page ends with the newer page's first line
  // again, parsed with the line before it, and replaces its entries.
  const all = new Map((page?.entries ?? []).map((e) => [e.at, e]));
  while (page?.before != null) {
    const { before } = page;
    page = await olderPage(pi(path), machine, before);
    expect(page?.entries.at(-1)?.at).toBe(before);
    for (const e of page?.entries ?? []) all.set(e.at, e);
  }
  expect(page?.before).toBeNull();
  expect([...all.keys()].sort((a, b) => a - b)).toEqual(offsets);
});

test("pages of spans fill a gap from its start and from its end", async () => {
  const { path, offsets } = await longSession();
  // A gap from the conversation's start to about 1.3 MB.
  const gapEnd = offsets[2900] ?? -1;
  // From the conversation's start, a page reads forward and stops full,
  // after its first window of 1 MB.
  const first = await spanPage(pi(path), machine, { after: 0, until: gapEnd });
  expect(first?.before).toBeNull();
  expect(first?.entries[0]?.at).toBe(0);
  const start = first?.end ?? -1;
  expect(start).toBeLessThan(gapEnd);
  expect(offsets).toContain(start);
  // A page back from the gap's end stops at its start, which it names, and
  // ends with the line at the gap's end again.
  const back = await spanPage(pi(path), machine, {
    before: gapEnd,
    from: start,
  });
  expect(back?.before).toBe(start);
  expect(back?.entries.at(-1)?.at).toBe(gapEnd);
  expect(back?.entries.map((e) => e.at)).toEqual(
    offsets.filter((o) => o >= start && o <= gapEnd),
  );
  // A page forward from the gap's start meets the part below, and ends with
  // its first line again.
  const on = await spanPage(pi(path), machine, { after: start, until: gapEnd });
  expect(on?.before).toBe(start);
  expect(on?.end).toBe(gapEnd);
  expect(on?.entries.map((e) => e.at)).toEqual(
    offsets.filter((o) => o >= start && o <= gapEnd),
  );
  expect(
    [...(first?.entries ?? []), ...(on?.entries ?? [])].map((e) => e.at),
  ).toEqual(offsets.filter((o) => o <= gapEnd));
  // Offsets inside a line get nothing.
  const inside = (offsets[1] ?? 0) + 1;
  expect(
    await spanPage(pi(path), machine, { after: inside, until: null }),
  ).toBeNull();
  expect(
    await spanPage(pi(path), machine, { after: 0, until: inside }),
  ).toBeNull();
  expect(
    await spanPage(pi(path), machine, { before: gapEnd, from: inside }),
  ).toBeNull();
});

test("a page forward ends before a line that is still being written", async () => {
  const { path, offsets, end } = await longSession();
  const last = offsets.at(-2) ?? -1;
  const page = await spanPage(pi(path), machine, { after: last, until: null });
  expect(page?.entries.map((e) => e.at)).toEqual(offsets.slice(-2));
  expect(page?.end).toBe(end);
});

test("a line above 1 MB comes as a large entry and loads in full", async () => {
  const big = piLine(1, "y".repeat(2 * MB));
  const { path, offsets } = await transcript("large.jsonl", [
    piLine(0, "before"),
    big,
    piLine(2, "after"),
  ]);
  const page = await newestPage(pi(path), machine);
  expect(page?.before).toBeNull();
  expect(page?.entries.map((e) => e.at)).toEqual(offsets);
  expect(page?.entries.map((e) => e.kind)).toEqual([
    "prompt",
    "large",
    "prompt",
  ]);
  expect(page?.entries[1]).toMatchObject({
    label: "message text",
    bytes: Buffer.byteLength(big),
    time: "2026-11-02T10:00:00.000Z",
  });
  const full = await lineEntries(pi(path), machine, offsets[1] ?? -1);
  expect(text(full?.[0])).toHaveLength(2 * MB);
});

test("a large line that holds no conversation loads as no entries", async () => {
  // Pi keeps an extension's state in `custom` lines, which make no entries.
  const state = JSON.stringify({ type: "custom", data: "z".repeat(2 * MB) });
  const { path, offsets } = await transcript("large-state.jsonl", [
    piLine(0, "before"),
    state,
  ]);
  const page = await newestPage(pi(path), machine);
  expect(page?.entries.map((e) => e.kind)).toEqual(["prompt", "large"]);
  expect(await lineEntries(pi(path), machine, offsets[1] ?? -1)).toEqual([]);
});

test("a line that makes the parser throw makes no entries", async () => {
  // A parser reads fields of the line, so a `null` line makes it throw.
  const { path, offsets } = await transcript("throws.jsonl", [
    piLine(0, "one"),
    "null",
    piLine(2, "three"),
  ]);
  const page = await newestPage(pi(path), machine);
  expect(page?.entries.map((e) => e.at)).toEqual(
    offsets.filter((_, i) => i !== 1),
  );
  expect(await lineEntries(pi(path), machine, offsets[1] ?? -1)).toEqual([]);
});

test("offsets that do not start a line get nothing", async () => {
  const { path, offsets, end } = await transcript("short.jsonl", [
    piLine(0, "one"),
    piLine(1, "two"),
  ]);
  const inside = (offsets[1] ?? 0) + 1;
  expect(await lineEntries(pi(path), machine, inside)).toBeNull();
  expect(await lineEntries(pi(path), machine, end)).toBeNull();
  expect(await olderPage(pi(path), machine, inside)).toBeNull();
  expect(await olderPage(pi(path), machine, end + 1)).toBeNull();
});

test("an agent without a readable transcript gets null", async () => {
  const claude = (value: string): Agent => ({
    conversation: { agent: "claude", kind: "id", value },
  });
  // A file that is not a transcript, though it reads like one.
  const notes = join(home, "notes.txt");
  await writeFile(notes, `${piLine(0, "one")}\n`);
  // The dashboard does not read these agents' transcripts.
  const unread: Agent[] = [
    { conversation: null },
    { conversation: { agent: "vim", kind: "id", value: "x" } },
    pi("relative/session.jsonl"),
    pi(notes),
    claude("../escape"),
  ];
  // These agents have no transcript yet.
  const missing = [pi(join(home, "missing.jsonl")), claude("no-such-session")];
  for (const agent of unread) expect(readsTranscript(agent)).toBe(false);
  for (const agent of missing) expect(readsTranscript(agent)).toBe(true);
  for (const agent of [...unread, ...missing]) {
    expect(await newestPage(agent, machine)).toBeNull();
  }
});

test("a follower says whether its cursor can work again", async () => {
  const { path, offsets } = await transcript("cursor.jsonl", [
    piLine(0, "one"),
    piLine(1, "two"),
  ]);
  const ended = (agent: Agent, ssh: string[], from: number) =>
    follow(agent, ssh, from, () => {}).ended;
  const inside = (offsets[1] ?? 0) + 1;
  expect(await ended(pi(path), machine, inside)).toEqual({
    reason: `byte ${inside} does not start a line`,
    fresh: true,
  });
  expect(await ended(pi(join(home, "gone.jsonl")), machine, 0)).toEqual({
    reason: "no transcript",
    fresh: true,
  });
  // As when SSH drops: ssh ends with 255.
  const dropped = await ended(pi(path), ["sh", "-c", "exit 255"], 0);
  expect(dropped.fresh).toBe(false);
});

test("a transcript that cannot be read is an error, not an empty page", async () => {
  const { path } = await transcript("locked.jsonl", [piLine(0, "one")]);
  await chmod(path, 0o000);
  await expect(newestPage(pi(path), machine)).rejects.toThrow("cannot read");
  const { fresh } = await follow(pi(path), machine, 0, () => {}).ended;
  expect(fresh).toBe(false); // the browser tries again after the retry delay
});

test("a finished script's output is not held until its deadline", async () => {
  // The deadline's timer and the caller's abort listener lived on after
  // the script, and held its output through the race.
  const request = new AbortController().signal;
  const extra = () => {
    Bun.gc(true);
    return heapStats().extraMemorySize;
  };
  const before = extra();
  for (let i = 0; i < 4; i++) {
    const text = await runScript(`head -c ${8 * MB} /dev/zero`, null, request);
    expect(text?.length).toBe(8 * MB);
  }
  // Before the fix, all four outputs stayed: 32 MB.
  expect(extra() - before).toBeLessThan(16 * MB);
});

test("a deadline that the machine slept through gives the command a new one", async () => {
  // The clock jumps a minute ahead, as a Mac's does across a sleep. The
  // deadline then fires a minute late, so the command gets another 300 ms.
  const read = runScript("sleep 0.45; echo done", null, undefined, "x", 300);
  setSystemTime(new Date(Date.now() + 60_000));
  try {
    expect(await read).toBe("done\n");
  } finally {
    setSystemTime();
  }
});

test("a command that hangs while the machine is awake meets its deadline", async () => {
  const read = runScript("sleep 0.45; echo done", null, undefined, "x", 300);
  await expect(read).rejects.toThrow("x took more than 0.3 s");
  await expect(read).rejects.toBeInstanceOf(NoAnswer);
});

test("a machine that SSH cannot reach gives no answer, but a script's own exit code 255 is an error", async () => {
  // ssh ends with 255 when it cannot reach the machine.
  const unreachable = [
    "sh",
    "-c",
    "echo 'ssh: connect to host airy port 22: Connection timed out' >&2; exit 255",
    "ssh",
  ];
  const remote = runScript("echo hi", unreachable, undefined, "x");
  await expect(remote).rejects.toBeInstanceOf(NoAnswer);
  await expect(remote).rejects.toThrow(
    "x failed (255): ssh: connect to host airy port 22: Connection timed out",
  );
  const local = runScript("exit 255", null, undefined, "x");
  await expect(local).rejects.toThrow("x failed (255)");
  await expect(local).rejects.not.toBeInstanceOf(NoAnswer);
});

test("runScript counts sent and received bytes per machine and operation", async () => {
  resetTraffic();
  const script = "printf 'hello'; printf 'err' >&2";
  expect(
    await runScript(script, machine, undefined, "counting a stand-in read"),
  ).toBe("hello");
  expect(
    await runScript("printf 'ok'", null, undefined, "counting a local read"),
  ).toBe("ok");

  const counts = trafficCounts();
  const standIn = counts.find(
    (c) =>
      c.machine === machine.at(-1) &&
      c.operation === "counting a stand-in read",
  );
  expect(standIn).toBeDefined();
  expect(standIn?.calls).toBe(1);
  expect(standIn?.sent).toBe(Buffer.byteLength(script));
  expect(standIn?.received).toBe(8);
  expect(standIn?.ms).toBeGreaterThanOrEqual(0);

  const local = counts.find(
    (c) => c.machine === "local" && c.operation === "counting a local read",
  );
  expect(local).toBeDefined();
  expect(local?.calls).toBe(1);
  expect(local?.sent).toBe(Buffer.byteLength("printf 'ok'"));
  expect(local?.received).toBe(2);
  expect(local?.ms).toBeGreaterThanOrEqual(0);
});

test("finds a Claude transcript by its session ID", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  const dir = join(home, ".claude", "projects", "-tmp-demo");
  await mkdir(dir, { recursive: true });
  const line = JSON.stringify({
    type: "user",
    timestamp: "2026-11-02T10:00:00.000Z",
    message: { role: "user", content: "Add a dark mode." },
  });
  await writeFile(join(dir, `${id}.jsonl`), `${line}\n`);
  const agent: Agent = {
    conversation: { agent: "claude", kind: "id", value: id },
  };
  const page = await newestPage(agent, machine);
  expect(page).toMatchObject({ before: null, end: line.length + 1 });
  expect(text(page?.entries[0])).toBe("Add a dark mode.");
});

test("a runner's agent reads its transcript in its profile's config folder", async () => {
  const id = "45454545-4545-4545-8545-454545454545";
  const thread = "01a1c246-6344-70d2-85ca-454545454545";
  const prompt = (content: string) =>
    `${json({ type: "user", message: { role: "user", content } })}\n`;
  const write = async (path: string, text: string) => {
    await mkdir(join(home, path, ".."), { recursive: true });
    await writeFile(join(home, path), text);
  };
  // The default folder holds another transcript under the same ID.
  await write(`.claude/projects/-tmp-work/${id}.jsonl`, prompt("Default."));
  await write(`claude-work/projects/-tmp-work/${id}.jsonl`, prompt("Work."));
  await write(
    `codex-work/sessions/2026/11/18/rollout-2026-11-18T10-00-00-${thread}.jsonl`,
    `${json({ type: "event_msg", payload: { type: "user_message", message: "Codex at work." } })}\n`,
  );
  const agent = (agent: string, value: string, folder: string): Agent => ({
    conversation: {
      agent,
      kind: "id",
      value,
      configDir: join(home, folder),
    },
  });
  const first = async (a: Agent) =>
    text((await newestPage(a, machine))?.entries[0]);
  expect(await first(agent("claude", id, "claude-work"))).toBe("Work.");
  expect(await first(agent("codex", thread, "codex-work"))).toBe(
    "Codex at work.",
  );
  // Without a config folder, the lookup reads the default one.
  expect(
    await first({ conversation: { agent: "claude", kind: "id", value: id } }),
  ).toBe("Default.");
  // A folder with a quote stays one word in the script.
  await write(`it's/projects/-tmp-work/${id}.jsonl`, prompt("Quoted."));
  expect(await first(agent("claude", id, "it's"))).toBe("Quoted.");
});

test("follow picks up new lines, also a line written in two parts, until stopped", async () => {
  const { path, end } = await transcript("live.jsonl", [piLine(0, "first")]);
  const batches: [string | null, number, number][] = [];
  const follower = follow(pi(path), machine, end, (entries, after) => {
    for (const e of entries) batches.push([text(e), e.at, after]);
  });
  // Bytes, not characters, count.
  const second = piLine(1, "Grüße 🎉");
  await appendFile(path, `${second}\n`);
  await until(() => batches.length === 1);
  const third = piLine(2, "third");
  await appendFile(path, third.slice(0, 50));
  await Bun.sleep(200);
  await appendFile(path, `${third.slice(50)}\n`);
  await until(() => batches.length === 2);
  const thirdAt = end + Buffer.byteLength(second) + 1;
  expect(batches).toEqual([
    ["Grüße 🎉", end, thirdAt],
    ["third", thirdAt, thirdAt + third.length + 1],
  ]);

  follower.stop();
  expect(await follower.ended).toEqual({ reason: "stopped", fresh: false });
  // No tail outlives the follower.
  await until(() => Bun.spawnSync(["pgrep", "-f", path]).exitCode === 1);
});

test("follow keeps the start of a line above 1 MB, written in parts, and the offset after it", async () => {
  const { path, end } = await transcript("live-large.jsonl", [
    piLine(0, "first"),
  ]);
  const batches: { entries: Entry[]; after: number; check?: string }[] = [];
  const follower = follow(pi(path), machine, end, (entries, after, check) => {
    if (entries.length) batches.push({ entries, after, check });
  });
  const big = piLine(1, "y".repeat(3 * MB));
  const part = Math.ceil(big.length / 3);
  for (let i = 0; i < big.length; i += part) {
    await appendFile(path, big.slice(i, i + part));
    await Bun.sleep(100);
  }
  await appendFile(path, "\n");
  await until(() => batches.length === 1);
  const afterAt = end + big.length + 1;
  expect(batches[0]?.after).toBe(afterAt);
  expect(batches[0]?.entries).toMatchObject([
    { kind: "large", at: end, label: "message text", bytes: big.length },
  ]);

  const after = piLine(2, "after");
  await appendFile(path, `${after}\n`);
  await until(() => batches.length === 2);
  expect(batches[1]?.entries.map((e) => [text(e), e.at])).toEqual([
    ["after", afterAt],
  ]);
  follower.stop();
  await follower.ended;

  // The rolling check after a >1 MB line matches a fresh resume at that offset.
  const resumed: string[] = [];
  const checkResume = follow(
    pi(path),
    machine,
    afterAt,
    (_entries, _end, check) => {
      if (check) resumed.push(check);
    },
    undefined,
    3,
    batches[0]?.check,
  );
  await until(() => resumed.length > 0);
  expect(resumed[0]).toBe(batches[0]?.check);
  checkResume.stop();
  await checkResume.ended;
});

test("a Codex child starts after the copy of its parent's history", async () => {
  const fixtures = join(import.meta.dir, "fixtures", "home");
  const child = "77777777-7777-4777-8777-777777777777";
  const agent: Agent = {
    conversation: {
      agent: "codex",
      kind: "id",
      value: "66666666-6666-4666-8666-666666666666",
    },
    subagent: child,
  };
  const fakeHome = ["env", `HOME=${fixtures}`];
  const file = await Bun.file(
    join(
      fixtures,
      `.codex/sessions/2026/10/30/rollout-2026-10-30T11-00-05-${child}.jsonl`,
    ),
  ).text();
  // Lines 1 to 3 are the copy, line 4 marks the child's own part.
  const offsets = [0];
  for (const line of file.split("\n").slice(0, -1)) {
    offsets.push((offsets.at(-1) ?? 0) + Buffer.byteLength(line) + 1);
  }
  const [, copied = -1, , base = -1, task = -1] = offsets;

  const page = await newestPage(agent, fakeHome);
  expect(page?.before).toBeNull();
  expect(page?.entries.map(text)).toEqual([
    "Find the settings page.",
    null, // the reply
  ]);
  expect(page?.entries[0]?.at).toBe(task);
  expect(await olderPage(agent, fakeHome, base)).toMatchObject({
    entries: [],
    before: null,
    end: base,
  });
  expect(await olderPage(agent, fakeHome, copied)).toBeNull();
  expect(await lineEntries(agent, fakeHome, copied)).toBeNull();
  expect((await lineEntries(agent, fakeHome, task))?.map(text)).toEqual([
    "Find the settings page.",
  ]);
  const { reason } = await follow(agent, fakeHome, copied, () => {}).ended;
  expect(reason).toBe(`byte ${copied} does not start a line`);
});

test("a Codex prompt names its cut image line, and loads with it", async () => {
  const id = "01a1aaf7-0276-76c2-ae34-519c9f350b99";
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const timestamp = "2026-11-05T10:00:00.000Z";
  const text = "[Image #1] What is this?";
  // The image line is larger than LINE_BYTES and than the first window, so
  // the prompt is the first line of the newest window.
  const data = "A".repeat(1.5 * MB);
  const imageLine = JSON.stringify({
    timestamp,
    ordinal: 1,
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: '<image name=[Image #1] path="/tmp/a.png">',
        },
        { type: "input_image", image_url: `data:image/png;base64,${data}` },
        { type: "input_text", text: "</image>" },
        { type: "input_text", text },
      ],
    },
  });
  const promptLine = JSON.stringify({
    timestamp,
    ordinal: 2,
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "UserMessage",
        id: "um_1",
        content: [
          { type: "local_image", path: "/tmp/a.png" },
          { type: "text", text },
        ],
      },
    },
  });
  const folder = join(home, ".codex/sessions/2026/11/05");
  await mkdir(folder, { recursive: true });
  const header = json({ type: "session_meta", payload: { id } });
  const imageAt = Buffer.byteLength(header) + 1;
  const imageBytes = Buffer.byteLength(imageLine);
  await writeFile(
    join(folder, `rollout-2026-11-05T10-00-00-${id}.jsonl`),
    `${header}\n${imageLine}\n${promptLine}\n`,
  );
  const prompt = imageAt + imageBytes + 1;

  const page = await newestPage(agent, machine);
  expect(page?.entries).toMatchObject([
    { kind: "large", at: imageAt, bytes: imageBytes },
    {
      kind: "prompt",
      at: prompt,
      text,
      images: [],
      imageLine: { at: imageAt, bytes: imageBytes, count: 1 },
    },
  ]);
  // An older page that ends at the prompt brings the prompt again, as when
  // the prompt starts a page.
  expect((await olderPage(agent, machine, prompt))?.entries).toMatchObject([
    { kind: "large", at: imageAt },
    { kind: "prompt", at: prompt, imageLine: { at: imageAt, count: 1 } },
  ]);
  const loaded = await lineEntries(agent, machine, prompt, undefined, imageAt);
  expect(loaded).toMatchObject([
    { kind: "prompt", at: prompt, text, images: [{ mime: "image/png" }] },
  ]);
  expect(loaded?.[0]).not.toHaveProperty("imageLine");
  // Without the line before, or with another line, the images stay away.
  expect(await lineEntries(agent, machine, prompt)).toMatchObject([
    { images: [] },
  ]);
  expect(await lineEntries(agent, machine, prompt, undefined, 1)).toBeNull();
  expect(
    await lineEntries(agent, machine, prompt, undefined, prompt),
  ).toBeNull();

  // A rewind keeps image offsets unique across the rollout chain too.
  const nextHeader = json({
    type: "session_meta",
    payload: { id, history_base: { thread_id: id, end_byte_offset: imageAt } },
  });
  await writeFile(
    join(folder, `rollout-2026-11-05T10-01-00-${id}_image-branch.jsonl`),
    `${nextHeader}\n${imageLine}\n${promptLine}\n`,
  );
  const nextImage = (page?.end ?? 0) + Buffer.byteLength(nextHeader) + 1;
  const nextPrompt = nextImage + imageBytes + 1;
  expect((await newestPage(agent, machine))?.entries.at(-1)).toMatchObject({
    kind: "prompt",
    at: nextPrompt,
    imageLine: { at: nextImage, count: 1 },
  });
  expect(
    await lineEntries(agent, machine, nextPrompt, undefined, nextImage),
  ).toMatchObject([
    {
      kind: "prompt",
      at: nextPrompt,
      images: [{ mime: "image/png", data: `data:image/png;base64,${data}` }],
    },
  ]);
});

test("a subagent ID that could leave its folder reads nothing", async () => {
  const parent = (subagent: string): Agent => ({
    conversation: { agent: "pi", kind: "path", value: join(home, "x.jsonl") },
    subagent,
  });
  for (const id of ["", "../x", "a.b", "a b", "$(id)", "x".repeat(129)]) {
    expect([id, readsTranscript(parent(id))]).toEqual([id, false]);
    expect(await newestPage(parent(id), machine)).toBeNull();
  }
});

async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

const json = (value: unknown) => JSON.stringify(value);

test("Claude rewinds to a local command, across a window and bookkeeping", async () => {
  const prompt = (uuid: string, parentUuid: string, content: string) =>
    json({
      type: "user",
      uuid,
      parentUuid,
      origin: { kind: "human" },
      message: { content },
    });
  const lines = [
    json({ type: "bookkeeping", data: { uuid: "base" } }),
    json({
      type: "system",
      subtype: "local_command",
      uuid: "base",
      parentUuid: null,
      content: "Model changed",
    }),
    prompt("old", "base", "Dropped task"),
    json({
      type: "assistant",
      uuid: "answer",
      parentUuid: "old",
      message: { content: "Dropped answer" },
    }),
    json({ type: "bookkeeping", padding: "x".repeat(2 * MB) }),
    json({ type: "last-prompt", prompt: "not a conversation line" }),
    prompt("new", "base", "New task"),
  ];
  const { path, offsets, end } = await transcript("claude-rewind.jsonl", lines);
  const agent: Agent = {
    conversation: { agent: "claude", kind: "path", value: path },
  };
  const expected = { kind: "rewind", after: offsets[1], at: offsets[6], n: 0 };
  expect((await newestPage(agent, machine))?.entries).toContainEqual(
    expect.objectContaining(expected),
  );
  expect(
    (await lineEntries(agent, machine, offsets[6] ?? -1))?.[0],
  ).toMatchObject(expected);
  const summary = await summaryItems(agent, machine);
  expect(summary?.first).toMatchObject({
    kind: "prompt",
    text: "Dropped task",
  });
  expect(summary?.recent.filter((i) => i.kind === "reply")).toEqual([]);
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (items) =>
    arrived.push(...items),
  );
  try {
    await appendFile(path, `${prompt("again", "base", "Another task")}\n`);
    await until(() => arrived.length > 0);
    expect(arrived[0]).toMatchObject({
      kind: "rewind",
      after: offsets[1],
      at: end,
    });
  } finally {
    follower.stop();
    await follower.ended;
  }
});

test("Claude prompt 1 restarts the conversation even with an unbroken parent chain", async () => {
  const prompt = (
    uuid: string,
    parentUuid: string | null,
    promptIndex: number,
  ) =>
    json({
      type: "user",
      uuid,
      parentUuid,
      turnPosition: { promptIndex, turnIndex: promptIndex },
      message: { content: uuid },
    });
  const { path, offsets, end } = await transcript("claude-first-prompt.jsonl", [
    json({ type: "file-history-snapshot" }),
    prompt("first", null, 1),
    json({
      type: "assistant",
      uuid: "reply1",
      parentUuid: "first",
      message: { content: "Old reply" },
    }),
    // The original prompt lies outside both the page and summary windows.
    json({ type: "bookkeeping", padding: "x".repeat(9_000_000) }),
    prompt("second", "reply1", 2),
    json({
      type: "assistant",
      uuid: "reply2",
      parentUuid: "second",
      message: { content: "Old reply" },
    }),
    json({
      type: "system",
      subtype: "turn_duration",
      uuid: "duration",
      parentUuid: "reply2",
    }),
    json({ type: "file-history-snapshot" }),
  ]);
  const agent: Agent = {
    conversation: { agent: "claude", kind: "path", value: path },
  };
  expect(
    (await newestPage(agent, machine))?.entries.filter(
      (e) => e.kind === "rewind",
    ),
  ).toEqual([]);
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (items) =>
    arrived.push(...items),
  );
  const expected = {
    kind: "rewind",
    at: end,
    after: (offsets[1] ?? 0) - 1,
    n: 0,
  };
  try {
    await appendFile(path, `${prompt("replacement", "duration", 1)}\n`);
    await until(() => arrived.length > 0);
    expect(arrived[0]).toMatchObject(expected);
    expect((await newestPage(agent, machine))?.entries).toContainEqual(
      expect.objectContaining(expected),
    );
    expect((await lineEntries(agent, machine, end))?.[0]).toMatchObject(
      expected,
    );
    const summary = await summaryItems(agent, machine);
    expect(summary?.first).toMatchObject({ kind: "prompt", text: "first" });
    expect(
      summary?.recent.filter((i) => i.kind === "prompt" || i.kind === "reply"),
    ).toMatchObject([{ kind: "prompt", text: "replacement" }]);
  } finally {
    follower.stop();
    await follower.ended;
  }
});

test("a local command after a Claude rewind stays on the active parent chain", async () => {
  const { path, offsets, end } = await transcript(
    "claude-command-after-rewind.jsonl",
    [
      json({
        type: "system",
        subtype: "local_command",
        uuid: "base",
        parentUuid: null,
      }),
      json({
        type: "user",
        uuid: "first",
        parentUuid: "base",
        turnPosition: { promptIndex: 1 },
        message: { content: "Old task" },
      }),
      json({
        type: "assistant",
        uuid: "reply",
        parentUuid: "first",
        message: { content: "Old reply" },
      }),
      json({
        type: "user",
        uuid: "caveat",
        parentUuid: "base",
        isMeta: true,
        message: {
          content: "<local-command-caveat>Local command</local-command-caveat>",
        },
      }),
      json({
        type: "user",
        uuid: "command",
        parentUuid: "caveat",
        message: { content: "<command-name>/model</command-name>" },
      }),
      json({
        type: "user",
        uuid: "output",
        parentUuid: "command",
        message: {
          content: "<local-command-stdout>Model changed</local-command-stdout>",
        },
      }),
    ],
  );
  const agent: Agent = {
    conversation: { agent: "claude", kind: "path", value: path },
  };
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(
      path,
      `${json({ type: "user", uuid: "new", parentUuid: "output", turnPosition: { promptIndex: 1 }, message: { content: "New task" } })}\n`,
    );
    await until(() => arrived.length > 0);
    // The follower and single-line read must find the chain outside their batch.
    expect(arrived.map((e) => e.kind)).toEqual(["prompt"]);
    expect(
      (await lineEntries(agent, machine, end))?.map((e) => e.kind),
    ).toEqual(["prompt"]);
    const page = await newestPage(agent, machine);
    expect(page?.entries.filter((e) => e.kind === "rewind")).toMatchObject([
      { at: offsets[3], after: offsets[0] },
    ]);
    const ranges = rewindRanges(page?.entries ?? []);
    expect(
      page?.entries
        .filter((e) => ranges.some((r) => r.after < e.at && e.at < r.at))
        .map((e) => e.kind),
    ).toEqual(["prompt", "reply"]);
  } finally {
    follower.stop();
    await follower.ended;
  }
});

test("Claude queued prompts, notifications, compactions, and sidechains are not rewinds", async () => {
  const lines = [
    {
      type: "user",
      uuid: "prompt",
      parentUuid: null,
      turnPosition: { promptIndex: 1, turnIndex: 1 },
      message: { content: "Task" },
    },
    {
      type: "assistant",
      uuid: "reply",
      parentUuid: "prompt",
      message: { content: "Working" },
    },
    {
      type: "attachment",
      uuid: "queued",
      parentUuid: "prompt",
      attachment: {
        type: "queued_command",
        commandMode: "prompt",
        origin: { kind: "human" },
        prompt: "Also this",
      },
    },
    {
      type: "user",
      uuid: "notice1",
      parentUuid: "reply",
      turnPosition: { promptIndex: 1, turnIndex: 1 },
      message: { content: "<task-notification>Done</task-notification>" },
    },
    {
      type: "user",
      uuid: "notice2",
      parentUuid: "reply",
      message: { content: "<task-notification>Done too</task-notification>" },
    },
    {
      type: "user",
      uuid: "side",
      parentUuid: "prompt",
      turnPosition: { promptIndex: 1, turnIndex: 1 },
      isSidechain: true,
      message: { content: "Child task" },
    },
    { type: "user", parentUuid: "prompt", message: { content: "No uuid" } },
    {
      type: "system",
      subtype: "compact_boundary",
      uuid: "compact",
      parentUuid: null,
      logicalParentUuid: "reply",
    },
    {
      type: "user",
      uuid: "summary",
      parentUuid: null,
      isCompactSummary: true,
      turnPosition: { promptIndex: 1, turnIndex: 1 },
      message: { content: "Summary" },
    },
    { type: "file-history-snapshot" },
    {
      type: "user",
      uuid: "next",
      parentUuid: "summary",
      turnPosition: { promptIndex: 2, turnIndex: 2 },
      message: { content: "Continue" },
    },
  ];
  const { path } = await transcript(
    "claude-not-rewinds.jsonl",
    lines.map(json),
  );
  const page = await newestPage(
    { conversation: { agent: "claude", kind: "path", value: path } },
    machine,
  );
  expect(page?.entries.filter((i) => i.kind === "rewind")).toEqual([]);
});

test("Pi resolves an older parent and keeps a branch summary", async () => {
  const lines = [
    piLine(0, "Keep"),
    piLine(1, "Drop"),
    json({
      type: "branch_summary",
      id: "s",
      parentId: "e0",
      summary: "Branch notes",
    }),
  ];
  const { path, offsets } = await transcript("pi-rewind.jsonl", lines);
  expect(
    (await lineEntries(pi(path), machine, offsets[2] ?? -1))?.map(
      (e) => e.kind,
    ),
  ).toEqual(["rewind", "divider"]);
  expect((await newestPage(pi(path), machine))?.entries.at(-2)).toMatchObject({
    kind: "rewind",
    after: 0,
  });
  expect(
    (await summaryItems(pi(path), machine))?.recent
      .filter((e) => e.kind === "prompt")
      .map((e) => e.text),
  ).toEqual(["Keep"]);
});

test("Claude local commands and task notifications can be the first line after a rewind", async () => {
  for (const [name, content] of [
    ["command", "<local-command-caveat>Local command</local-command-caveat>"],
    ["notice", "<task-notification>Finished</task-notification>"],
  ]) {
    const { path, offsets } = await transcript(`claude-${name}.jsonl`, [
      json({
        type: "system",
        subtype: "local_command",
        uuid: "base",
        parentUuid: null,
      }),
      json({
        type: "user",
        uuid: "old",
        parentUuid: "base",
        message: { content: "Dropped" },
      }),
      json({
        type: "assistant",
        uuid: "reply",
        parentUuid: "old",
        message: { content: "Dropped reply" },
      }),
      json({
        type: "user",
        uuid: "branch",
        parentUuid: "base",
        isMeta: true,
        timestamp: "2026-11-05T10:00:00Z",
        message: { content },
      }),
      json({
        type: "user",
        uuid: "new",
        parentUuid: "branch",
        message: { content: "New task" },
      }),
    ]);
    const agent: Agent = {
      conversation: { agent: "claude", kind: "path", value: path },
    };
    expect(
      (await newestPage(agent, machine))?.entries.filter(
        (e) => e.kind === "rewind",
      ),
    ).toMatchObject([
      { at: offsets[3], after: 0, time: "2026-11-05T10:00:00Z" },
    ]);
    expect(
      (await summaryItems(agent, machine))?.recent
        .filter((e) => e.kind === "prompt")
        .map((e) => e.text),
    ).toEqual(["New task"]);
  }
});

test("a Pi return to an abandoned branch restores its entries in the excerpt", async () => {
  const { path } = await transcript("pi-return.jsonl", [
    piLine(0, "A"),
    piLine(1, "B"),
    json({
      type: "message",
      id: "c",
      parentId: null,
      message: { role: "user", content: "C" },
    }),
    json({
      type: "message",
      id: "d",
      parentId: "e1",
      message: { role: "user", content: "D" },
    }),
  ]);
  expect(
    (await summaryItems(pi(path), machine))?.recent
      .filter((e) => e.kind === "prompt")
      .map((e) => e.text),
  ).toEqual(["A", "B", "D"]);
});

test("a rewind on a Pi line without other items uses that line's time", async () => {
  const { path, offsets } = await transcript("pi-empty-rewind.jsonl", [
    piLine(0, "A"),
    piLine(1, "B"),
    json({
      type: "custom",
      id: "c",
      parentId: "e0",
      timestamp: "2026-11-05T10:00:00Z",
    }),
  ]);
  expect((await newestPage(pi(path), machine))?.entries.at(-1)).toEqual({
    kind: "rewind",
    after: 0,
    at: offsets[2] ?? -1,
    n: 0,
    time: "2026-11-05T10:00:00Z",
  });
});

test("a large Claude summary transfers only its head and tail, in one script", async () => {
  const { path, offsets } = await transcript(
    "bounded-summary.jsonl",
    Array.from({ length: 2000 }, (_, i) =>
      json({
        type: "user",
        uuid: `u${i}`,
        parentUuid: i ? `u${i - 1}` : null,
        message: { content: `Prompt ${i} ${"x".repeat(9000)}` },
      }),
    ),
  );
  const wrapper = join(home, "count-summary");
  const calls = join(home, "summary-calls");
  const wire = join(home, "summary-wire");
  await writeFile(
    wrapper,
    `#!/bin/sh\necho call >> ${shellQuote(calls)}\n"$@" | tee -a ${shellQuote(wire)}\n`,
    { mode: 0o700 },
  );
  const items = await summaryItems(
    { conversation: { agent: "claude", kind: "path", value: path } },
    [...machine, wrapper],
  );
  expect(items?.first).toMatchObject({
    kind: "prompt",
    text: expect.stringContaining("Prompt 0 "),
  });
  // Numbering adds up to eight bytes per row in this fixture.
  expect((await stat(wire)).size).toBeLessThanOrEqual(
    8_256_256 + offsets.length * 8,
  );
  expect(await Bun.file(calls).text()).toBe("call\n");
});

test("a Claude summary tail leaves out the records of API requests", async () => {
  const sized = (line: Record<string, unknown>, bytes: number) =>
    json({ ...line, padding: " ".repeat(bytes - json(line).length - 13) });
  // Pairs of 100,000 bytes, so the 8 MB tail starts at a whole request line.
  const lines = [sized({ type: "user", message: { content: "Start" } }, 999)];
  for (let i = 0; i < 90; i++) {
    lines.push(sized({ type: "api-request-blob", sessionId: "s" }, 98_999));
    lines.push(
      sized(
        {
          type: "user",
          uuid: `u${i}`,
          parentUuid: i ? `u${i - 1}` : null,
          message: { content: `Prompt ${i}` },
        },
        999,
      ),
    );
  }
  const { path, offsets, end } = await transcript("api-requests.jsonl", lines);
  expect(end - 8_000_000).toBe(offsets[21] ?? -1); // the 11th request line
  const wire = join(home, "api-requests-wire");
  const wrapper = join(home, "tee-api-requests");
  await writeFile(wrapper, `#!/bin/sh\n"$@" | tee ${shellQuote(wire)}\n`, {
    mode: 0o700,
  });
  const items = await readSummaryItems(
    { conversation: { agent: "claude", kind: "path", value: path } },
    [...machine, wrapper],
  );
  // The prompt after the first request line of the tail stays.
  expect(items?.recent.map((i) => i.at)).toEqual(
    offsets.filter((_, n) => n >= 22 && n % 2 === 0),
  );
  // The head's 256 kB, and the tail's prompts without the requests' 8 MB.
  expect((await stat(wire)).size).toBeLessThan(400_000);
});

test.each([
  ["claude", { type: "user", message: { content: "Prompt" } }],
  ["pi", { type: "message", message: { role: "user", content: "Prompt" } }],
  [
    "codex",
    { type: "event_msg", payload: { type: "user_message", message: "Prompt" } },
  ],
  [
    "grok",
    {
      params: {
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Prompt" },
        },
      },
    },
  ],
] as const)(
  "%s summary tail keeps only real line offsets",
  async (format, line) => {
    // At this size, cutting the numbered output to 8 MB cuts through an offset.
    const padded = { ...line, padding: "" };
    padded.padding = " ".repeat(208 - JSON.stringify(padded).length);
    const { path, offsets } = await transcript(
      `tail-${format}.jsonl`,
      Array(format === "codex" || format === "grok" ? 38_490 : 38_327).fill(
        JSON.stringify(padded),
      ),
    );
    const items = await readSummaryItems(
      { conversation: { agent: format, kind: "path", value: path } },
      machine,
    );
    const starts = new Set(offsets);
    expect(items?.recent.length).toBeGreaterThan(0);
    expect(items?.recent.filter((item) => !starts.has(item.at))).toEqual([]);
    expect(items?.recent.at(-1)?.at).toBe(offsets.at(-1));
  },
);

test("Codex reads and follows a three-file chain with stable offsets", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const secondId = "22222222-2222-4222-8222-222222222222";
  const dir = join(home, ".codex/sessions/2026/11/05");
  await mkdir(dir, { recursive: true });
  const meta = (history_base?: unknown) =>
    json({ type: "session_meta", payload: { id, history_base } });
  const message = (message: string) =>
    json({ type: "event_msg", payload: { type: "user_message", message } });
  const root = [meta(), message("Keep"), message("Drop one")];
  const first = await transcript(
    join(dir, `rollout-2026-11-05T00-00-00-${id}.jsonl`),
    root,
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const arrived: Entry[] = [];
  let cursor = first.end;
  const startFollowing = () =>
    follow(agent, machine, cursor, (items, end) => {
      arrived.push(...items);
      cursor = end;
    });
  let follower = startFollowing();
  try {
    const second = await transcript(
      join(dir, `rollout-2026-11-05T00-01-00-${id}_${secondId}.jsonl`),
      [
        meta({ thread_id: id, end_byte_offset: first.offsets[2] }),
        message("Drop two"),
      ],
    );
    follower.stop();
    await follower.ended;
    follower = startFollowing();
    await Promise.race([
      until(() =>
        arrived.some((e) => e.kind === "prompt" && e.text === "Drop two"),
      ),
      follower.ended.then((end) => {
        throw new Error(JSON.stringify(end));
      }),
    ]);
    const third = await transcript(
      join(dir, `rollout-2026-11-05T00-02-00-${id}_33333333.jsonl`),
      [
        meta({ thread_id: secondId, end_byte_offset: second.offsets[1] }),
        message("Newest"),
      ],
    );
    follower.stop();
    await follower.ended;
    follower = startFollowing();
    await until(() =>
      arrived.some((e) => e.kind === "prompt" && e.text === "Newest"),
    );
    const page = await newestPage(agent, machine);
    expect(page?.end).toBe(first.end + second.end + third.end);
    expect(
      page?.entries
        .filter((e) => e.kind === "rewind")
        .map((e) => [e.at, e.after]),
    ).toEqual([
      [first.end, (first.offsets[2] ?? 0) - 1],
      [first.end + second.end, first.end + (second.offsets[1] ?? 0) - 1],
    ]);
    const at = first.end + second.end + (third.offsets[1] ?? 0);
    expect((await lineEntries(agent, machine, at))?.[0]).toMatchObject({
      kind: "prompt",
      text: "Newest",
      at,
    });
    expect(
      (await lineEntries(agent, machine, first.offsets[2] ?? -1))?.[0],
    ).toMatchObject({ kind: "prompt", text: "Drop one" });
    expect(
      (await olderPage(agent, machine, first.end))?.entries
        .filter((e) => e.kind === "prompt")
        .map((e) => e.text),
    ).toEqual(["Keep", "Drop one"]);
    expect(
      (await olderPage(agent, machine, first.end + second.end))?.entries
        .filter((e) => e.kind === "prompt")
        .at(-1),
    ).toMatchObject({ kind: "prompt", text: "Drop two" });
    expect(
      (await summaryItems(agent, machine))?.recent
        .filter((e) => e.kind === "prompt")
        .map((e) => e.text),
    ).toEqual(["Keep", "Newest"]);
    expect(arrived.filter((e) => e.kind === "rewind")).toHaveLength(2);
  } finally {
    follower.stop();
    await follower.ended;
  }
}, 15_000);

test("a Codex fork reads its source thread up to the fork, without a rewind or the source's later turns", async () => {
  const source = "44444444-4444-4444-8444-444444444444";
  const forked = "55555555-5555-4555-8555-555555555555";
  const dir = join(home, ".codex/sessions/2026/11/06");
  await mkdir(dir, { recursive: true });
  const message = (message: string) =>
    json({ type: "event_msg", payload: { type: "user_message", message } });
  const old = await transcript(
    join(dir, `rollout-2026-11-06T00-00-00-${source}.jsonl`),
    [
      json({ type: "session_meta", payload: { id: source } }),
      message("Before the fork"),
      message("The source's later turn"),
    ],
  );
  const fork = await transcript(
    join(dir, `rollout-2026-11-06T00-01-00-${forked}.jsonl`),
    [
      json({
        type: "session_meta",
        payload: {
          id: forked,
          history_base: { thread_id: source, end_byte_offset: old.offsets[2] },
        },
      }),
      message("In the fork"),
    ],
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: forked },
  };
  const page = await newestPage(agent, machine);
  expect(page?.end).toBe((old.offsets[2] ?? 0) + fork.end);
  expect(page?.entries.filter((e) => e.kind === "rewind")).toEqual([]);
  expect(
    page?.entries.filter((e) => e.kind === "prompt").map((e) => e.text),
  ).toEqual(["Before the fork", "In the fork"]);
});

test("a Pi model's window comes from the catalog in Pi's agent folder", async () => {
  const agentDir = join(home, "pi-agent");
  await mkdir(join(agentDir, "sessions", "--tmp--"), { recursive: true });
  const session = join(agentDir, "sessions", "--tmp--", "s.jsonl");
  const window = (model: string) => piContextWindow(session, model, machine);
  expect(await window("openrouter/x/model")).toBeNull(); // no catalog yet
  const catalog = {
    google: { models: [{ id: "gemini", contextWindow: 1_048_576 }] },
    openrouter: {
      models: [
        { id: "x/model", contextWindow: 262_144 },
        { id: "x/odd", contextWindow: "big" },
      ],
    },
  };
  await writeFile(join(agentDir, "models-store.json"), JSON.stringify(catalog));
  expect(await window("openrouter/x/model")).toBe(262_144);
  expect(await window("google/gemini")).toBe(1_048_576);
  // Another provider's model, an unknown one, and a window that is no number.
  expect(await window("google/x/model")).toBeNull();
  expect(await window("openrouter/x/new")).toBeNull();
  expect(await window("openrouter/x/odd")).toBeNull();
});

test("Codex detects a terminal rewind without another SSH call and keeps old offsets", async () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const dir = join(home, ".codex/sessions/2026/11/05");
  await mkdir(dir, { recursive: true });
  const meta = json({ type: "session_meta", payload: { id } });
  const prompt = (message: string) =>
    json({ type: "event_msg", payload: { type: "user_message", message } });
  const original = await transcript(
    join(dir, `rollout-2026-11-05T10-00-00-${id}.jsonl`),
    [meta, prompt("Old")],
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const calls = join(home, "codex-calls");
  const wrapper = join(home, "count-codex");
  await writeFile(
    wrapper,
    `#!/bin/sh\necho call >> ${shellQuote(calls)}\nexec "$@"\n`,
    { mode: 0o700 },
  );
  const ssh = [...machine, wrapper];
  const arrived: Entry[] = [];
  // It looks for a newer file every 0.1 s, not every 3 s.
  let follower = follow(
    agent,
    ssh,
    original.end,
    (items) => arrived.push(...items),
    undefined,
    0.1,
  );
  try {
    await until(
      () =>
        existsSync(calls) &&
        // The transcript's lookup, the seed of the cache's misses, and the stream.
        readFileSync(calls, "utf8").split("\n").length === 4,
    );
    const reset = await transcript(
      join(dir, `rollout-2026-11-05T10-01-00-${id}_bbbbbbbb.jsonl`),
      [meta, prompt("New")],
    );
    const rotated = await follower.ended;
    expect(rotated).toMatchObject({ restart: true, fresh: false });
    expect(arrived).toEqual([]);
    expect(await Bun.file(calls).text()).toBe("call\ncall\ncall\n");
    follower = follow(
      agent,
      ssh,
      original.end,
      (items) => arrived.push(...items),
      rotated.chain,
    );
    await until(() => arrived.some((e) => e.kind === "prompt"));
    expect(arrived[0]).toMatchObject({
      kind: "rewind",
      at: original.end,
      after: -1,
    });
    const before = (await Bun.file(calls).text()).split("\n").length;
    const page = await newestPage(agent, ssh);
    expect((await Bun.file(calls).text()).split("\n").length - before).toBe(2); // One chain script, one window.
    expect(page?.end).toBe(original.end + reset.end);
    expect(
      (await lineEntries(agent, machine, original.offsets[1] ?? -1))?.[0],
    ).toMatchObject({ kind: "prompt", text: "Old" });
    const again = await transcript(
      join(dir, `rollout-2026-11-05T10-02-00-${id}_cccccccc.jsonl`),
      [meta, prompt("Again")],
    );
    expect((await newestPage(agent, machine))?.end).toBe(
      original.end + reset.end + again.end,
    );
    expect(
      (await summaryItems(agent, machine))?.recent
        .filter((i) => i.kind === "prompt")
        .map((i) => i.text),
    ).toEqual(["Again"]);
  } finally {
    follower.stop();
    await follower.ended;
  }
}, 15_000);

test("two Codex rewinds without a turn replace the chain even at the same cursor", async () => {
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const dir = join(home, ".codex/sessions/2026/11/05");
  const meta = (history_base?: unknown) =>
    json({
      type: "session_meta",
      payload: { id, history_base },
      padding: "x".repeat(100),
    });
  const original = await transcript(
    join(dir, `rollout-2026-11-05T11-00-00-${id}.jsonl`),
    [
      meta(),
      json({
        type: "event_msg",
        payload: { type: "user_message", message: "One" },
      }),
      json({
        type: "event_msg",
        payload: { type: "user_message", message: "Two" },
      }),
    ],
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const page = await newestPage(agent, machine);
  const arrived: Entry[] = [];
  let cursor = original.end;
  const receive = (entries: Entry[], end: number) => {
    arrived.push(...entries);
    cursor = end;
  };
  // Each follower looks for a newer file every 0.1 s, not every 3 s.
  let follower = follow(agent, machine, 0, receive, page?.chain, 0.1);
  try {
    await until(() => arrived.length === 2);
    arrived.length = 0;
    // A marker alone must reach the page, without a prompt or a status change.
    await transcript(
      join(dir, `rollout-2026-11-05T11-01-00-${id}_eeeeeeee.jsonl`),
      [meta({ thread_id: id, end_byte_offset: original.offsets[2] })],
    );
    const firstRotation = await follower.ended;
    expect(firstRotation).toMatchObject({ restart: true, fresh: false });
    follower = follow(
      agent,
      machine,
      cursor,
      receive,
      firstRotation.chain,
      0.1,
    );
    await until(() => arrived.length > 0);
    expect(arrived).toMatchObject([
      {
        kind: "rewind",
        at: original.end,
        after: (original.offsets[2] ?? 0) - 1,
      },
    ]);
    const firstCursor = cursor;
    await transcript(
      join(dir, `rollout-2026-11-05T11-02-00-${id}_ffffffff.jsonl`),
      [meta({ thread_id: id, end_byte_offset: original.offsets[1] })],
    );
    const secondRotation = await follower.ended;
    expect(secondRotation).toMatchObject({ restart: true, fresh: false });
    follower = follow(agent, machine, cursor, receive, secondRotation.chain);
    expect(await follower.ended).toMatchObject({ restart: true, fresh: true });
    expect(arrived).toHaveLength(1); // No bytes from the replacement can join the old page.
    const replacement = await newestPage(agent, machine);
    expect(replacement?.end).toBe(firstCursor);
    expect(
      replacement?.entries.filter((e) => e.kind === "rewind"),
    ).toMatchObject([
      { at: original.end, after: (original.offsets[1] ?? 0) - 1 },
    ]);
  } finally {
    follower.stop();
    await follower.ended;
  }
}, 15_000);

test("promptsWith finds the prompts that hold a word, as each format stores it", async () => {
  // Claude and Codex transcripts sit in the home folder, found by their ID.
  const fixture = (name: string) =>
    readFileSync(join(import.meta.dir, "fixtures", name));
  await mkdir(join(home, ".claude/projects/twins"), { recursive: true });
  await writeFile(
    join(home, ".claude/projects/twins/c-twins.jsonl"),
    fixture("claude/conversation.jsonl"),
  );
  const claude: Agent = {
    conversation: { agent: "claude", kind: "id", value: "c-twins" },
  };
  expect(await promptsWith(claude, machine, "retry")).toEqual([
    { at: 1308, text: "Add a retry to the upload client." },
    { at: 15526, text: "Also log each retry." },
  ]);
  // Claude stores a skill command as its name and its arguments.
  expect(await promptsWith(claude, machine, "src/upload.ts")).toEqual([
    { at: 19205, text: "/review src/upload.ts" },
  ]);
  expect(await promptsWith(claude, machine, "nowhere")).toEqual([]);

  // Codex writes each prompt twice, and only its UserMessage item counts.
  await mkdir(join(home, ".codex/sessions/2026/11/05"), { recursive: true });
  await writeFile(
    join(
      home,
      ".codex/sessions/2026/11/05/rollout-2026-11-05T10-00-00-x-twins.jsonl",
    ),
    fixture("codex/paginated.jsonl"),
  );
  const codex: Agent = {
    conversation: { agent: "codex", kind: "id", value: "x-twins" },
  };
  expect(await promptsWith(codex, machine, "badge")).toEqual([
    { at: 3056, text: "[Image #1] The cart badge covers the logo." },
  ]);

  // A reply that holds the word is no prompt. JSON escapes the quotes.
  const reply = JSON.stringify({
    type: "message",
    id: "e9",
    parentId: "e1",
    timestamp: "2026-11-02T10:00:00.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "I will continue." }],
    },
  });
  const { path, offsets } = await transcript("twins.jsonl", [
    piLine(0, 'say "continue"'),
    piLine(1, "fix it"),
    reply,
    piLine(3, 'say "continue"'),
  ]);
  expect(await promptsWith(pi(path), machine, '"continue"')).toEqual([
    { at: offsets[0] ?? -1, text: 'say "continue"' },
    { at: offsets[3] ?? -1, text: 'say "continue"' },
  ]);
  expect(
    await promptsWith(pi(join(home, "none.jsonl")), machine, "x"),
  ).toBeNull();
});

test("promptsWith follows a Codex thread's chain of files, at the page's offsets", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  const dir = join(home, ".codex/sessions/2026/11/06");
  await mkdir(dir, { recursive: true });
  const meta = (history_base?: unknown) =>
    json({ type: "session_meta", payload: { id, history_base } });
  const message = (message: string) =>
    json({ type: "event_msg", payload: { type: "user_message", message } });
  const first = await transcript(
    join(dir, `rollout-2026-11-06T00-00-00-${id}.jsonl`),
    [meta(), message("again please"), message("other")],
  );
  const second = await transcript(
    join(dir, `rollout-2026-11-06T00-01-00-${id}_55555555.jsonl`),
    [
      meta({ thread_id: id, end_byte_offset: first.offsets[2] }),
      message("again please"),
    ],
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const retried = first.end + (second.offsets[1] ?? 0);
  expect(await promptsWith(agent, machine, "again")).toEqual([
    { at: first.offsets[1] ?? -1, text: "again please" },
    { at: retried, text: "again please" },
  ]);
  const page = await newestPage(agent, machine);
  expect(
    page?.entries.filter((e) => e.kind === "prompt").map((e) => e.at),
  ).toContain(retried);
});

test("promptsWith reports a line it cannot parse, but not a Codex prompt's image line", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  const dir = join(home, ".codex/sessions/2026/11/07");
  await mkdir(dir, { recursive: true });
  const meta = json({ type: "session_meta", payload: { id } });
  const huge = `data:image/png;base64,${"A".repeat(MB + 100)}`;
  // As Codex 0.166 writes a prompt with a pasted image: first the prompt as
  // the model got it, with the image inline, then the prompt's own item.
  const withImage = json({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "look again" },
        { type: "input_image", image_url: huge },
      ],
    },
  });
  const item = json({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "UserMessage",
        content: [{ type: "text", text: "look again" }],
      },
    },
  });
  // A large line that holds the word, with no prompt line after it.
  const output = json({
    type: "response_item",
    payload: { type: "function_call_output", output: `look again ${huge}` },
  });
  const { offsets } = await transcript(
    join(dir, `rollout-2026-11-07T00-00-00-${id}.jsonl`),
    [meta, withImage, item, output],
  );
  const codex: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  expect(await promptsWith(codex, machine, "again")).toEqual([
    { at: offsets[2] ?? -1, text: "look again" },
    { at: offsets[3] ?? -1, text: null },
  ]);
});

test("readTasks greps the whole Claude transcript, and readTaskOutput finds a task's output by its ID", async () => {
  // The tasks fixture, with 3 MB of other lines between its tasks and its
  // updates: more than the summaries' tail.
  const lines = readFileSync(
    join(import.meta.dir, "fixtures", "claude", "tasks.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  const filler = Array.from({ length: 3000 }, (_, i) =>
    JSON.stringify({ type: "progress", n: i, data: "x".repeat(1000) }),
  );
  await mkdir(join(home, ".claude/projects/tasks"), { recursive: true });
  await writeFile(
    join(home, ".claude/projects/tasks/c-tasks.jsonl"),
    [...lines.slice(0, 4), ...filler, ...lines.slice(4, 16)]
      .map((l) => `${l}\n`)
      .join(""),
  );
  const claude: Agent = {
    conversation: { agent: "claude", kind: "id", value: "c-tasks" },
  };
  const tasks = (await readTasks(claude, machine))?.tasks;
  expect(tasks?.list.map((t) => [t.subject, t.status])).toEqual([
    ["Build the relay", "completed"],
    ["Profile the relay", "pending"],
  ]);
  expect(tasks?.background.map((b) => [b.id, b.status])).toEqual([
    ["bjchmya29", "completed"],
    ["bx5rh3rd2", "stopped"],
  ]);
  expect(
    await readTasks(
      { conversation: { agent: "claude", kind: "id", value: "none" } },
      machine,
    ),
  ).toBeNull();

  // Antigravity's readTasks greps transcript_full.jsonl for update_steps.
  const agyId = "1d22bb28-b3d8-4ab2-9746-c0e1a551c234";
  const agyLogs = join(
    home,
    ".gemini",
    "antigravity-cli",
    "brain",
    agyId,
    ".system_generated",
    "logs",
  );
  await mkdir(agyLogs, { recursive: true });
  await writeFile(
    join(agyLogs, "transcript_full.jsonl"),
    readFileSync(
      join(import.meta.dir, "fixtures", "antigravity", "tasks.jsonl"),
      "utf8",
    ),
  );
  const agyTasks = (
    await readTasks(
      { conversation: { agent: "antigravity", kind: "id", value: agyId } },
      machine,
    )
  )?.tasks;
  expect(agyTasks?.list.map((t) => [t.subject, t.status])).toEqual([
    ["Write a.txt", "completed"],
    ["Write b.txt", "completed"],
    ["Verify both files exist", "completed"],
  ]);

  // Claude keeps the output under its temp folder, in the folder of the
  // session that ran the task.
  const temp = join(home, "temp");
  const uid = process.getuid?.() ?? 0;
  const folder = join(temp, `claude-${uid}`, "-home-demo", "s1", "tasks");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "bjchmya29.output"),
    "\x1b[32mok\x1b[0m\nbuilt\n",
  );
  const withTemp = [...machine, `TMPDIR=${temp}`, "CLAUDE_CODE_TMPDIR="];
  // The page shows the colors.
  const task = (id: string, output: string | null = null) => ({ id, output });
  expect(await readTaskOutput(task("bjchmya29"), withTemp)).toBe(
    "\x1b[32mok\x1b[0m\nbuilt\n",
  );
  expect(await readTaskOutput(task("b0000000"), withTemp)).toBeNull();
  expect(await readTaskOutput(task("../x"), withTemp)).toBeNull();
  // The file that the transcript names comes first, wherever it is.
  const named = join(home, "nix-shell", "s2", "tasks", "bjchmya29.output");
  await mkdir(join(named, ".."), { recursive: true });
  await writeFile(named, "named\n");
  expect(await readTaskOutput(task("bjchmya29", named), withTemp)).toBe(
    "named\n",
  );
  // A path that names another file counts as none.
  expect(
    await readTaskOutput(task("bjchmya29", join(home, "secret")), withTemp),
  ).toBe("\x1b[32mok\x1b[0m\nbuilt\n");

  // Antigravity's background tasks and their .system_generated/tasks/*.log output.
  const agyBgId = "62b864ba-0e74-4077-899d-e460e46a54ed";
  const agyData = join(home, ".gemini", "ama", "agy-bg");
  const agyBgRoot = join(agyData, "brain", agyBgId, ".system_generated");
  await mkdir(join(agyBgRoot, "logs"), { recursive: true });
  await mkdir(join(agyBgRoot, "tasks"), { recursive: true });
  await writeFile(
    join(agyBgRoot, "logs", "transcript_full.jsonl"),
    readFileSync(
      join(import.meta.dir, "fixtures", "antigravity", "background.jsonl"),
      "utf8",
    ),
  );
  const agyLog = join(agyBgRoot, "tasks", "task-3.log");
  await writeFile(agyLog, "bg-ok\r\n");
  const agyBgSession = {
    agent: "antigravity",
    kind: "id",
    value: agyBgId,
    configDir: agyData,
  };
  const agyBg = (await readTasks({ conversation: agyBgSession }, machine))
    ?.tasks;
  expect(agyBg?.background.map((b) => [b.id, b.status, b.outcome])).toEqual([
    ["task-3", "completed", "completed (exit code 0)"],
    ["task-9", "failed", "failed with exit code 2"],
    ["task-15", "stopped", "stopped"],
  ]);
  // Named log file directly, and fallback under the agent's data folder.
  expect(await readTaskOutput(task("task-3", agyLog), withTemp)).toBe(
    "bg-ok\r\n",
  );
  expect(
    await readTaskOutput(
      task("task-3", null),
      withTemp,
      undefined,
      agyBgSession,
    ),
  ).toBe("bg-ok\r\n");
  // Also finds logs under ~/.gemini/antigravity-cli/brain for older records.
  const agyLegacyTasks = join(
    home,
    ".gemini",
    "antigravity-cli",
    "brain",
    agyId,
    ".system_generated",
    "tasks",
  );
  await mkdir(agyLegacyTasks, { recursive: true });
  await writeFile(join(agyLegacyTasks, "task-11.log"), "done\r\n");
  expect(
    await readTaskOutput(task("task-11", null), withTemp, undefined, {
      agent: "antigravity",
      kind: "id",
      value: agyId,
    }),
  ).toBe("done\r\n");
  // Rejects bad IDs and paths that leave .system_generated/tasks/<id>.log.
  expect(await readTaskOutput(task("../task-3", agyLog), withTemp)).toBeNull();
  expect(
    await readTaskOutput(task("task-3", join(home, "secret")), withTemp),
  ).toBeNull();
});

test("readTasks greps only the bytes after its last read, and the whole file after a replace or a shrink", async () => {
  const fixture = (format: string) =>
    readFileSync(
      join(import.meta.dir, "fixtures", format, "tasks.jsonl"),
      "utf8",
    );
  const claudeText = fixture("claude");
  const folder = join(home, ".claude/projects/incremental");
  await mkdir(folder, { recursive: true });
  const path = join(folder, "c-inc.jsonl");
  const claude: Agent = {
    conversation: { agent: "claude", kind: "id", value: "c-inc" },
  };
  // The agent still writes the 8th line, the result that starts a background shell.
  const lines = claudeText.split(/(?<=\n)/);
  const head = lines.slice(0, 7).join("");
  const half = lines[7]?.slice(0, 100) ?? "";
  await writeFile(path, head + half);
  const first = await readTasks(claude, machine);
  if (!first) throw new Error("no tasks");
  expect(first.kept.end).toBe(Buffer.byteLength(head));
  expect(first.tasks.background).toEqual([]);

  // The rest comes. The read with the kept lines greps only the new bytes,
  // the partial line in full among them, and folds as a read of the whole file.
  await appendFile(path, claudeText.slice(head.length + half.length));
  const whole = await readTasks(claude, machine);
  if (!whole) throw new Error("no tasks");
  expect(await readTasks(claude, machine, first.kept)).toEqual(whole);
  const added = await readTasks(claude, machine, { ...first.kept, text: "" });
  expect(added?.kept.text).toBe(whole.kept.text.slice(first.kept.text.length));
  expect(added?.kept.text).toStartWith(lines[7] ?? "-");
  expect(whole.tasks.background.map((b) => [b.id, b.status])).toEqual([
    ["bjchmya29", "completed"],
    ["bx5rh3rd2", "stopped"],
    ["b4rn89jx9", "failed"],
  ]);
  // Without new bytes, nothing new comes.
  expect(
    await readTasks(claude, machine, { ...whole.kept, text: "" }),
  ).toMatchObject({
    kept: { file: whole.kept.file, end: whole.kept.end, text: "" },
  });

  // A shrunk file, and a file replaced by another one, read whole again.
  await writeFile(path, head);
  const shrunk = await readTasks(claude, machine, { ...whole.kept, text: "" });
  expect(shrunk?.kept.text).toBe(first.kept.text);
  await writeFile(`${path}.new`, claudeText);
  await rename(`${path}.new`, path);
  const replaced = await readTasks(claude, machine, {
    ...(shrunk?.kept ?? first.kept),
    text: "",
  });
  expect(replaced?.kept.text).toBe(whole.kept.text);
  expect(replaced?.tasks).toEqual(whole.tasks);

  // Antigravity's fold walks all kept lines, so a rewind to the first step
  // in new bytes still drops the steps before it.
  const agyLogs = join(
    home,
    ".gemini/antigravity-cli/brain/agy-incremental/.system_generated/logs",
  );
  await mkdir(agyLogs, { recursive: true });
  const agyPath = join(agyLogs, "transcript_full.jsonl");
  const agy: Agent = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: "agy-incremental",
    },
  };
  const agyLines = fixture("antigravity").split(/(?<=\n)/);
  await writeFile(agyPath, agyLines.slice(0, 5).join(""));
  const agyFirst = await readTasks(agy, machine);
  expect(agyFirst?.tasks.list.map((t) => t.status)).toEqual([
    "in_progress",
    "pending",
    "pending",
  ]);
  await appendFile(agyPath, agyLines.slice(5).join(""));
  const agyWhole = await readTasks(agy, machine);
  expect(await readTasks(agy, machine, agyFirst?.kept)).toEqual(agyWhole);
  expect(agyWhole?.tasks.list.map((t) => t.status)).toEqual([
    "completed",
    "completed",
    "completed",
  ]);
  await appendFile(agyPath, agyLines[0] ?? "");
  expect((await readTasks(agy, machine, agyWhole?.kept))?.tasks.list).toEqual(
    [],
  );
});

test("a prompt from Clippy's box comes without its view block, which the entry keeps", () => {
  const view = '{"tab":"k3f9","windows":{"1":{"address":"/"}}}';
  const line = (content: string) =>
    JSON.stringify({ type: "user", message: { role: "user", content } });
  const [prompt] = parseLines(
    line(`${viewPrefix(view)}Which agents work on PRs?`),
    "claude",
  );
  expect(prompt).toMatchObject({
    kind: "prompt",
    text: "Which agents work on PRs?",
    view,
  });
  // A branch's first prompt holds the marker of its start before the block.
  const start = branchStartText({
    agent: "b2",
    name: "try b",
    parent: "a1",
    parentName: "relay",
    turns: 2,
    folder: "/tmp/relay",
  });
  expect(
    parseLines(
      line(
        `${branchStartPrefix(start)}${viewPrefix(view)}Which agents work on PRs?`,
      ),
      "claude",
    )[0],
  ).toMatchObject({
    kind: "prompt",
    text: "Which agents work on PRs?",
    view,
    branchStart: start,
  });
  // Text that only looks like a block, later in the prompt, stays.
  const quoted = `See this:\n${viewPrefix(view)}`;
  expect(parseLines(line(quoted), "claude")[0]).not.toHaveProperty("view");
});

test("an Antigravity transcript is in the agent's own data folder, or in agy's default one of a record from before", () => {
  const paths = (configDir: string) =>
    transcriptPaths({
      source: "ama:antigravity",
      agent: "antigravity",
      kind: "id",
      value: "bc56",
      configDir,
    } as Parameters<typeof transcriptPaths>[0]);
  expect(paths("/h/.gemini/ama/agy-1")).toEqual([
    "'/h/.gemini/ama/agy-1'/brain/'bc56'/.system_generated/logs/transcript_full.jsonl",
    "'/h/.gemini/ama/agy-1'/antigravity-cli/brain/'bc56'/.system_generated/logs/transcript_full.jsonl",
  ]);
});

test("Antigravity edit diffs work across newestPage, lineEntries, and mid-turn follow", async () => {
  const agyId = "e7-edits-test";
  const configDir = join(home, ".gemini/ama/e7");
  const logs = join(configDir, "brain", agyId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const raw = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "edits.jsonl"),
    "utf8",
  );
  const lines = raw.trim().split("\n");
  const filePath = join(logs, "transcript_full.jsonl");
  await writeFile(filePath, `${lines.join("\n")}\n`);

  const agent: Agent = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: agyId,
      configDir,
    },
  };

  // newestPage pairs every edit result, including the second parallel edit_file (id "7").
  const page = await newestPage(agent, machine);
  const byId = (id: string) =>
    page?.entries.find((e) => e.kind === "result" && e.id === id);
  expect(byId("2")).toMatchObject({
    diff: expect.stringContaining(
      "--- /dev/null\n+++ /tmp/ama-agy-e7/project/notes.txt",
    ),
  });
  expect(byId("6")).toMatchObject({
    diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n@@ -2,2 +2,3 @@\n-beta\n+BETA\n+BETA-EXTRA\n gamma",
  });
  expect(byId("7")).toMatchObject({
    diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n-alpha\n+ALPHA",
  });
  expect(byId("12")).toMatchObject({
    diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n+tail",
  });
  expect(byId("17")).toMatchObject({ diff: null });

  // lineEntries ("Show all") on a result line alone looks back to its PLANNER_RESPONSE.
  const step7At = byId("7")?.at ?? -1;
  expect(await lineEntries(agent, machine, step7At)).toMatchObject([
    {
      kind: "result",
      id: "7",
      diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n-alpha\n+ALPHA",
    },
  ]);

  // follow starting right after step 5 (PLANNER_RESPONSE) still diffs steps 6 and 7.
  const prefix = `${lines.slice(0, 6).join("\n")}\n`;
  await writeFile(filePath, prefix);
  const startAt = Buffer.byteLength(prefix);
  const seen: Entry[] = [];
  const gotBoth = new Promise<void>((resolve) => {
    const follower = follow(agent, machine, startAt, (entries) => {
      seen.push(...entries);
      if (seen.some((e) => e.kind === "result" && e.id === "7")) {
        follower.stop();
        resolve();
      }
    });
    setTimeout(() => {
      void appendFile(filePath, `${lines.slice(6, 8).join("\n")}\n`);
    }, 100);
  });
  await gotBoth;
  expect(seen.find((e) => e.kind === "result" && e.id === "6")).toMatchObject({
    diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n@@ -2,2 +2,3 @@\n-beta\n+BETA\n+BETA-EXTRA\n gamma",
  });
  expect(seen.find((e) => e.kind === "result" && e.id === "7")).toMatchObject({
    diff: "--- /tmp/ama-agy-e7/project/notes.txt\n+++ /tmp/ama-agy-e7/project/notes.txt\n-alpha\n+ALPHA",
  });
});

test("Antigravity prompt and tool-result images load from the brain folder with size limits", async () => {
  // 1. Live scratch-run fixture under fixtures/home (E9): 1-image prompt,
  //    2-image prompt, read_file PNG, and MCP PNG.
  const fixtures = join(import.meta.dir, "fixtures", "home");
  const fakeHome = ["env", `HOME=${fixtures}`];
  const e7Id = "20f424f3-aca5-472f-85ac-7fdaa75405fe";
  const e7Page = await newestPage(
    { conversation: { agent: "antigravity", kind: "id", value: e7Id } },
    fakeHome,
  );
  const e7Entries = e7Page?.entries ?? [];
  const prompts = e7Entries.filter((e) => e.kind === "prompt");
  expect(prompts[0]?.images).toHaveLength(1);
  expect(prompts[0]?.images[0]?.mime).toBe("image/png");
  expect(prompts[0]?.images[0]?.data).toStartWith(
    "data:image/png;base64,iVBOR",
  );
  expect(prompts[1]?.images).toHaveLength(2);
  expect(prompts[1]?.images[0]?.data).not.toBe(prompts[1]?.images[1]?.data);
  const results = e7Entries.filter((e) => e.kind === "result");
  const readFileResult = results.find((r) => r.id === "6");
  expect(readFileResult?.images).toHaveLength(1);
  expect(readFileResult?.images[0]?.data).toStartWith(
    "data:image/png;base64,iVBOR",
  );
  const mcpResult = results.find((r) => r.id === "13");
  expect(mcpResult?.images).toHaveLength(1);
  expect(mcpResult?.images[0]?.data).toStartWith("data:image/png;base64,iVBOR");

  // 2. Edge cases in a scratch brain folder: missing files, symlinks, PDFs,
  //    SVGs, oversized (> 1 MB) deferred behind imageLine and loaded via
  //    lineEntries, and live follow().
  const sessionId = "img-edge-case-1";
  const dataDir = join(home, ".gemini", "ama", "agy-img");
  const brain = join(dataDir, "brain", sessionId);
  await mkdir(join(brain, ".user_uploaded"), { recursive: true });
  await mkdir(join(brain, ".system_generated", "logs", "media"), {
    recursive: true,
  });
  await mkdir(join(brain, ".system_generated", "steps", "4"), {
    recursive: true,
  });
  const smallPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const bigPng = Buffer.alloc(MB + 100, 0x41);
  await writeFile(join(brain, ".user_uploaded", "small.png"), smallPng);
  await writeFile(join(brain, ".user_uploaded", "big.png"), bigPng);
  await writeFile(join(home, "outside.png"), smallPng);
  await symlink(
    join(home, "outside.png"),
    join(brain, ".user_uploaded", "link.png"),
  );
  await writeFile(
    join(brain, ".system_generated", "logs", "media", "step_2_media_0.pdf"),
    "%PDF-1.4\n",
  );
  await writeFile(
    join(brain, ".system_generated", "steps", "4", "media_0.png"),
    bigPng,
  );
  await writeFile(
    join(brain, ".system_generated", "steps", "4", "media_1.svg"),
    "<svg/>",
  );

  const lines = [
    // Step 0: prompt with valid PNG, missing PNG, and symlink (only valid PNG loads).
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nsmall\n</USER_REQUEST>",
      media: [
        {
          mime_type: "image/png",
          uri: join(brain, ".user_uploaded/small.png"),
        },
        {
          mime_type: "image/png",
          uri: join(brain, ".user_uploaded/missing.png"),
        },
        { mime_type: "image/png", uri: join(brain, ".user_uploaded/link.png") },
      ],
    }),
    // Step 1: prompt with > 1 MB image (deferred to imageLine on page, loaded via lineEntries).
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nbig prompt\n</USER_REQUEST>",
      media: [
        { mime_type: "image/png", uri: join(brain, ".user_uploaded/big.png") },
      ],
    }),
    // Step 2: read_file on a PDF (ignored, not an image).
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Showing binary file of type application/pdf",
      media: [
        {
          mime_type: "application/pdf",
          uri: `file://${join(brain, ".system_generated/logs/media/step_2_media_0.pdf")}`,
        },
      ],
    }),
    // Step 4: MCP result with oversized offloaded PNG (omitted from media) + SVG in media.
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: [
        "Attached.",
        `[Resource offloaded to file://${join(brain, ".system_generated/steps/4/media_0.png")}]`,
        `[Resource offloaded to file://${join(brain, ".system_generated/steps/4/media_1.svg")}]`,
      ].join("\n"),
      media: [
        {
          mime_type: "image/svg+xml",
          uri: `file://${join(brain, ".system_generated/steps/4/media_1.svg")}`,
        },
      ],
    }),
  ];
  const transcriptPath = join(
    brain,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  await writeFile(transcriptPath, `${lines.join("\n")}\n`);

  const agent: Agent = {
    conversation: {
      agent: "antigravity",
      kind: "id",
      value: sessionId,
      configDir: dataDir,
    },
  };
  const page = await newestPage(agent, machine);
  expect(page?.entries).toMatchObject([
    {
      kind: "prompt",
      text: "small",
      images: [
        {
          mime: "image/png",
          data: `data:image/png;base64,${smallPng.toString("base64")}`,
        },
      ],
    },
    {
      kind: "prompt",
      text: "big prompt",
      images: [],
      imageLine: { bytes: bigPng.length, count: 1 },
    },
    {
      kind: "result",
      id: "2",
      images: [],
    },
    {
      kind: "result",
      id: "4",
      images: [{ mime: "image/svg+xml", bytes: 6, data: null }],
      imageLine: { bytes: bigPng.length, count: 1 },
    },
  ]);

  // Clicking Load calls lineEntries(agent, machine, at) without previous and loads > 1 MB images.
  const bigPromptAt = page?.entries[1]?.at ?? -1;
  const loadedPrompt = await lineEntries(agent, machine, bigPromptAt);
  expect(loadedPrompt).toHaveLength(1);
  expect(loadedPrompt?.[0]).toMatchObject({
    kind: "prompt",
    images: [
      {
        mime: "image/png",
        data: `data:image/png;base64,${bigPng.toString("base64")}`,
      },
    ],
  });
  expect(loadedPrompt?.[0]).not.toHaveProperty("imageLine");

  const mcpAt = page?.entries[3]?.at ?? -1;
  const loadedMcp = await lineEntries(agent, machine, mcpAt);
  expect(loadedMcp?.[0]).toMatchObject({
    kind: "result",
    images: [
      { mime: "image/svg+xml", bytes: 6, data: null },
      {
        mime: "image/png",
        data: `data:image/png;base64,${bigPng.toString("base64")}`,
      },
    ],
  });
  expect(loadedMcp?.[0]).not.toHaveProperty("imageLine");

  // Live follow() loads small images as new lines arrive.
  await writeFile(join(brain, ".user_uploaded", "live.png"), smallPng);
  const liveEntries: Entry[] = [];
  let resolveLive: () => void = () => {};
  const gotLive = new Promise<void>((r) => {
    resolveLive = r;
  });
  const follower = follow(agent, machine, page?.end ?? 0, (entries) => {
    if (!entries.length) return;
    liveEntries.push(...entries);
    resolveLive();
  });
  await appendFile(
    transcriptPath,
    `${JSON.stringify({
      step_index: 5,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nlive\n</USER_REQUEST>",
      media: [
        { mime_type: "image/png", uri: join(brain, ".user_uploaded/live.png") },
      ],
    })}\n`,
  );
  await gotLive;
  follower.stop();
  await follower.ended;
  expect(liveEntries).toMatchObject([
    {
      kind: "prompt",
      text: "live",
      images: [
        {
          mime: "image/png",
          data: `data:image/png;base64,${smallPng.toString("base64")}`,
        },
      ],
    },
  ]);
});

test("antigravity: rewinds fold where step_index goes back, including behind compaction and across follow", async () => {
  const writeAgy = async (sid: string, content: string) => {
    const dir = join(
      home,
      ".gemini/antigravity-cli/brain",
      sid,
      ".system_generated/logs",
    );
    await mkdir(dir, { recursive: true });
    const path = join(dir, "transcript_full.jsonl");
    await writeFile(path, content);
    const agent: Agent = {
      conversation: { agent: "antigravity", kind: "id", value: sid },
    };
    return { agent, path };
  };
  const stepLine = (step_index: number, text: string, reply = false) =>
    `${JSON.stringify({
      step_index,
      source: reply ? "MODEL" : "USER_EXPLICIT",
      type: reply ? "PLANNER_RESPONSE" : "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-26T15:00:00Z",
      content: reply ? text : `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    })}\n`;

  // 1. Real rewind fixture + parseLines active-branch walk.
  const raw = readFileSync(
    join(import.meta.dir, "fixtures/antigravity/rewind.jsonl"),
    "utf8",
  );
  const { agent } = await writeAgy("agy-rewind-fixture", raw);
  const entries = (await newestPage(agent, machine))?.entries ?? [];
  const rewinds = entries.filter((e) => e.kind === "rewind");
  expect(rewinds).toHaveLength(1);
  const prompts = entries.filter((e) => e.kind === "prompt");
  const firstStep2 = prompts.find((p) => p.id === "2");
  const secondStep2 = prompts.findLast((p) => p.id === "2");
  expect(rewinds[0]).toMatchObject({
    kind: "rewind",
    after: (firstStep2?.at ?? 0) - 1,
    at: secondStep2?.at,
  });
  const ranges = rewindRanges(entries);
  const activePrompts = prompts.filter(
    (p) => !ranges.some((r) => p.at > r.after && p.at < r.at),
  );
  expect(activePrompts.map((p) => p.id)).toEqual(["0", "2"]);
  expect(activePrompts[1]?.text).toContain("secret word");
  expect(
    parseLines(raw, "antigravity")
      .filter((i) => i.kind === "prompt")
      .map((p) => p.id),
  ).toEqual(["0", "2"]);

  // 2. Rewind behind a compaction drops the CHECKPOINT divider.
  const comp = await writeAgy(
    "agy-rewind-compaction",
    readFileSync(
      join(import.meta.dir, "fixtures/antigravity/rewind-compaction.jsonl"),
      "utf8",
    ),
  );
  const compEntries = (await newestPage(comp.agent, machine))?.entries ?? [];
  const compRanges = rewindRanges(compEntries);
  const activeComp = compEntries.filter(
    (e) =>
      e.kind !== "rewind" &&
      !compRanges.some((r) => e.at > r.after && e.at < r.at),
  );
  // The call after the rewind compares with nothing (misses.ts), and the
  // parser makes no divider of its own for it.
  expect(activeComp.some((e) => e.kind === "divider")).toBe(false);
  expect(
    activeComp.filter((e) => e.kind === "prompt").map((e) => e.id),
  ).toEqual(["0", "2"]);
  // Following from the rewind's line, or from the call after it, finds no
  // miss either: the seed before `from` ends with the rewind.
  const compLines = readFileSync(comp.path, "utf8").split("\n");
  const lineStart = (n: number) =>
    compLines.slice(0, n).reduce((at, l) => at + Buffer.byteLength(l) + 1, 0);
  for (const from of [lineStart(8), lineStart(10)]) {
    const got: Entry[] = [];
    const follower = follow(comp.agent, machine, from, (batch) =>
      got.push(...batch),
    );
    try {
      await until(() => got.some((e) => e.kind === "reply"));
      expect(got.filter((e) => e.kind === "divider")).toEqual([]);
    } finally {
      follower.stop();
      await follower.ended;
    }
  }

  // An edit of step 2, twice, each back to step 1's call: the first call
  // after each edit compares with nothing, on the page and in the stats.
  const agyCall = (step: number, input: number, read: number, minute: number) =>
    `${JSON.stringify({
      step_index: step,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: `2026-11-26T16:0${minute}:00Z`,
      model: "gemini-3.8-flash-high",
      input_tokens: input,
      cache_read_tokens: read,
      output_tokens: 10,
      content: "OK",
    })}\n`;
  const edits = await writeAgy(
    "agy-double-edit",
    stepLine(0, "first") +
      agyCall(1, 40_000, 0, 0) +
      stepLine(2, "second") +
      agyCall(3, 90_000, 40_000, 1) +
      stepLine(2, "second, edited") +
      agyCall(3, 55_000, 0, 2) +
      stepLine(2, "second, edited again") +
      agyCall(3, 55_000, 0, 3),
  );
  expect(
    (await newestPage(edits.agent, machine))?.entries.filter(
      (e) => e.kind === "divider",
    ),
  ).toEqual([]);
  const editsRead = await readTurnItems(edits.agent, 0, machine);
  const editsFold = emptyFold();
  foldTurns(editsFold, editsRead?.lines ?? []);
  expect(editsFold.turns.flatMap((t) => t.misses)).toEqual([]);
  expect(editsFold.turns).toHaveLength(4);

  // 3. Live follow() when the rewound-to step lies before the follow offset,
  // including rewind to step 0 (after = -1).
  const initial =
    stepLine(0, "first") +
    stepLine(1, "reply 1", true) +
    stepLine(2, "second") +
    stepLine(3, "reply 2", true);
  const step2Offset =
    Buffer.byteLength(stepLine(0, "first")) +
    Buffer.byteLength(stepLine(1, "reply 1", true));
  const flw = await writeAgy("agy-rewind-follow", initial);
  const liveGot: Entry[] = [];
  let wake = () => {};
  const follower = follow(
    flw.agent,
    machine,
    Buffer.byteLength(initial),
    (batch) => {
      liveGot.push(...batch);
      wake();
    },
  );
  const waitForPrompt = async (text: string) => {
    while (!liveGot.some((e) => e.kind === "prompt" && e.text === text)) {
      await new Promise<void>((r) => {
        wake = r;
      });
    }
  };
  await appendFile(
    flw.path,
    stepLine(2, "second again") + stepLine(3, "ok", true),
  );
  await waitForPrompt("second again");
  expect(liveGot.find((e) => e.kind === "rewind")).toMatchObject({
    kind: "rewind",
    after: step2Offset - 1,
    at: Buffer.byteLength(initial),
  });
  await appendFile(flw.path, stepLine(0, "fresh start"));
  await waitForPrompt("fresh start");
  follower.stop();
  await follower.ended;
  expect(liveGot.findLast((e) => e.kind === "rewind")).toMatchObject({
    kind: "rewind",
    after: -1,
  });

  // 4. readTasks drops tasks from an abandoned branch after a rewind to step 0.
  const taskConv = await writeAgy(
    "agy-rewind-tasks",
    `${[
      stepLine(0, "start").trimEnd(),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "update_steps",
            args: { steps: [{ title: "Dropped task", status: "in_progress" }] },
          },
        ],
      }),
      stepLine(0, "fresh").trimEnd(),
    ].join("\n")}\n`,
  );
  expect((await readTasks(taskConv.agent, machine))?.tasks.list).toEqual([]);

  // 5. A >1 MiB line cut at LINE_BYTES still updates prevStep so the next line
  // on a rewound branch gets its leading rewind item at n=0 and prompt at n=1.
  const bigL0 = stepLine(0, "p0");
  const bigL2a = stepLine(2, "x".repeat(1_100_000));
  const big = await writeAgy(
    "agy-rewind-big-line",
    bigL0 + bigL2a + stepLine(2, "p2-after-rewind"),
  );
  const afterBigAt = Buffer.byteLength(bigL0) + Buffer.byteLength(bigL2a);
  const onRewindLine = (
    (await newestPage(big.agent, machine))?.entries ?? []
  ).filter((e) => e.at === afterBigAt);
  expect(onRewindLine.map((e) => [e.kind, e.n])).toEqual([
    ["rewind", 0],
    ["prompt", 1],
  ]);
});

/**
 * A Pi call: a prompt line and an answer line, 10 minutes after the call
 * before, whose prompt grows and reads nothing from the cache, so each call
 * after the first misses after a pause.
 */
function piCall(i: number): string[] {
  const timestamp = new Date(Date.UTC(2026, 11, 5, 0, 10 * i)).toISOString();
  const prompt = 10_000 * (i + 1);
  return [
    JSON.stringify({
      type: "message",
      id: `p${i}`,
      parentId: i === 0 ? null : `a${i - 1}`,
      timestamp,
      message: { role: "user", content: [{ type: "text", text: `q${i}` }] },
    }),
    JSON.stringify({
      type: "message",
      id: `a${i}`,
      parentId: `p${i}`,
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: `a${i} ${"x".repeat(9000)}` }],
        provider: "anthropic",
        model: "claude-opus-5-5",
        stopReason: "stop",
        usage: {
          input: prompt,
          cacheRead: 0,
          cacheWrite: 0,
          output: 10,
          totalTokens: prompt + 10,
        },
      },
    }),
  ];
}

test("each cache miss shows once: on the newest page, on older pages, and in the follow", async () => {
  const calls = 150;
  const { path, offsets } = await transcript(
    "misses.jsonl",
    Array.from({ length: calls }, (_, i) => piCall(i)).flat(),
  );
  const misses: string[] = [];
  let pages = 0;
  let page = await newestPage(pi(path), machine);
  const end = page?.end ?? 0;
  for (;;) {
    pages++;
    for (const e of page?.entries ?? [])
      if (e.kind === "divider" && e.miss) misses.push(`${e.at} ${e.n}`);
    if (page?.before == null) break;
    page = await olderPage(pi(path), machine, page.before);
  }
  expect(pages).toBe(2);
  // Each call but the first, before its answer.
  const answers = offsets.filter((_, i) => i % 2 === 1).slice(1);
  expect(misses.toSorted()).toEqual(answers.map((at) => `${at} -1`).toSorted());

  // Following from the end, the next call compares with the last one, which
  // only the look back before `from` holds.
  const arrived: Entry[] = [];
  const follower = follow(pi(path), machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(
      path,
      piCall(calls)
        .map((l) => `${l}\n`)
        .join(""),
    );
    await until(() => arrived.some((e) => e.kind === "reply"));
    const answerAt = end + Buffer.byteLength(piCall(calls)[0] ?? "") + 1;
    expect(arrived.filter((e) => e.kind === "divider")).toMatchObject([
      {
        at: answerAt,
        n: -1,
        miss: { cause: "pause", gap: 600, life: null, lost: 1_500_000 },
      },
    ]);
  } finally {
    follower.stop();
  }
});

test("after a Pi rewind, the next call compares with nothing: in the follow, on the page, and in the stats", async () => {
  const time = (minute: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, minute)).toISOString();
  const line = (id: string, parentId: string | null, message: object) =>
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: time(0),
      message,
    });
  const ask = (id: string, parentId: string | null) =>
    line(id, parentId, { role: "user", content: [{ type: "text", text: id }] });
  const answer = (
    id: string,
    parentId: string,
    input: number,
    cacheRead: number,
    minute: number,
  ) =>
    JSON.stringify({
      ...JSON.parse(
        line(id, parentId, {
          role: "assistant",
          content: [{ type: "text", text: id }],
          provider: "anthropic",
          model: "claude-opus-5-5",
          stopReason: "stop",
          usage: {
            input,
            cacheRead,
            cacheWrite: 0,
            output: 10,
            totalTokens: input + cacheRead + 10,
          },
        }),
      ),
      timestamp: time(minute),
    });
  // Two recent calls, and the call that the rewind goes back to 1.2 MB
  // before them.
  const { path, end } = await transcript("pi-rewind.jsonl", [
    ask("p0", null),
    answer("a0", "p0", 40_000, 0, 0),
    ...Array.from({ length: 250 }, (_, i) =>
      ask(`f${i}`, i === 0 ? "a0" : `f${i - 1}`).replace(
        '"text":"f',
        `"text":"${"x".repeat(5000)} f`,
      ),
    ),
    ask("p1", "f249"),
    answer("a1", "p1", 50_000, 40_000, 1),
    ask("p2", "a1"),
    answer("a2", "p2", 5_000, 90_000, 1),
  ]);
  // The rewind comes right at the follower's cursor, then a call that
  // reads nothing.
  const arrived: Entry[] = [];
  const follower = follow(pi(path), machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(
      path,
      `${ask("p3", "a0")}\n${answer("a3", "p3", 55_000, 0, 2)}\n`,
    );
    await until(() =>
      arrived.some((e) => e.kind === "reply" && e.text === "a3"),
    );
    expect(arrived.filter((e) => e.kind === "divider")).toEqual([]);
  } finally {
    follower.stop();
    await follower.ended;
  }
  const page = await newestPage(pi(path), machine);
  expect(page?.entries.filter((e) => e.kind === "divider")).toEqual([]);
  const read = await readTurnItems(pi(path), 0, machine);
  const fold = emptyFold();
  foldTurns(fold, read?.lines ?? []);
  expect(fold.turns.flatMap((t) => t.misses)).toEqual([]);
  // Every billed call counts, also the abandoned ones.
  expect(fold.turns.reduce((sum, t) => sum + t.input + t.cacheRead, 0)).toBe(
    40_000 + 90_000 + 95_000 + 55_000,
  );
});

test("Claude's stats read knows the lines it leaves out by their IDs, so a rewind needs no lookup", async () => {
  const time = (minute: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, minute)).toISOString();
  const user = (uuid: string, parentUuid: string | null, content: unknown) =>
    json({
      parentUuid,
      type: "user",
      uuid,
      timestamp: time(0),
      message: { role: "user", content },
    });
  const call = (
    uuid: string,
    parentUuid: string,
    prompt: number,
    read: number,
    minute: number,
  ) =>
    json({
      parentUuid,
      type: "assistant",
      uuid,
      timestamp: time(minute),
      message: {
        id: `m-${uuid}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: uuid }],
        usage: {
          input_tokens: prompt - read,
          cache_read_input_tokens: read,
          output_tokens: 10,
        },
      },
    });
  const { path } = await transcript("claude-stats-rewind.jsonl", [
    user("u0", null, "go"),
    call("a0", "u0", 40_000, 0, 0),
    // A tool's result, which the read leaves out, and a hook's summary.
    user("r0", "a0", [
      { type: "tool_result", tool_use_id: "t", content: "ok" },
    ]),
    json({
      parentUuid: "r0",
      type: "system",
      subtype: "stop_hook_summary",
      uuid: "s0",
    }),
    user("u1", "s0", "more"),
    call("a1", "u1", 130_000, 40_000, 1),
    // The rewind back to the tool's result, and a call that reads nothing.
    user("u2", "r0", "again"),
    call("a2", "u2", 55_000, 0, 2),
  ]);
  const calls = join(home, "stats-rewind-calls");
  const wrapper = join(home, "count-stats-rewind");
  await writeFile(
    wrapper,
    `#!/bin/sh\necho call >> ${shellQuote(calls)}\nexec "$@"\n`,
    { mode: 0o700 },
  );
  const read = await readTurnItems(
    { conversation: { agent: "claude", kind: "path", value: path } },
    0,
    [...machine, wrapper],
  );
  const fold = emptyFold();
  foldTurns(fold, read?.lines ?? []);
  // The rewind is found, so the call after it compares with nothing.
  expect(
    read?.lines.some((l) => l.items.some((i) => i.kind === "rewind")),
  ).toBe(true);
  expect(fold.turns.flatMap((t) => t.misses)).toEqual([]);
  // One script for the read, and no lookup of a parent.
  expect(await Bun.file(calls).text()).toBe("call\n");
});

test("a follower seeds only from the agent's own part of the transcript", async () => {
  const time = (minute: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, minute)).toISOString();
  const user = (uuid: string, parentUuid: string | null) =>
    json({
      parentUuid,
      type: "user",
      uuid,
      timestamp: time(0),
      message: { role: "user", content: uuid },
    });
  const call = (
    uuid: string,
    parentUuid: string,
    prompt: number,
    minute: number,
  ) =>
    json({
      parentUuid,
      type: "assistant",
      uuid,
      timestamp: time(minute),
      message: {
        id: `m-${uuid}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: uuid }],
        usage: { input_tokens: prompt, output_tokens: 10 },
      },
    });
  // The history that the agent got as a copy holds a call of 40k tokens.
  const { path, offsets, end } = await transcript("claude-own.jsonl", [
    user("u0", null),
    call("a0", "u0", 40_000, 0),
    user("u1", "a0"),
  ]);
  const agent: Agent = {
    conversation: { agent: "claude", kind: "path", value: path },
    own: { start: offsets[2] ?? 0 },
  };
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(path, `${call("a1", "u1", 50_000, 1)}\n`);
    await until(() => arrived.some((e) => e.kind === "reply"));
    // The agent's first own call has no call before it.
    expect(arrived.filter((e) => e.kind === "divider")).toEqual([]);
  } finally {
    follower.stop();
    await follower.ended;
  }
});

test("a follower's seed finds a repeated Codex count's first line beyond its first window", async () => {
  const minute = (m: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, m)).toISOString();
  // Codex: a call's count, 1.2 MB of replies, and the count again, ten
  // minutes later, in a turn that names the model.
  const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const dir = join(home, ".codex/sessions/2026/12/05");
  await mkdir(dir, { recursive: true });
  const count = (m: number, total: number, input: number) =>
    json({
      timestamp: minute(m),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: total },
          last_token_usage: { input_tokens: input, total_tokens: input },
        },
      },
    });
  const turn = (m: number) =>
    json({
      timestamp: minute(m),
      type: "turn_context",
      payload: { model: "gpt-6.2-sol", effort: "high" },
    });
  const reply = (m: number, text: string) =>
    json({
      timestamp: minute(m),
      type: "event_msg",
      payload: { type: "agent_message", message: text },
    });
  const codex = await transcript(
    join(dir, `rollout-2026-12-05T00-00-00-${id}.jsonl`),
    [
      json({ type: "session_meta", payload: { id } }),
      turn(0),
      reply(0, "a"),
      count(0, 50_000, 50_000),
      ...Array.from({ length: 250 }, () => reply(5, "x".repeat(5000))),
      turn(10),
      count(10, 50_000, 50_000),
    ],
  );
  const codexGot: Entry[] = [];
  const follower = follow(
    { conversation: { agent: "codex", kind: "id", value: id } },
    machine,
    codex.end,
    (entries) => codexGot.push(...entries),
  );
  try {
    await appendFile(
      codex.path,
      `${reply(11, "b")}\n${count(11, 110_000, 60_000)}\n`,
    );
    await until(() => codexGot.some((e) => e.kind === "divider"));
    // Eleven minutes after the call, not one after its repeated count.
    expect(
      codexGot.flatMap((e) => (e.kind === "divider" && e.miss) || []),
    ).toMatchObject([
      { cause: "unexplained", life: 3600, gap: 660, lost: 50_000 },
    ]);
  } finally {
    follower.stop();
    await follower.ended;
  }
});

test("a rewind across a tool's result to the call that made it: no miss in the stats, on the page, or in the follow", async () => {
  const time = (minute: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, minute)).toISOString();
  // In the order of Claude's keys: the message before the line's own ID.
  const user = (uuid: string, parentUuid: string | null, content: unknown) =>
    json({
      parentUuid,
      type: "user",
      message: { role: "user", content },
      uuid,
      timestamp: time(0),
    });
  const call = (
    uuid: string,
    parentUuid: string,
    prompt: number,
    minute: number,
  ) =>
    json({
      parentUuid,
      type: "assistant",
      uuid,
      timestamp: time(minute),
      message: {
        id: `m-${uuid}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
        usage: { input_tokens: prompt, output_tokens: 10 },
      },
    });
  const { path, end } = await transcript("claude-rewind-result.jsonl", [
    user("u0", null, "go"),
    call("a0", "u0", 40_000, 0),
    // The tool's result, which succeeded: the stats read leaves it out.
    user("r0", "a0", [
      { type: "tool_result", tool_use_id: "t", content: "ok" },
    ]),
  ]);
  const agent: Agent = {
    conversation: { agent: "claude", kind: "path", value: path },
  };
  // The rewind back to the call, and a call that reads nothing.
  const after = `${user("u1", "a0", "instead")}\n${call("a1", "u1", 55_000, 1)}\n`;
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(path, after);
    await until(() => arrived.some((e) => e.kind === "call"));
    expect(arrived.filter((e) => e.kind === "divider")).toEqual([]);
  } finally {
    follower.stop();
    await follower.ended;
  }
  expect(
    (await newestPage(agent, machine))?.entries.filter(
      (e) => e.kind === "divider",
    ),
  ).toEqual([]);
  const read = await readTurnItems(agent, 0, machine);
  const fold = emptyFold();
  foldTurns(fold, read?.lines ?? []);
  expect(fold.turns.flatMap((t) => t.misses)).toEqual([]);
});

/** The cache misses of all the agent's pages, newest page first. */
async function allMisses(agent: Agent) {
  const misses: CacheMiss[] = [];
  let page = await newestPage(agent, machine);
  let pages = 0;
  for (;;) {
    pages++;
    for (const e of page?.entries ?? [])
      if (e.kind === "divider" && e.miss) misses.push(e.miss);
    if (page?.before == null) return { misses, pages };
    page = await olderPage(agent, machine, page.before);
  }
}

test("a miss shows once though a whole page lies between its two calls", async () => {
  const between = Array.from({ length: 300 }, (_, i) =>
    piLine(i, `note ${i} ${"x".repeat(5000)}`).replace(
      `"parentId":${i === 0 ? "null" : `"e${i - 1}"`}`,
      `"parentId":"${i === 0 ? "a0" : `e${i - 1}`}"`,
    ),
  );
  const [ask = "", answer = ""] = piCall(1);
  const { path } = await transcript("miss-between.jsonl", [
    ...piCall(0),
    ...between,
    ask.replace('"parentId":"a0"', '"parentId":"e299"'),
    answer,
  ]);
  const { misses, pages } = await allMisses(pi(path));
  expect(pages).toBe(2);
  expect(misses).toMatchObject([{ lost: 10_000, cause: "pause" }]);
});

test("a page whose first calls only read keeps the cache's life that a call before it named", async () => {
  const minute = (m: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, m)).toISOString();
  const call = (i: number, m: number, usage: object) =>
    json({
      type: "assistant",
      uuid: `c${i}`,
      parentUuid: i === 0 ? "u0" : `c${i - 1}`,
      timestamp: minute(m),
      message: {
        id: `m${i}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: `${i} ${"x".repeat(10_000)}` }],
        usage: { input_tokens: 10, output_tokens: 10, ...usage },
      },
    });
  const lines = [
    json({
      type: "user",
      uuid: "u0",
      parentUuid: null,
      timestamp: minute(0),
      message: { content: "go" },
    }),
    // The first call writes the cache for an hour; the calls after it read it.
    call(0, 0, {
      cache_creation_input_tokens: 100_000,
      cache_creation: { ephemeral_1h_input_tokens: 100_000 },
    }),
    ...Array.from({ length: 300 }, (_, i) =>
      call(i + 1, 1, { cache_read_input_tokens: 100_000 }),
    ),
    // Ten minutes later, within the hour, a call reads nothing: no pause.
    call(301, 11, { cache_creation_input_tokens: 100_000 }),
  ];
  const { path } = await transcript("claude-life.jsonl", lines);
  const { misses, pages } = await allMisses({
    conversation: { agent: "claude", kind: "path", value: path },
  });
  expect(pages).toBeGreaterThan(1);
  expect(misses).toMatchObject([
    { cause: "unexplained", life: 3600, gap: 600 },
  ]);
});

test("a page whose window starts inside Codex's turn context still names the turn's model", async () => {
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const dir = join(home, ".codex/sessions/2026/12/05");
  await mkdir(dir, { recursive: true });
  const time = (i: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, 10 * i)).toISOString();
  let total = 0;
  const lines = [
    json({ type: "session_meta", payload: { id } }),
    // The newest page's first window starts inside it.
    json({
      timestamp: time(0),
      type: "turn_context",
      payload: {
        model: "gpt-6.2-sol",
        effort: "high",
        instructions: "y".repeat(600_000),
      },
    }),
    json({
      timestamp: time(0),
      type: "event_msg",
      payload: { type: "user_message", message: "go" },
    }),
    ...Array.from({ length: 150 }, (_, i) => {
      const input = 10_000 * (i + 1);
      total += input;
      return [
        json({
          timestamp: time(i),
          type: "event_msg",
          payload: {
            type: "agent_message",
            message: `${i} ${"x".repeat(3000)}`,
          },
        }),
        json({
          timestamp: time(i),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: total },
              last_token_usage: { input_tokens: input, total_tokens: input },
            },
          },
        }),
      ];
    }).flat(),
  ];
  await transcript(join(dir, `rollout-2026-12-05T00-00-00-${id}.jsonl`), lines);
  const { misses, pages } = await allMisses({
    conversation: { agent: "codex", kind: "id", value: id },
  });
  expect(pages).toBe(2);
  expect(misses).toHaveLength(149);
  expect(new Set(misses.map((m) => m.model))).toEqual(new Set(["gpt-6.2-sol"]));
  expect(new Set(misses.map((m) => m.life))).toEqual(new Set([3600]));
});

test("a page that starts inside a Codex turn prices its misses with the turn's model", async () => {
  const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const dir = join(home, ".codex/sessions/2026/12/05");
  await mkdir(dir, { recursive: true });
  const time = (i: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, 10 * i)).toISOString();
  let total = 0;
  // One turn of 150 calls, 10 minutes apart, each reading nothing.
  const lines = [
    json({ type: "session_meta", payload: { id } }),
    json({
      timestamp: time(0),
      type: "turn_context",
      payload: { model: "gpt-6.2-sol", effort: "high" },
    }),
    json({
      timestamp: time(0),
      type: "event_msg",
      payload: { type: "user_message", message: "go" },
    }),
    ...Array.from({ length: 150 }, (_, i) => {
      const input = 10_000 * (i + 1);
      total += input;
      return [
        json({
          timestamp: time(i),
          type: "event_msg",
          payload: {
            type: "agent_message",
            message: `${i} ${"x".repeat(9000)}`,
          },
        }),
        json({
          timestamp: time(i),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: total },
              last_token_usage: { input_tokens: input, total_tokens: input },
            },
          },
        }),
      ];
    }).flat(),
  ];
  await transcript(join(dir, `rollout-2026-12-05T00-00-00-${id}.jsonl`), lines);
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const models: (string | null)[] = [];
  let page = await newestPage(agent, machine);
  let pages = 0;
  for (;;) {
    pages++;
    for (const e of page?.entries ?? [])
      if (e.kind === "divider" && e.miss) models.push(e.miss.model);
    if (page?.before == null) break;
    page = await olderPage(agent, machine, page.before);
  }
  expect(pages).toBe(2);
  expect(models).toHaveLength(149);
  expect(new Set(models)).toEqual(new Set(["gpt-6.2-sol"]));
});

test("following a new Codex turn still seeds the previous turn's cache life across a 1 MB gap", async () => {
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const dir = join(home, ".codex/sessions/2026/12/05");
  await mkdir(dir, { recursive: true });
  const time = (minutes: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, minutes)).toISOString();
  // Turn 1's turn_context sits >1 MB before the follower boundary, followed by
  // two model-less token_count calls and then Turn 2's turn_context.
  const initial = [
    json({ type: "session_meta", payload: { id } }),
    json({
      timestamp: time(0),
      type: "turn_context",
      payload: { model: "gpt-6.3-astra", effort: "high" },
    }),
    json({
      timestamp: time(0),
      type: "event_msg",
      payload: { type: "user_message", message: "turn 1" },
    }),
    ...Array.from({ length: 130 }, (_, i) =>
      json({
        timestamp: time(0),
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: `${i} ${"x".repeat(9000)}`,
        },
      }),
    ),
    json({
      timestamp: time(1),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 10_000 },
          last_token_usage: { input_tokens: 10_000, total_tokens: 10_000 },
        },
      },
    }),
    json({
      timestamp: time(2),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 22_000 },
          last_token_usage: {
            input_tokens: 12_000,
            cached_input_tokens: 10_000,
            total_tokens: 12_000,
          },
        },
      },
    }),
    json({
      timestamp: time(14),
      type: "turn_context",
      payload: { model: "gpt-6-luna", effort: "high" },
    }),
  ];
  const { path, end } = await transcript(
    join(dir, `rollout-2026-12-05T00-00-00-${id}.jsonl`),
    initial,
  );
  const agent: Agent = {
    conversation: { agent: "codex", kind: "id", value: id },
  };
  const arrived: Entry[] = [];
  const follower = follow(agent, machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(
      path,
      [
        json({
          timestamp: time(14),
          type: "event_msg",
          payload: { type: "agent_message", message: "turn 2" },
        }),
        json({
          timestamp: time(14),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: 36_000 },
              last_token_usage: {
                input_tokens: 14_000,
                cached_input_tokens: 0,
                total_tokens: 14_000,
              },
            },
          },
        }),
      ]
        .map((l) => `${l}\n`)
        .join(""),
    );
    await until(() => arrived.some((e) => e.kind === "divider"));
    // Turn 1 ran on gpt-6.3-astra (7200s), so a miss 12 min later is unexplained
    // under Turn 1's life, not a pause under the 5-minute default.
    expect(arrived.filter((e) => e.kind === "divider")).toMatchObject([
      {
        miss: {
          cause: "unexplained",
          gap: 720,
          life: 7200,
          model: "gpt-6-luna",
        },
      },
    ]);
  } finally {
    follower.stop();
  }
});

test("following after a line above 1 MB still finds the call before it", async () => {
  const { path, end } = await transcript("miss-gap.jsonl", [
    ...piCall(0),
    // A prompt that the agent did not answer yet, larger than any window.
    piLine(2, "y".repeat(1_200_000)).replace(
      '"parentId":"e1"',
      '"parentId":"a0"',
    ),
  ]);
  const arrived: Entry[] = [];
  const follower = follow(pi(path), machine, end, (entries) =>
    arrived.push(...entries),
  );
  try {
    await appendFile(
      path,
      piCall(1)
        .map((l) => `${l}\n`)
        .join(""),
    );
    await until(() => arrived.some((e) => e.kind === "reply"));
    expect(arrived.filter((e) => e.kind === "divider")).toMatchObject([
      { miss: { cause: "pause", gap: 600, lost: 10_000 } },
    ]);
  } finally {
    follower.stop();
  }
});

test("a branch's first call misses for the branch on real-shaped Claude and Antigravity transcripts: in the stats, on the page, and in the follow", async () => {
  // The runner puts the marker before the first prompt that it sends to a
  // branch (runner.ts, branchStart). The copied history ends hours before.
  const start = branchStartText({
    agent: "b2",
    name: "try b",
    parent: "a1",
    parentName: "relay",
    turns: 1,
    folder: "/tmp/relay",
  });
  const first = `${branchStartPrefix(start)}Make an html version of the report.`;
  const time = (hour: number) =>
    new Date(Date.UTC(2026, 11, 5, hour)).toISOString();
  // Claude's lines in its key order: the content is a list of blocks, and
  // bookkeeping lines follow the prompt (version 2.1.337).
  const claudeUser = (uuid: string, parentUuid: string | null, text: string) =>
    json({
      parentUuid,
      isSidechain: false,
      promptId: `p-${uuid}`,
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      uuid,
      timestamp: time(uuid === "u0" ? 16 : 19),
      permissionMode: "bypassPermissions",
      userType: "external",
      entrypoint: "sdk-ts",
      sessionId: "s",
      version: "2.1.337",
    });
  const claudeCall = (uuid: string, parentUuid: string, hour: number) =>
    json({
      parentUuid,
      isSidechain: false,
      type: "assistant",
      uuid,
      timestamp: time(hour),
      message: {
        id: `m-${uuid}`,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [{ type: "text", text: uuid }],
        usage: {
          input_tokens: 3,
          cache_creation_input_tokens: 223_238,
          cache_read_input_tokens: 0,
          output_tokens: 10,
        },
      },
    });
  const claude = {
    agent: "claude",
    copy: [
      claudeUser("u0", null, "Write the report."),
      claudeCall("a0", "u0", 16),
      json({ parentUuid: "a0", type: "system", subtype: "turn_duration" }),
    ],
    own: [
      claudeUser("u1", "a0", first),
      json({ type: "attachment", timestamp: time(19), uuid: "t1" }),
      json({ type: "api-request-shape", timestamp: time(19) }),
      claudeCall("a1", "u1", 19),
    ],
  };
  // Antigravity wraps the prompt that it got in a block of its own.
  const step = (index: number, hour: number, fields: object) =>
    json({
      step_index: index,
      status: "DONE",
      created_at: time(hour),
      ...fields,
    });
  const agyCall = (index: number, hour: number) =>
    step(index, hour, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      input_tokens: 223_241,
      cache_read_tokens: 0,
      output_tokens: 10,
      content: "done",
    });
  const agyPrompt = (index: number, hour: number, text: string) =>
    step(index, hour, {
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnone\n</ADDITIONAL_METADATA>`,
    });
  const antigravity = {
    agent: "antigravity",
    copy: [agyPrompt(0, 16, "Write the report."), agyCall(1, 16)],
    own: [
      agyPrompt(2, 19, first),
      step(3, 19, {
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "The following is a <SYSTEM_MESSAGE>",
      }),
      agyCall(4, 19),
    ],
  };
  for (const shape of [claude, antigravity]) {
    const name = `branch-${shape.agent}.jsonl`;
    const { path, end } = await transcript(name, shape.copy);
    const agent: Agent = {
      conversation: { agent: shape.agent, kind: "path", value: path },
    };
    const arrived: Entry[] = [];
    const follower = follow(agent, machine, end, (entries) =>
      arrived.push(...entries),
    );
    try {
      await appendFile(path, shape.own.map((l) => `${l}\n`).join(""));
      await until(() => arrived.some((e) => e.kind === "reply"));
    } finally {
      follower.stop();
      await follower.ended;
    }
    const page = await newestPage(agent, machine);
    const read = await readTurnItems(agent, 0, machine);
    const fold = emptyFold();
    foldTurns(fold, read?.lines ?? []);
    const cause = { cause: "branch", gap: 3 * 3600 };
    expect([
      shape.agent,
      arrived.flatMap((e) => (e.kind === "divider" && e.miss) || []),
      page?.entries.flatMap((e) => (e.kind === "divider" && e.miss) || []),
      fold.turns.flatMap((t) => t.misses),
    ]).toMatchObject([shape.agent, [cause], [cause], [{ cause: "branch" }]]);
  }
});

test("follow emits an initial cursor check, updates it per batch, and ends fresh on check mismatch", async () => {
  const { path, end } = await transcript("cursor-check.jsonl", [
    piLine(0, "first"),
  ]);
  const calls: { entries: Entry[]; end: number; check?: string }[] = [];
  const follower = follow(pi(path), null, end, (entries, after, check) => {
    calls.push({ entries, end: after, check });
  });
  await until(() => calls.length === 1);
  expect(calls[0]).toMatchObject({ entries: [], end });
  expect(calls[0]?.check).toMatch(/^[0-9a-f]{16}$/);

  const second = piLine(1, "Grüße 🎉");
  await appendFile(path, `${second}\n`);
  await until(() => calls.length === 2);
  const end2 = end + Buffer.byteLength(second) + 1;
  expect(calls[1]?.end).toBe(end2);
  expect(calls[1]?.check).toMatch(/^[0-9a-f]{16}$/);
  expect(calls[1]?.check).not.toBe(calls[0]?.check);
  follower.stop();
  await follower.ended;

  // Resuming with the matching check succeeds and continues following.
  const resumed: { entries: Entry[]; end: number; check?: string }[] = [];
  const good = follow(
    pi(path),
    null,
    end2,
    (entries, after, check) => resumed.push({ entries, end: after, check }),
    undefined,
    3,
    calls[1]?.check,
  );
  await until(() => resumed.length === 1);
  expect(resumed[0]).toEqual({
    entries: [],
    end: end2,
    check: calls[1]?.check,
  });
  const third = piLine(2, "third");
  await appendFile(path, `${third}\n`);
  await until(() => resumed.length === 2);
  expect(resumed[1]?.entries.map(text)).toEqual(["third"]);
  good.stop();
  await good.ended;

  // Resuming with a wrong check ends fresh without emitting any entries.
  const badCalls: Entry[] = [];
  const bad = follow(
    pi(path),
    null,
    end2,
    (entries) => badCalls.push(...entries),
    undefined,
    3,
    "0000000000000000",
  );
  expect(await bad.ended).toMatchObject({ fresh: true });
  expect(badCalls).toEqual([]);
});

test("follow ends fresh without wrong-offset entries on truncation, empty shrink, or regrow past the old end", async () => {
  // 1. Truncated and rewritten shorter than the cursor before the next look.
  {
    const { path, end } = await transcript("trunc-shorter.jsonl", [
      piLine(0, "one"),
      piLine(1, "two"),
      piLine(2, "three"),
    ]);
    let started = false;
    const wrong: Entry[] = [];
    const follower = follow(
      pi(path),
      null,
      end,
      (entries) => {
        if (!entries.length) started = true;
        else wrong.push(...entries);
      },
      undefined,
      30,
    );
    await until(() => started);
    await writeFile(path, `${piLine(0, "rewritten")}\n`);
    expect(await follower.ended).toMatchObject({ fresh: true });
    expect(wrong).toEqual([]);
  }

  // 2. Truncated and immediately regrown past the old end before the next look.
  {
    const { path, end } = await transcript("trunc-regrow.jsonl", [
      piLine(0, "original alpha"),
      piLine(1, "original beta"),
    ]);
    let started = false;
    const wrong: Entry[] = [];
    const follower = follow(
      pi(path),
      null,
      end,
      (entries) => {
        if (!entries.length) started = true;
        else wrong.push(...entries);
      },
      undefined,
      30,
    );
    await until(() => started);
    const regrown = [
      piLine(0, "regrown one with extra text"),
      piLine(1, "regrown two with extra text"),
      piLine(2, "regrown three with extra text"),
      piLine(3, "regrown four with extra text"),
    ].join("\n");
    expect(Buffer.byteLength(`${regrown}\n`)).toBeGreaterThan(end);
    await writeFile(path, `${regrown}\n`);
    expect(await follower.ended).toMatchObject({ fresh: true });
    expect(wrong).toEqual([]);
  }

  // 3. Truncated to 0 bytes with no new writes.
  {
    const empty = await transcript("trunc-empty.jsonl", [
      piLine(0, "one"),
      piLine(1, "two"),
    ]);
    let started = false;
    const wrong: Entry[] = [];
    const follower = follow(
      pi(empty.path),
      null,
      empty.end,
      (entries) => {
        if (!entries.length) started = true;
        else wrong.push(...entries);
      },
      undefined,
      0.1,
    );
    await until(() => started);
    await writeFile(empty.path, "");
    expect(await follower.ended).toMatchObject({ fresh: true });
    expect(wrong).toEqual([]);
  }
});

test("follow ends fresh without wrong-offset entries when the file is replaced at the same path", async () => {
  const { path, end } = await transcript("replace.jsonl", [
    piLine(0, "original one"),
    piLine(1, "original two"),
  ]);
  let started = false;
  const wrong: Entry[] = [];
  const follower = follow(
    pi(path),
    null,
    end,
    (entries) => {
      if (!entries.length) started = true;
      else wrong.push(...entries);
    },
    undefined,
    0.1,
  );
  await until(() => started);
  const replacement = resolve(home, "replace-new.jsonl");
  await writeFile(replacement, `${piLine(0, "replaced")}\n`);
  await rename(replacement, path);
  expect(await follower.ended).toMatchObject({ fresh: true });
  expect(wrong).toEqual([]);
});

test("follow ignores tail stderr messages without shifting offsets or checks", async () => {
  const realTail = Bun.which("tail");
  if (!realTail) throw new Error("tail not found on PATH");
  const bin = join(home, "bin-noisy-tail");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "tail"),
    `#!/bin/sh\necho "tail: inotify cannot be used, reverting to polling" >&2\nexec ${shellQuote(realTail)} "$@"\n`,
    { mode: 0o755 },
  );
  const noisy = ["env", `HOME=${home}`, `PATH=${bin}:${process.env.PATH}`];
  const { path, end } = await transcript("tail-stderr.jsonl", [
    piLine(0, "first"),
  ]);
  const batches: { entries: Entry[]; end: number; check?: string }[] = [];
  let started = false;
  const follower = follow(pi(path), noisy, end, (entries, after, check) => {
    if (!entries.length) started = true;
    else batches.push({ entries, end: after, check });
  });
  try {
    await until(() => started);
    const second = piLine(1, "second");
    await appendFile(path, `${second}\n`);
    await until(() => batches.length === 1);
    const end2 = end + Buffer.byteLength(second) + 1;
    expect(batches[0]?.entries.map((e) => [text(e), e.at])).toEqual([
      ["second", end],
    ]);
    expect(batches[0]?.end).toBe(end2);

    // The check computed across the noisy-stderr follow validates on a clean resume.
    const resumed: string[] = [];
    const verify = follow(
      pi(path),
      null,
      end2,
      (_entries, _end, check) => {
        if (check) resumed.push(check);
      },
      undefined,
      3,
      batches[0]?.check,
    );
    await until(() => resumed.length === 1);
    expect(resumed[0]).toBe(batches[0]?.check);
    verify.stop();
    await verify.ended;
  } finally {
    follower.stop();
    await follower.ended;
  }
});
