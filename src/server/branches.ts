// The family of an agent (BRIEF.org, "The family"): GET /api/branches, and
// the place where two branches' lines part, which a merge needs.
//
// Each agent's conversation holds its line: its parents' turns that it
// shares, and its own. So the family reads each agent's conversation once,
// and a branch shares the leading turns that read the same as its parent's,
// up to the turns that its record's link names (src/conversation/turns.ts).
// A part that a rewind dropped is a line too: the turns before the rewind,
// then the dropped ones. A branch whose shared turns lie in a part that its
// parent dropped later hangs off that part.
//
// A conversation can start late in its line: Claude Code forks a
// conversation after a compaction into a copy that starts at the
// compaction. Such a line lacks its first turns (`skipped`), and shares
// them with its parent on the word of its record's link.
//
// A turn belongs to the line that owns it: the topmost line that holds it.
// So a branch's parent in the answer is the line that owns its branch point,
// which for a fork at a shared turn is an ancestor of its record's parent.

import { onMachine } from "../conversation/query.ts";
import { READ_TIMEOUT_MS } from "../conversation/read.ts";
import {
  applyTurnsDelta,
  type LineTurns,
  type MergeAt,
  readTurns,
  sameTurn,
  sameTurns,
  type Turn,
  type TurnsDelta,
  type TurnsHave,
} from "../conversation/turns.ts";
import type { BranchLink, Harness } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { blockPart, type Linked } from "../view/agent-links.ts";
import {
  type BranchJson,
  type EntryRef,
  type FamilyJson,
  parseBranchesQuery,
  type TurnJson,
} from "../view/branches.ts";
import {
  closedAddress,
  conversationAddress,
  type Status,
  statusOf,
} from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import type { Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";

/** What the family's read needs of the server. */
export interface FamilyDeps {
  store: Store;
  closed: ClosedList;
  reader: Pick<ConversationReader, "newestPage" | "olderPage">;
  /** The members' turns of the last reads, which the server keeps across them. */
  turns: FamilyTurns;
}

/** Each member's turns as its family last read them, with their stamp and digests for `turns-since`. */
export interface KeptTurns {
  stamp: string;
  turns: LineTurns | null;
  /** Digests of `turns` for remote `turns-since` queries; null for local reads. */
  have: TurnsHave | null;
}

/** Each member's turns as its family last read them, by machine and agent, with what they were read at. */
export type FamilyTurns = Map<string, KeptTurns>;

/** An agent of the family, open or closed, as the store or the closed list knows it. */
interface Member {
  record: RecordView;
  status: Status | "closed";
}

/** A line of the family: an agent's whole line, or a part that a rewind dropped. */
interface Line {
  id: string;
  member: Member | null;
  /** The agent whose conversation holds the turns. */
  conversation: string;
  /**
   * The turns of the line that its conversation holds, the shared ones
   * first, in the offsets of `conversation`: all of them, but for the first
   * `skipped` of a line that starts late.
   */
  turns: Turn[];
  /** Whether the conversation starts with a compaction, so in the middle of its line. */
  late: boolean;
  merges: MergeAt[];
  /**
   * The line it left and how many turns of that line's conversation it may
   * share: the record's link, or the rewound agent.
   */
  link: BranchLink | null;
  /** Its dropped parts, which a branch can hang off. */
  dropped: Line[];
  /** When it began, for the order of siblings. */
  since: number;
  /** Filled by resolve(). The turns count from the line's first, also those that `conversation` lacks. */
  parent: Line | null;
  shared: number;
  skipped: number;
}

/** The line's turn of that number, from 1, or undefined when it has none or its conversation lacks it. */
const turnOf = (line: Line, number: number): Turn | undefined =>
  line.turns[number - 1 - line.skipped];

/** How many turns the line holds, with those that its conversation lacks. */
const turnsOf = (line: Line): number => line.skipped + line.turns.length;

/** The turns that the part's rewind dropped. */
const droppedTurns = (part: Line): Turn[] =>
  part.turns.slice(part.link?.turns ?? 0);

/** Whether two dropped parts are one rewind, as a branch's copy of its parent's conversation holds the parent's. */
function samePart(a: Line, b: Line): boolean {
  const [da, db] = [droppedTurns(a), droppedTurns(b)];
  return (
    a.since === b.since &&
    da.length === db.length &&
    sameTurns(da, db, da.length) === da.length
  );
}

/** A family as the server reads it: its lines by key, the root first. */
export interface Family {
  target: Target;
  lines: Map<string, Line>;
}

/**
 * Reads the family of the agent `agentId` of the machine, open or closed,
 * or null when the machine knows no such agent.
 */
export async function readFamily(
  deps: FamilyDeps,
  target: Target,
  agentId: string,
  signal?: AbortSignal,
  fresh = false,
): Promise<Family | null> {
  const members = membersOf(deps, target);
  if (!members.has(agentId)) return null;
  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    let at = id;
    for (;;) {
      seen.add(at);
      const up = members.get(at)?.record.runner.branch?.parent;
      if (!up || !members.has(up) || seen.has(up)) return at;
      at = up;
    }
  };
  const root = rootOf(agentId);
  const family = [...members.values()].filter(
    (m) => rootOf(m.record.id) === root,
  );
  // A member keeps the turns of the last read while its conversation, its
  // rewind, its seq, and its last activity stay the same, unless the ask is
  // `fresh`: a page's first ask, one after a change that only the transcript
  // shows (the last activity follows it seconds later), and a merge. One
  // query reads the others on the machine, one at a time, each in the time
  // of one read.
  const { reader, turns: kept } = deps;
  const keyOf = (m: Member) => `${target.id} ${m.record.id}`;
  const stampOf = ({ record }: Member) =>
    JSON.stringify([
      record.conversation?.value ?? null,
      record.runner.rewind,
      record.seq,
      deps.store.agent(target.id, record.id)?.lastActivity ?? null,
    ]);
  // Stamps are taken before the read, so a change during it reads again.
  const stamps = family.map(stampOf);
  const stale = family.filter(
    (m, i) =>
      m.record.conversation &&
      (fresh || kept.get(keyOf(m))?.stamp !== stamps[i]),
  );
  const read = stale.length
    ? await readStaleTurns(stale, target, reader, kept, keyOf, signal)
    : [];
  for (const [i, m] of stale.entries()) {
    const next = read[i] ?? { turns: null, have: null };
    kept.set(keyOf(m), {
      stamp: stamps[family.indexOf(m)] ?? "",
      ...next,
    });
  }
  const lines = family.map((m) =>
    lineOf(
      m,
      m.record.conversation ? (kept.get(keyOf(m))?.turns ?? null) : null,
    ),
  );
  // A branch's conversation is a copy of its parent's, with the parts that
  // the parent dropped before the fork: those are the parent's alone.
  const agents = new Map(lines.map((line) => [line.id, line]));
  const own = lines.map((line) => {
    const theirs = agents.get(line.link?.parent ?? "")?.dropped ?? [];
    return line.dropped.filter((p) => !theirs.some((t) => samePart(p, t)));
  });
  lines.forEach((line, i) => {
    line.dropped = own[i] ?? [];
  });
  const byId = new Map<string, Line>();
  for (const line of lines) {
    byId.set(line.id, line);
    for (const part of line.dropped) byId.set(part.id, part);
  }
  for (const line of byId.values()) resolve(line, byId);
  return { target, lines: ordered(byId) };
}

/**
 * Reads the turns of stale members: directly for this machine (no digests),
 * or over SSH via `turns-since` (falling back to `turns`, then remote
 * `reader` pages for older machines).
 */
async function readStaleTurns(
  stale: readonly Member[],
  target: Target,
  reader: FamilyDeps["reader"],
  kept: FamilyTurns,
  keyOf: (m: Member) => string,
  signal?: AbortSignal,
): Promise<{ turns: LineTurns | null; have: TurnsHave | null }[]> {
  const readViaReader = () =>
    Promise.all(
      stale.map(({ record }) =>
        readTurns(
          (before) =>
            before === null
              ? reader.newestPage(record, target.ssh, signal)
              : reader.olderPage(record, target.ssh, before, signal),
          record.runner.rewind,
        ),
      ),
    );
  if (target.ssh === null) {
    return (await readViaReader()).map((turns) => ({ turns, have: null }));
  }
  const timeout = READ_TIMEOUT_MS * stale.length;
  // Snapshot held turns before awaiting so each delta merges into the exact
  // turns whose digests the machine verified.
  const held = stale.map((m) => {
    const prev = kept.get(keyOf(m));
    return prev?.turns && prev.have
      ? { turns: prev.turns, have: prev.have }
      : null;
  });
  const deltas = await onMachine<(TurnsDelta | null)[]>(
    target.ssh,
    "turns-since",
    stale.map((m, i) => ({
      agent: { conversation: m.record.conversation },
      rewind: m.record.runner.rewind,
      have: held[i]?.have ?? null,
    })),
    async () => {
      const whole = await onMachine(
        target.ssh,
        "turns",
        stale.map(({ record }) => ({
          agent: { conversation: record.conversation },
          rewind: record.runner.rewind,
        })),
        readViaReader,
        signal,
        timeout,
      );
      return whole.map((line) => (line ? { from: 0, ...line } : null));
    },
    signal,
    timeout,
  );
  return stale.map((_, i) => {
    const delta = deltas[i] ?? null;
    return delta
      ? applyTurnsDelta(held[i] ?? null, delta)
      : { turns: null, have: null };
  });
}

/** The open agents of the machine, hidden sub-agents too, and its closed ones. */
function membersOf(deps: FamilyDeps, target: Target): Map<string, Member> {
  const members = new Map<string, Member>();
  for (const entry of deps.closed.saved()) {
    if (entry.target === target.id) {
      members.set(entry.record.id, { record: entry.record, status: "closed" });
    }
  }
  for (const record of deps.store.records(target.id)) {
    const view = deps.store.agent(target.id, record.id);
    const status: Status = view
      ? statusOf(view)
      : record.status === "idle"
        ? "unsummarized"
        : record.status;
    members.set(record.id, { record, status });
  }
  return members;
}

/** The agent's line, with the lines of its dropped parts, from its conversation's turns. */
function lineOf(member: Member, read: LineTurns | null): Line {
  const { record } = member;
  const { turns, merges, late, dropped } = read ?? NO_TURNS;
  const line: Line = {
    id: record.id,
    member,
    conversation: record.id,
    turns,
    late,
    merges,
    link: record.runner.branch ?? null,
    dropped: [],
    since: record.createdAt ?? 0,
    parent: null,
    shared: 0,
    skipped: 0,
  };
  line.dropped = dropped.map((part) => {
    const kept = part.turns.filter((t) => t.prompt.at <= part.after).length;
    return {
      id: `${record.id}@${part.at}`,
      member: null,
      conversation: record.id,
      turns: part.turns,
      late: part.late,
      merges: part.merges,
      link: { parent: record.id, turns: kept },
      dropped: [],
      since: Date.parse(part.turns[kept]?.prompt.time ?? "") || 0,
      parent: null,
      shared: 0,
      skipped: 0,
    };
  });
  return line;
}

const NO_TURNS: LineTurns = { turns: [], merges: [], late: false, dropped: [] };

/**
 * Finds the line's parent and its shared turns: the record's parent, or the
 * part that the parent dropped which shares more, and then the line that
 * owns the turn after which it left.
 *
 * A line that starts late holds its shared turns only from some turn on.
 * Its first turns then read as the base's turns from that one on, and the
 * place with the most such turns says how many the line lacks. With no such
 * turn, the line lacks all that its link names.
 */
function resolve(line: Line, lines: Map<string, Line>, seen = new Set<Line>()) {
  if (line.parent || !line.link || seen.has(line)) return;
  seen.add(line);
  const parent = lines.get(line.link.parent);
  if (!parent) return;
  resolve(parent, lines, seen);
  // The link counts the turns of the parent's conversation.
  const most = parent.skipped + line.link.turns;
  let best = { base: parent, skipped: 0, same: 0 };
  for (const base of [parent, ...parent.dropped]) {
    if (base === line) continue;
    resolve(base, lines, seen);
    for (let skipped = line.late ? most : 0; skipped >= 0; skipped--) {
      let same = 0;
      while (
        skipped + same < most &&
        sameTurn(line.turns[same], turnOf(base, skipped + same + 1))
      )
        same++;
      if (same > best.same) best = { base, skipped, same };
    }
  }
  line.skipped = best.same || !line.late ? best.skipped : most;
  line.shared = line.skipped + best.same;
  line.parent = ownerOf(best.base, line.shared);
}

/** The line that owns the turn `n` of the line: the topmost that holds it. */
function ownerOf(line: Line, n: number): Line {
  let at = line;
  while (at.parent && n <= at.shared) at = at.parent;
  return at;
}

/** The lines, the root first and each after its parent, siblings oldest first. */
function ordered(lines: Map<string, Line>): Map<string, Line> {
  const all = [...lines.values()].sort(
    (a, b) => a.since - b.since || a.id.localeCompare(b.id),
  );
  const out = new Map<string, Line>();
  const visit = (line: Line) => {
    out.set(line.id, line);
    for (const child of all) if (child.parent === line) visit(child);
  };
  for (const line of all) if (!line.parent) visit(line);
  return out;
}

/** The line's own turns: those after the shared ones. */
function ownTurns(line: Line): { turn: Turn; number: number }[] {
  return line.turns
    .map((turn, i) => ({ turn, number: line.skipped + i + 1 }))
    .slice(line.shared - line.skipped);
}

/** The family as GET /api/branches answers it. */
export function familyJson(family: Family, asked: string): FamilyJson {
  const { target, lines } = family;
  const branches = [...lines.values()].map((line): BranchJson => {
    const record = line.member?.record;
    // A dropped part takes the window of the agent that rewound.
    const window =
      lines.get(line.conversation)?.member?.record.runner.context?.window ??
      null;
    const inherited = new Set(line.parent?.merges.map((m) => m.entry.merge.id));
    return {
      id: line.id,
      agent: record
        ? {
            name: record.name ?? record.id,
            harness: record.harness as Harness,
            model: record.runner.model,
            status: line.member?.status ?? "closed",
            address:
              line.member?.status === "closed"
                ? closedAddress(target.label, record.id)
                : conversationAddress(target.label, record.id),
          }
        : null,
      conversation: line.conversation,
      parent: line.parent?.id ?? null,
      shared: line.shared,
      turns: ownTurns(line).map(({ turn, number }) =>
        turnJson(turn, number, window),
      ),
      merges: line.merges
        .filter((m) => !inherited.has(m.entry.merge.id))
        .map(({ entry, after }) => {
          const { source, way, upto } = entry.merge;
          const from = lines.get(source.agent);
          return {
            entry: entryRef(entry),
            time: Date.parse(entry.time ?? "") || null,
            after: line.skipped + after,
            source: from ? from.id : null,
            sourceName: source.name,
            way,
            through: from
              ? from.skipped +
                from.turns.filter((t) => t.prompt.at < upto).length
              : 0,
          };
        }),
    };
  });
  return { machine: target.label, asked, branches };
}

function turnJson(turn: Turn, number: number, window: number | null): TurnJson {
  const { prompt, replies, context } = turn;
  const size = context?.window ?? window;
  return {
    number,
    prompt: entryRef(prompt),
    merge: prompt.kind === "divider" ? prompt.merge.id : null,
    time: Date.parse(prompt.time ?? "") || null,
    text: firstLine(prompt.text),
    replies: replies.map((r) => ({
      ...entryRef(r),
      time: Date.parse(r.time ?? "") || null,
      text: firstLine(r.text),
      final: r.final,
    })),
    context: context && size ? context.tokens / size : null,
  };
}

const entryRef = (entry: Linked): EntryRef => ({
  at: entry.at,
  n: entry.n,
  block: blockPart(entry) ?? null,
});

const firstLine = (text: string) =>
  text.trim().split("\n", 1)[0]?.slice(0, 200) ?? "";

/**
 * Where the source's line parts from the target's, for a merge of the
 * source into the target: the source's turn number after which its turns
 * are not in the target's conversation, and the byte of the source's page
 * transcript where its next turn starts, or null when the source has no
 * turn after it. Null when the family holds either agent not. A source
 * that starts late brings at most what its conversation holds.
 */
export function lineSplit(
  family: Family,
  source: string,
  target: string,
): { turn: number; from: number | null } | null {
  const s = family.lines.get(source);
  const t = family.lines.get(target);
  if (!s || !t) return null;
  const turn = commonTurns(s, t);
  const next = s.turns[Math.max(0, turn - s.skipped)];
  return { turn, from: next?.prompt.at ?? null };
}

/** How many leading turns two lines of a family hold both. */
function commonTurns(a: Line, b: Line): number {
  // Each line is its owner's turns up to where it left, then its own.
  const up = (line: Line) => {
    const path: Line[] = [];
    for (let at: Line | null = line; at; at = at.parent) path.unshift(at);
    return path;
  };
  const pa = up(a);
  const pb = up(b);
  let i = 0;
  while (pa[i] && pa[i] === pb[i]) i++;
  // pa[i - 1] is the lowest common line. A line below it leaves it after
  // its shared turns; the line itself holds all of its own turns.
  const leaves = (path: Line[]) =>
    path[i] ? (path[i] as Line).shared : turnsOf(path[i - 1] as Line);
  return Math.min(leaves(pa), leaves(pb));
}

/** GET /api/branches?agent=<machine>:<agent ID>. */
export async function answerBranches(
  req: Request,
  deps: FamilyDeps,
  targets: readonly Target[],
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const query = parseBranchesQuery(new URL(req.url).searchParams, targets);
  if ("errors" in query) return errorResponse(400, query.errors.join("; "));
  try {
    const family = await readFamily(
      deps,
      query.machine,
      query.agentId,
      req.signal,
      new URL(req.url).searchParams.get("fresh") === "1",
    );
    if (!family) {
      return errorResponse(
        404,
        `${query.machine.label} knows no agent ${query.agentId}`,
      );
    }
    return Response.json(familyJson(family, query.agentId));
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}
