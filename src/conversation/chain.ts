// The chain of a conversation that moved between harnesses: its stints in
// order, each with its own part (BRIEF.org, "The harness switch"). The page reads the chain as one transcript, in which each stint's
// own part follows the one before. So the page's byte offset of an entry is
// the sum of the own parts before its stint, plus its offset in its own
// part. An earlier stint's range comes from the record, so these offsets
// hold for good, also after its transcript is gone.
//
// The page's reads go over the chain: its pages, single lines, and the
// follower of the newest stint (chainPage, chainLine, chainFollow), with the
// server's offsets in place of each stint's. Each reads one stint's own part
// with the readers of read.ts. A conversation without a chain reads as
// before, without a script more.
//
// It also reads what a harness switch hands to the next model: the active
// entries of the chain (activeEntries).

import { lines } from "../runner/lines.ts";
import { errorMessage } from "../shared/errors.ts";
import { countTraffic } from "../shared/traffic.ts";
import { type Entry, markMerged, rewindRanges, viewPrefix } from "./entries.ts";
import { branchStartPrefix, sideName } from "./marker.ts";
import { type Outline, readOutline } from "./outline.ts";
import { onMachine } from "./query.ts";
import {
  type Agent,
  branchReader,
  type ConversationRef,
  ENTRY_BYTES,
  type Follower,
  follow,
  lineEntries,
  loadAntigravityImages,
  newestPage,
  type Page,
  readsTranscript,
  runScript,
  type Span,
  type Ssh,
  type Stint,
  type StintStart,
  shellQuote,
  source,
  sourceScript,
  spanPage,
} from "./read.ts";

/** A stint's own part: where it lies in its transcript and in the page's. */
export type OwnPart = {
  conversation: Stint["conversation"];
  /**
   * Its start and end in the stint's transcript, the virtual transcript of
   * the rollout chain for Codex. An earlier stint's come from the record.
   * The newest stint's own part starts at its marker's line, or at the
   * transcript's start without a marker, and ends at the transcript's end.
   */
  start: number;
  end: number;
  /** Where it starts in the page's one transcript. */
  at: number;
};

/**
 * The own parts of the conversation's stints, oldest first, the record's
 * conversation last. An earlier stint's range comes from the record, also
 * when its transcript is gone, so the offsets after it hold: each read of a
 * stint finds out itself whether its file is there. One script finds the
 * newest stint's start: the first line that names the marker's ID, since a
 * later compaction may quote it. Without its transcript, the newest stint's
 * own part is empty.
 */
export async function readChain(
  conversation: ConversationRef,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<OwnPart[]> {
  const { marker, earlier = [], ...newest } = conversation;
  const found = await measure(newest, marker ?? null, ssh, signal);
  // A transcript without its marker shows whole.
  const start = found ? Math.min(found.marker ?? 0, found.size) : 0;
  const parts = [
    ...earlier.map(({ conversation, start, end }) => ({
      conversation,
      start,
      end,
    })),
    { conversation: newest, start, end: found?.size ?? 0 },
  ];
  let at = 0;
  return parts.map((part) => {
    const placed = { ...part, at };
    at += part.end - part.start;
    return placed;
  });
}

/**
 * The size of the conversation's transcript, and the offset of the first
 * line that names `marker`, or null when the transcript is gone.
 */
async function measure(
  conversation: Stint["conversation"],
  marker: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ size: number; marker: number | undefined } | null> {
  const file = await source({ conversation }, ssh, signal);
  if (!file) return null;
  const search = marker
    ? `bytes 0 "$size" | LC_ALL=C grep -a -b -m 1 -F -e ${shellQuote(marker)} | LC_ALL=C cut -d : -f 1`
    : "";
  const output = await runScript(
    `${sourceScript(file)}\necho "$size"\n${search}`,
    ssh,
    signal,
    "measuring a stint",
  );
  if (output === null) return null;
  const [size = 0, found] = output.trim().split("\n").map(Number);
  return { size, marker: found };
}

/**
 * The stint that holds byte `at` of the page's transcript, by its index,
 * with the byte in the stint's transcript. The end of the newest stint's
 * own part is its, since following starts there. Null outside the chain.
 */
export function toStint(
  parts: readonly OwnPart[],
  at: number,
): { stint: number; at: number } | null {
  for (const [stint, part] of parts.entries()) {
    const end = part.at + part.end - part.start;
    const last = stint === parts.length - 1;
    if (at >= part.at && (at < end || (last && at === end)))
      return { stint, at: part.start + at - part.at };
  }
  return null;
}

/**
 * The byte of the page's transcript for byte `at` of a stint's transcript,
 * or null when it lies outside the stint's own part.
 */
export function toPage(
  parts: readonly OwnPart[],
  stint: number,
  at: number,
): number | null {
  const part = parts[stint];
  if (!part || at < part.start || at > part.end) return null;
  return part.at + at - part.start;
}

/** Whether the conversation has more than one stint, or an imported part. */
function isChain(conversation: ConversationRef): boolean {
  return (
    conversation.marker !== undefined || (conversation.earlier?.length ?? 0) > 0
  );
}

/**
 * The agent with the newest stint of its conversation alone, whole: what
 * the features read that stay with the newest transcript, such as the word
 * completion (BRIEF.org, "The harness switch").
 */
export function newestStint<A extends Agent>(agent: A): A {
  if (!agent.conversation) return agent;
  const { marker, earlier, ...newest } = agent.conversation;
  return { ...agent, conversation: newest };
}

/** The reader's agent for stint `i`'s own part. The newest one reads on to its transcript's end. */
function ownAgent(parts: readonly OwnPart[], i: number): Agent {
  const { conversation, start, end } = parts[i] as OwnPart;
  const newest = i === parts.length - 1;
  return { conversation, own: { start, ...(!newest && { end }) } };
}

/**
 * Stint `i`'s entries with the page's offsets. A rewind back before the
 * stint's own part folds only the stint's own entries before it, not the
 * stints before: a harness rewinds only its own conversation.
 */
function placed(
  parts: readonly OwnPart[],
  i: number,
  entries: Entry[],
): Entry[] {
  const { start, at } = parts[i] as OwnPart;
  const page = (offset: number) => at + offset - start;
  return entries.map((e) => {
    if (e.kind === "rewind")
      return { ...e, at: page(e.at), after: Math.max(page(e.after), at - 1) };
    if (
      (e.kind === "prompt" || e.kind === "result") &&
      e.imageLine?.at !== undefined
    )
      return {
        ...e,
        at: page(e.at),
        imageLine: { ...e.imageLine, at: page(e.imageLine.at) },
      };
    return { ...e, at: page(e.at) };
  });
}

/**
 * The agent whose chain the page reads. Its record's model is the newest
 * stint's, under the view's name (src/server/records.ts).
 */
type ChainAgent = Agent & { runner?: { model: string | null } };

/**
 * The stints of the parts, for the page and for people.
 * lessismore: a stint names one model, the newest one its record's model
 * now, so a reply before a model switch inside a stint names the later
 * model. Revisit when the page's gutter shows a wrong model.
 */
function stintsOf(agent: ChainAgent, parts: readonly OwnPart[]): StintStart[] {
  const last = parts.length - 1;
  return parts.map((part, i) => ({
    at: part.at,
    harness: part.conversation.agent,
    model:
      (i === last
        ? agent.runner?.model
        : agent.conversation?.earlier?.[i]?.model) ?? null,
  }));
}

/**
 * The page of the chain that ends before byte `before` of the page's
 * transcript, or the newest page with null, with the chain's stints. Each
 * page comes from one stint: one that reaches the start of a stint's own
 * part ends there, and the next older page comes from the stint before. An
 * earlier stint whose transcript is gone gives one divider in its place.
 * Null as newestPage and olderPage give it, and when the newest stint's
 * transcript is gone.
 */
export const chainPage = (
  agent: ChainAgent,
  ssh: Ssh,
  before: number | null,
  signal?: AbortSignal,
): Promise<Page | null> =>
  chainSpan(
    agent,
    ssh,
    before === null ? null : { before, from: null },
    signal,
  );

/**
 * The page of the chain of a span (spanPage), or the newest page with null,
 * as chainPage. A page forward ends at the end of its stint's own part, and
 * the next one comes from the stint after.
 */
export async function chainSpan(
  agent: ChainAgent,
  ssh: Ssh,
  span: Span | null,
  signal?: AbortSignal,
): Promise<Page | null> {
  const { conversation } = agent;
  if (!conversation || agent.subagent !== undefined || !isChain(conversation))
    return span === null
      ? newestPage(agent, ssh, signal)
      : spanPage(agent, ssh, span, signal);
  const parts = await readChain(conversation, ssh, signal);
  const endOf = (p: OwnPart) => p.at + p.end - p.start;
  // An older page ends inside its stint's own part, or at its end. A newer
  // one starts inside it.
  const i =
    span === null
      ? parts.length - 1
      : "before" in span
        ? parts.findIndex((p) => p.at < span.before && span.before <= endOf(p))
        : parts.findIndex((p) => span.after < endOf(p));
  const part = parts[i];
  if (!part) return null;
  const last = i === parts.length - 1;
  const end = endOf(part);
  // The stints before can all be empty: then this one starts the page's transcript.
  const older = part.at > 0 ? part.at : null;
  const stints = stintsOf(agent, parts);
  const own = ownAgent(parts, i);
  /** An offset of the page's transcript in the stint's own transcript. */
  const inPart = (at: number) => at - part.at + part.start;
  // An earlier stint's transcript can go on after its own part, as a Codex
  // rollout does after a later resume, so its page from the end is its newest.
  // lessismore: that page reads back a whole page, also past a span's `from`,
  // and the conversation page then builds the blocks there again. Revisit
  // when a harness switch's gap shows such a jump.
  const page =
    span === null || ("before" in span && !last && span.before === end)
      ? await newestPage(own, ssh, signal)
      : "before" in span
        ? await spanPage(
            own,
            ssh,
            {
              before: inPart(span.before),
              from:
                span.from !== null && span.from > part.at
                  ? inPart(span.from)
                  : null,
            },
            signal,
          )
        : await spanPage(
            own,
            ssh,
            {
              after: inPart(Math.max(span.after, part.at)),
              // At the part's end, the page ends with the stint's own part.
              until:
                span.until !== null && span.until < end
                  ? inPart(span.until)
                  : null,
            },
            signal,
          );
  if (page)
    return {
      ...page,
      entries: placed(parts, i, page.entries),
      ...(page.usage && {
        usage: page.usage.map((u) => ({
          ...u,
          at: part.at + u.at - part.start,
        })),
      }),
      before: page.before === null ? older : part.at + page.before - part.start,
      end: part.at + page.end - part.start,
      stints,
    };
  if (last) return null;
  // The earlier stint's transcript is gone, also after the page loaded some
  // of it. A cursor comes only from an earlier page, so a null for a cursor
  // that starts no line counts the same.
  const divider: Entry = {
    kind: "divider",
    label: `${sideName(stints[i] as StintStart)}: the transcript is deleted`,
    text: "",
    time: null,
    at: part.at,
    n: 0,
  };
  return { entries: [divider], before: older, end, stints };
}

/**
 * chainPage on the agent's machine (query.ts, src/runner/queries.ts), which
 * sends the clipped page alone instead of the transcript's bytes and the
 * seed's.
 */
export const machinePage = (
  agent: ChainAgent,
  ssh: Ssh,
  before: number | null,
  signal?: AbortSignal,
): Promise<Page | null> =>
  // An agent without a transcript to read, such as one that starts, needs
  // no trip to its machine.
  readsTranscript(agent)
    ? onMachine(
        ssh,
        "page",
        { agent: chainAgent(agent), before },
        () => chainPage(agent, null, before, signal),
        signal,
      )
    : Promise.resolve(null);

/** chainSpan on the agent's machine, as machinePage. */
export const machineSpan = (
  agent: ChainAgent,
  ssh: Ssh,
  span: Span,
  signal?: AbortSignal,
): Promise<Page | null> =>
  readsTranscript(agent)
    ? onMachine(
        ssh,
        "span",
        { agent: chainAgent(agent), span },
        () => chainSpan(agent, null, span, signal),
        signal,
      )
    : Promise.resolve(null);

/** chainLine on the agent's machine, as machinePage. */
export const machineLine = (
  agent: Agent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
  previous?: number,
): Promise<Entry[] | null> =>
  readsTranscript(agent)
    ? onMachine(
        ssh,
        "line",
        { agent: chainAgent(agent), at, previous },
        () => chainLine(agent, null, at, signal, previous),
        signal,
      )
    : Promise.resolve(null);

/** Input line read by `ama agent follow` from stdin. */
export type FollowRequest = {
  agent: ChainAgent;
  from: number;
  check?: string;
  chain?: readonly string[];
  lookEvery?: number;
};

/** JSON lines printed by `ama agent follow` to stdout. */
export type FollowMessage =
  | { type: "hello" }
  | { type: "entries"; entries: Entry[]; end: number; check?: string }
  | {
      type: "end";
      reason: string;
      fresh: boolean;
      restart?: boolean;
      chain?: string[];
    };

/** Parses the first JSON line of stdin for `ama agent follow`, or null if malformed. */
export function parseFollowRequest(line: string): FollowRequest | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  const obj = data as { agent?: unknown; from?: unknown } | null;
  if (
    typeof obj !== "object" ||
    obj === null ||
    Array.isArray(obj) ||
    typeof obj.agent !== "object" ||
    obj.agent === null ||
    Array.isArray(obj.agent) ||
    typeof obj.from !== "number" ||
    !Number.isSafeInteger(obj.from) ||
    obj.from < 0
  )
    return null;
  const { agent, from, check, chain, lookEvery } = data as FollowRequest;
  return { agent: chainAgent(agent), from, check, chain, lookEvery };
}

async function* counted(
  stream: ReadableStream<Uint8Array>,
  machine: string,
  operation: string,
): AsyncIterable<Uint8Array> {
  for await (const chunk of stream) {
    countTraffic(machine, operation, 0, chunk.byteLength, 0, 0);
    yield chunk;
  }
}

/**
 * How often machineFollow writes an empty line to `ama agent follow`, and how
 * long the command waits for one before it ends: a dashboard that slept or
 * lost its network without closing the connection leaves no follow behind on
 * the machine for longer than that.
 */
export const FOLLOW_HEARTBEAT_MS = 30_000;
export const FOLLOW_SILENCE_MS = 120_000;

/**
 * Follows the agent's transcript on its machine through `ama agent follow`,
 * so only clipped entries cross the network. Runs `chainFollow` directly on
 * this machine and for agents whose transcript the dashboard does not read.
 * When a remote machine's ama lacks `ama agent follow` (exit 2 or 127 before
 * hello), ends non-fresh so the page reconnects once the next live sync
 * brings the command.
 */
export function machineFollow(
  agent: ChainAgent,
  ssh: Ssh,
  from: number,
  onEntries: (entries: Entry[], end: number, check?: string) => void,
  chain?: readonly string[],
  lookEvery = 3,
  check?: string,
): Follower {
  if (ssh === null || !readsTranscript(agent))
    return chainFollow(agent, ssh, from, onEntries, chain, lookEvery, check);
  if (!Number.isSafeInteger(from) || from < 0)
    throw new Error(`not a byte offset: ${from}`);

  let stopped = false;
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  const stopProc = () => {
    if (!proc) return;
    try {
      Promise.resolve(proc.stdin.end()).catch(() => {});
    } catch {}
    proc.kill();
  };

  const ended = (async (): Promise<Awaited<Follower["ended"]>> => {
    const machine = ssh.at(-1) ?? "local";
    const op = "following on the machine";
    const payload = `${JSON.stringify({
      agent: chainAgent(agent),
      from,
      check,
      chain,
      lookEvery: lookEvery === 3 ? undefined : lookEvery,
    })}\n`;
    const started = performance.now();
    let sawHello = false;
    let end: Awaited<Follower["ended"]> | undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    try {
      proc = Bun.spawn([...ssh, "ama", "agent", "follow"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      countTraffic(machine, op, Buffer.byteLength(payload), 0, 0, 1);
      const send = (text: string) => {
        try {
          proc?.stdin.write(text);
          Promise.resolve(proc?.stdin.flush()).catch(() => {});
        } catch {}
      };
      send(payload);
      beat = setInterval(() => {
        countTraffic(machine, op, 1, 0, 0, 0);
        send("\n");
      }, FOLLOW_HEARTBEAT_MS);
      const stderr = new Response(proc.stderr)
        .text()
        .then((text) => {
          const len = Buffer.byteLength(text);
          if (len > 0) countTraffic(machine, op, 0, len, 0, 0);
          return text;
        })
        .catch(() => "");
      for await (const line of lines(counted(proc.stdout, machine, op))) {
        if (!line) continue;
        const msg = JSON.parse(line) as FollowMessage;
        if (!sawHello) {
          if (msg.type !== "hello")
            throw new Error(`unexpected first line: ${String(msg.type)}`);
          sawHello = true;
        } else if (msg.type === "entries") {
          if (!stopped) onEntries(msg.entries, msg.end, msg.check);
        } else if (msg.type === "end") {
          const { type: _, ...result } = msg;
          end = result;
        } else {
          throw new Error(
            `unexpected line: ${String((msg as { type?: unknown }).type)}`,
          );
        }
        if (stopped) break;
      }
      const code = await proc.exited;
      if (stopped) return { reason: "stopped", fresh: false };
      if (end) return end;
      const errText = (await stderr).trim();
      if (stopped) return { reason: "stopped", fresh: false };
      if (!sawHello && (code === 2 || code === 127)) {
        return {
          reason: `${machine}'s ama has no agent follow; the next live sync brings it`,
          fresh: false,
        };
      }
      return {
        reason: `${op} ended (${code})${errText ? `: ${errText}` : ""}`,
        fresh: false,
      };
    } catch (error) {
      stopProc();
      return {
        reason: stopped ? "stopped" : errorMessage(error),
        fresh: false,
      };
    } finally {
      clearInterval(beat);
      try {
        Promise.resolve(proc?.stdin.end()).catch(() => {});
      } catch {}
      countTraffic(
        machine,
        op,
        0,
        0,
        Math.round(performance.now() - started),
        0,
      );
    }
  })();

  return {
    ended,
    stop() {
      if (stopped) return;
      stopped = true;
      stopProc();
    },
  };
}

/** What the machine's read needs of the agent: not the rest of its record, such as its profile's secrets. */
function chainAgent(agent: ChainAgent): ChainAgent {
  const { conversation, subagent, own, runner } = agent;
  return {
    conversation,
    subagent,
    own,
    runner: runner && { model: runner.model },
  };
}

/**
 * The entries of the line at byte `at` of the page's transcript, as
 * lineEntries gives them, with `previous` in the same stint. Null outside
 * the chain's own parts and in a stint whose transcript is gone.
 */
export async function chainLine(
  agent: Agent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
  previous?: number,
): Promise<Entry[] | null> {
  const { conversation } = agent;
  if (!conversation || agent.subagent !== undefined || !isChain(conversation))
    return lineEntries(agent, ssh, at, signal, previous);
  const parts = await readChain(conversation, ssh, signal);
  const found = toStint(parts, at);
  const part = found && parts[found.stint];
  if (!found || !part) return null;
  const prior =
    previous === undefined ? undefined : previous - part.at + part.start;
  const entries = await lineEntries(
    ownAgent(parts, found.stint),
    ssh,
    found.at,
    signal,
    prior,
  );
  return entries && placed(parts, found.stint, entries);
}

/**
 * Follows the newest stint's transcript from byte `from` of the page's
 * transcript, as follow does, with the page's offsets in the entries and
 * their end, and the newest stint's cursor check. A `from` outside the newest
 * stint's own part ends it fresh.
 */
export function chainFollow(
  agent: Agent,
  ssh: Ssh,
  from: number,
  onEntries: (entries: Entry[], end: number, check?: string) => void,
  chain?: readonly string[],
  lookEvery = 3,
  check?: string,
): Follower {
  const { conversation } = agent;
  if (!conversation || agent.subagent !== undefined || !isChain(conversation))
    return follow(agent, ssh, from, onEntries, chain, lookEvery, check);
  const controller = new AbortController();
  let following: Follower | undefined;
  const ended = (async (): Promise<Awaited<Follower["ended"]>> => {
    let parts: OwnPart[];
    try {
      parts = await readChain(conversation, ssh, controller.signal);
    } catch (error) {
      const stopped = controller.signal.aborted;
      return { reason: stopped ? "stopped" : String(error), fresh: false };
    }
    if (controller.signal.aborted) return { reason: "stopped", fresh: false };
    const i = parts.length - 1;
    const part = parts[i] as OwnPart;
    const found = toStint(parts, from);
    if (found?.stint !== i)
      return {
        reason: `byte ${from} lies before the newest stint`,
        fresh: true,
      };
    following = follow(
      ownAgent(parts, i),
      ssh,
      found.at,
      (entries, end, nextCheck) =>
        onEntries(
          placed(parts, i, entries),
          part.at + end - part.start,
          nextCheck,
        ),
      chain,
      lookEvery,
      check,
    );
    return following.ended;
  })();
  return {
    ended,
    stop() {
      controller.abort();
      following?.stop();
    },
  };
}

/**
 * Byte `at` of the page's transcript as a byte of the newest stint's
 * transcript, where Rewind and Edit work, or the name of the earlier stint
 * that holds it, such as "Claude Code · claude-opus-5-5". Null outside the
 * chain's own parts.
 */
export async function newestOffset(
  agent: ChainAgent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
): Promise<{ at: number } | { ranIn: string } | null> {
  const { conversation } = agent;
  if (!conversation || !isChain(conversation)) return { at };
  const parts = await readChain(conversation, ssh, signal);
  const found = toStint(parts, at);
  if (!found) return null;
  return found.stint === parts.length - 1
    ? { at: found.at }
    : { ranIn: sideName(stintsOf(agent, parts)[found.stint] as StintStart) };
}

/**
 * The outline of the chain (outline.ts): each stint's prompts at the page's
 * offsets, as chainPage places entries, and the end of the page's
 * transcript. An earlier stint whose transcript is gone, or cannot be read,
 * lists none. Null as readOutline gives it, and when the newest stint's
 * transcript is gone.
 */
export async function chainOutline(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Outline | null> {
  const { conversation } = agent;
  if (!conversation || agent.subagent !== undefined || !isChain(conversation))
    return readOutline(agent, ssh, signal);
  const parts = await readChain(conversation, ssh, signal);
  const last = parts.length - 1;
  const read = await Promise.all(
    parts.map((_, i) => {
      const outline = readOutline(ownAgent(parts, i), ssh, signal);
      // An earlier stint that cannot be read fails only its own pages.
      return i === last ? outline : outline.catch(() => null);
    }),
  );
  const newest = read[last];
  if (!newest) return null;
  const page = (i: number, offset: number) => {
    const { start, at } = parts[i] as OwnPart;
    return at + offset - start;
  };
  return {
    prompts: read.flatMap((outline, i) =>
      (outline?.prompts ?? []).map((p) => ({ ...p, at: page(i, p.at) })),
    ),
    end: page(last, newest.end),
  };
}

/** chainOutline on the agent's machine, as machinePage. */
export const machineOutline = (
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Outline | null> =>
  readsTranscript(agent)
    ? onMachine(
        ssh,
        "outline",
        { agent: chainAgent(agent) },
        () => chainOutline(agent, null, signal),
        signal,
      )
    : Promise.resolve(null);

/** What one stint hands to the next model: its harness, its model, and the entries of its own part. */
export type StintEntries = {
  harness: string;
  model: string | null;
  entries: Entry[];
};

/**
 * The active entries of the conversation's chain, per stint, oldest first,
 * unclipped: what a harness switch hands to the next model. They start at
 * the chain's newest compaction (D19): its divider, which holds the summary,
 * then what its harness kept next to the summary (keptEntries), then what
 * came after. They leave out what a rewind dropped, as the page folds it.
 * The stints before that compaction hand nothing, and are not in the list.
 * `model` is the newest stint's, which the record names.
 * lessismore: it reads each stint's transcript whole, images too, into
 * memory, and each read has runScript's time limit. Revisit when a switch
 * of a transcript with hundreds of MB of images runs out of either.
 */
export async function activeEntries(
  conversation: ConversationRef,
  model: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<StintEntries[]> {
  const parts = await readChain(conversation, ssh, signal);
  const models = [...(conversation.earlier ?? []).map((s) => s.model), model];
  const stints = await Promise.all(
    parts.map(async (part, i) => ({
      harness: part.conversation.agent,
      model: models[i] ?? null,
      // A stint whose transcript is gone hands nothing.
      ...(await ownEntries(part, ssh, signal)),
    })),
  );
  // From the stint of the newest compaction on, or all without one.
  const newest = stints.findLastIndex((s) => s.compacted);
  return stints
    .slice(Math.max(newest, 0))
    .map(({ compacted, ...stint }, i) =>
      i === 0 && compacted ? { ...stint, entries: compacted } : stint,
    );
}

/**
 * The active entries of the whole chain, per stint, oldest first, with the
 * page's offsets, and the entries of a merge of turns marked (markMerged):
 * of each stint's own part, without what a rewind dropped. A compaction
 * stays a divider: the transcript still holds the turns before it.
 */
async function chainEntries(
  conversation: ConversationRef,
  model: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ stints: StintEntries[]; end: number }> {
  const parts = await readChain(conversation, ssh, signal);
  const models = [...(conversation.earlier ?? []).map((s) => s.model), model];
  const read = await Promise.all(
    parts.map(async (part, i) =>
      placed(parts, i, (await ownEntries(part, ssh, signal)).entries),
    ),
  );
  const marked = markMerged(read.flat());
  let n = 0;
  const stints = parts.map((part, i) => {
    const count = read[i]?.length ?? 0;
    const entries = marked.slice(n, n + count);
    n += count;
    return {
      harness: part.conversation.agent,
      model: models[i] ?? null,
      entries,
    };
  });
  const last = parts.at(-1);
  return { stints, end: last ? last.at + last.end - last.start : 0 };
}

/**
 * What a merge brings of a source's conversation (BRIEF.org, "Merges"):
 * its active entries from byte `from` of its page's transcript on, per
 * stint, without what it got by a merge itself, the merges' dividers, and
 * its compactions' dividers, since the turns before a compaction stay in
 * the transcript. `upto` is the end of its page's transcript now, where
 * the next merge from it starts.
 * lessismore: a merge of a working source takes its running turn as far as
 * the transcript holds it. Revisit when a merge cuts a turn in two.
 */
export async function branchEntries(
  conversation: ConversationRef,
  model: string | null,
  from: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ stints: StintEntries[]; upto: number }> {
  const { stints, end } = await chainEntries(conversation, model, ssh, signal);
  const brought = (e: Entry) =>
    e.at >= from &&
    e.merged === undefined &&
    !(
      e.kind === "divider" &&
      (e.merge || e.mergeEnd || e.label === "Compacted")
    );
  return {
    stints: stints
      .map((stint) => ({ ...stint, entries: stint.entries.filter(brought) }))
      .filter((stint) => stint.entries.length > 0),
    upto: end,
  };
}

/**
 * Where the next merge from the agent `source` into this conversation
 * starts in the source's page transcript: the newest `upto` of a merge
 * from it that the conversation still holds, or 0. A rewind back before a
 * merge drops it, and a merge of turns without its end, which stopped
 * partway, counts as none, as markMerged counts it, so a retry brings its
 * turns again.
 * lessismore: `upto` is a byte of the source's page transcript, so after
 * an edit of the source or a rewind of Claude's to before a compaction,
 * which go on in a copy with other offsets, the next merge can skip turns
 * or bring them twice. Revisit when merges name the source's turns.
 */
export async function mergedUpto(
  conversation: ConversationRef,
  source: string,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<number> {
  const { stints } = await chainEntries(conversation, null, ssh, signal);
  const entries = stints.flatMap((s) => s.entries);
  const ended = new Set(
    entries.flatMap((e) =>
      e.kind === "divider" && e.mergeEnd ? [e.mergeEnd] : [],
    ),
  );
  let upto = 0;
  for (const e of entries) {
    if (
      e.kind === "divider" &&
      e.merge?.source.agent === source &&
      (e.merge.as === "prompt" || ended.has(e.merge.id))
    )
      upto = Math.max(upto, e.merge.upto);
  }
  return upto;
}

/**
 * The active entries of an own part, from whole lines, without the rewinds,
 * and with its newest compaction, the entries from it on (D19): its
 * divider, which holds the summary, the entries before it that the harness
 * kept for the model (keptEntries), and the entries after it. A compaction
 * right after a switch keeps lines of the imported part too, so the read
 * starts at the transcript's start, and only the kept entries come from
 * before the own part.
 */
async function ownEntries(
  part: OwnPart,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ entries: Entry[]; compacted: Entry[] | null }> {
  const none = { entries: [], compacted: null };
  const file = await source({ conversation: part.conversation }, ssh, signal);
  if (!file) return none;
  const output = await runScript(
    `${sourceScript(file)}
bytes 0 ${part.end} | LC_ALL=C grep -a -b ''`,
    ssh,
    signal,
    "reading a stint for switch",
  );
  if (output === null) return none;
  const reader = await branchReader(file, 0, ssh, signal);
  const all: Entry[] = [];
  const parsedLines: { line: unknown; entries: Entry[] }[] = [];
  const lines: Lines = { ids: new Map(), compactions: [] };
  for (const row of output.split("\n")) {
    const colon = row.indexOf(":");
    if (colon === -1) continue; // the empty rest after the last newline
    const at = Number(row.slice(0, colon));
    // A size of 0: the line came whole, so it parses also above LINE_BYTES.
    const parsed = await reader(at, row.slice(colon + 1), 0);
    all.push(...parsed.entries);
    parsedLines.push({ line: parsed.line, entries: parsed.entries });
    const line = parsed.line as Line | undefined;
    const id = line?.uuid ?? line?.id;
    if (typeof id === "string")
      lines.ids.set(id, { at, parent: line?.parentUuid ?? line?.parentId });
    // Claude Code's compact boundary, Pi's compaction, and Codex's compacted line.
    if (
      (line?.type === "system" && line.subtype === "compact_boundary") ||
      line?.type === "compaction" ||
      line?.type === "compacted"
    )
      lines.compactions.push({ at, line });
  }
  const ranges = rewindRanges(all);
  const active = all.filter(
    (e) =>
      e.kind !== "rewind" && !ranges.some((r) => r.after < e.at && e.at < r.at),
  );
  const entries = active.filter((e) => e.at >= part.start);
  // Each parser labels a compaction's divider "Compacted".
  const isCompaction = (e: Entry) =>
    e.kind === "divider" && e.label === "Compacted";
  const from = active.findLastIndex(
    (e) => e.at >= part.start && isCompaction(e),
  );
  const divider = active[from];
  const load = async (used: Entry[]) => {
    const keptSet = new Set(used);
    await loadAntigravityImages(
      file,
      parsedLines.filter((p) => p.entries.some((e) => keptSet.has(e))),
      ssh,
      signal,
      { maxBytes: ENTRY_BYTES, defer: false },
    );
  };
  if (!divider) {
    await load(entries);
    return { entries, compacted: null };
  }
  // Claude Code's boundary is the line before its summary's.
  const compaction = lines.compactions.findLast((c) => c.at <= divider.at);
  // The kept range can hold an older compaction, as Pi's can, whose
  // summary the newest one replaces.
  // lessismore: kept entries of the imported part go on under the
  // compacting stint's harness and model. Revisit when a writer needs the
  // harness that wrote each one.
  const kept = compaction
    ? keptEntries(
        part.conversation.agent,
        compaction.line,
        active.slice(0, from),
        lines,
      ).filter((e) => !isCompaction(e))
    : [];
  const compacted = [divider, ...kept, ...active.slice(from + 1)];
  await load(compacted);
  return {
    entries,
    compacted,
  };
}

/** The fields of a transcript line that keptEntries reads, of all formats. */
type Line = {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  id?: string;
  parentId?: string | null;
  // Claude Code's compact boundary
  compactMetadata?: {
    preservedMessages?: { uuids?: unknown };
    preservedSegment?: { headUuid?: string; tailUuid?: string };
  };
  // Pi's compaction
  firstKeptEntryId?: string;
  // Codex's compacted line
  payload?: { replacement_history?: unknown };
};

/** What ownEntries keeps of the lines it read: each line ID with its place and parent, and the compaction lines. */
type Lines = {
  ids: Map<string, { at: number; parent: unknown }>;
  compactions: { at: number; line: Line }[];
};

/**
 * The entries before a compaction that its harness kept for the model next
 * to the summary, in their order:
 * - Claude Code: the lines that the compact boundary names, as a list, or
 *   as a segment from its tail up its parents to its head.
 * - Pi: the entries from the compaction's firstKeptEntryId on.
 * - Codex: the prompts whose text a user message of the replacement
 *   history copies. Codex cuts a long one in its middle, and that one finds
 *   no prompt. Its other messages are its own context and the summary.
 *   lessismore: the prompts of an imported part are injected items, which
 *   make no prompt entries, so a Codex compaction right after a switch
 *   hands none of them on. Revisit when the parser reads injected items.
 */
function keptEntries(
  format: string,
  compaction: Line,
  before: Entry[],
  lines: Lines,
): Entry[] {
  const at = (id: unknown) =>
    typeof id === "string" ? lines.ids.get(id)?.at : undefined;
  switch (format) {
    case "claude": {
      const { preservedMessages, preservedSegment } =
        compaction.compactMetadata ?? {};
      let uuids: unknown[] = [];
      if (Array.isArray(preservedMessages?.uuids)) {
        uuids = preservedMessages.uuids;
      } else if (preservedSegment) {
        const walked: string[] = [];
        let id: unknown = preservedSegment.tailUuid;
        while (typeof id === "string" && !walked.includes(id)) {
          walked.push(id);
          if (id === preservedSegment.headUuid) {
            uuids = walked;
            break;
          }
          id = lines.ids.get(id)?.parent;
        }
      }
      const kept = new Set(uuids.map(at));
      return before.filter((e) => kept.has(e.at));
    }
    case "pi": {
      const first = at(compaction.firstKeptEntryId);
      return first === undefined ? [] : before.filter((e) => e.at >= first);
    }
    case "codex": {
      const history = compaction.payload?.replacement_history;
      const texts = (Array.isArray(history) ? history : []).flatMap(userText);
      // From the newest back, each copy names the newest prompt before the last found.
      const kept: Entry[] = [];
      let i = before.length;
      for (const text of texts.toReversed()) {
        const found = before.findLastIndex(
          (e, n) => n < i && e.kind === "prompt" && promptText(e) === text,
        );
        if (found === -1) continue;
        kept.unshift(before[found] as Entry);
        i = found;
      }
      return kept;
    }
    default:
      return [];
  }
}

/** The text of a Codex user message, without the tags around its images. */
function userText(item: unknown): string[] {
  const { type, role, content } = (item ?? {}) as {
    type?: string;
    role?: string;
    content?: { type?: string; text?: unknown }[];
  };
  if (type !== "message" || role !== "user" || !Array.isArray(content))
    return [];
  const texts = content.flatMap((b) =>
    b.type === "input_text" &&
    typeof b.text === "string" &&
    !/^(<image( name=[^>]*)?>|<\/image>)$/.test(b.text)
      ? [b.text]
      : [],
  );
  return [texts.join("\n")];
}

/** A prompt's text as its transcript holds it, with the marker of a branch's start and Clippy's view block. */
function promptText(e: Extract<Entry, { kind: "prompt" }>): string {
  const text = e.view === undefined ? e.text : viewPrefix(e.view) + e.text;
  return e.branchStart === undefined
    ? text
    : branchStartPrefix(e.branchStart) + text;
}
