// The family of an agent (BRIEF.org, "The family"): GET /api/branches, and
// the place where two branches' lines part, which a merge needs.
//
// Each agent's conversation holds its whole line: its parents' turns that
// it shares, and its own. So the family reads each agent's conversation
// once, and a branch shares the leading turns that read the same as its
// parent's, up to the turns that its record's link names
// (src/conversation/turns.ts). A part that a rewind dropped is a line too:
// the turns before the rewind, then the dropped ones. A branch whose shared
// turns lie in a part that its parent dropped later hangs off that part.
//
// A turn belongs to the line that owns it: the topmost line that holds it.
// So a branch's parent in the answer is the line that owns its branch point,
// which for a fork at a shared turn is an ancestor of its record's parent.

import type { Turn } from "../conversation/turns.ts";
import {
  foldTurns,
  type MergeAt,
  readWhole,
  sameTurns,
  splitRewinds,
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
}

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
  /** All turns of the line, the shared ones first, in the offsets of `conversation`. */
  turns: Turn[];
  merges: MergeAt[];
  /** The line it left and how many turns it may share: the record's link, or the rewound agent. */
  link: BranchLink | null;
  /** Its dropped parts, which a branch can hang off. */
  dropped: Line[];
  /** When it began, for the order of siblings. */
  since: number;
  /** Filled by resolve(). */
  parent: Line | null;
  shared: number;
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
  const lines = await Promise.all(
    family.map((m) => readLine(deps, target, m, signal)),
  );
  const byId = new Map<string, Line>();
  for (const line of lines) {
    byId.set(line.id, line);
    for (const part of line.dropped) byId.set(part.id, part);
  }
  for (const line of byId.values()) resolve(line, byId);
  return { target, lines: ordered(byId) };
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

/** Reads an agent's conversation into its line and the lines of its dropped parts. */
async function readLine(
  deps: FamilyDeps,
  target: Target,
  member: Member,
  signal?: AbortSignal,
): Promise<Line> {
  const { record } = member;
  const { reader } = deps;
  const whole = record.conversation
    ? await readWhole((before) =>
        before === null
          ? reader.newestPage(record, target.ssh, signal)
          : reader.olderPage(record, target.ssh, before, signal),
      )
    : null;
  const { active, dropped } = splitRewinds(
    whole ?? { entries: [], usage: [] },
    record.runner.rewind,
  );
  const { turns, merges } = foldTurns(active.entries, active.usage);
  const line: Line = {
    id: record.id,
    member,
    conversation: record.id,
    turns,
    merges,
    link: record.runner.branch ?? null,
    dropped: [],
    since: record.createdAt ?? 0,
    parent: null,
    shared: 0,
  };
  line.dropped = dropped.map(({ at, after, history }) => {
    const own = foldTurns(history.entries, history.usage);
    const kept = own.turns.filter((t) => t.prompt.at <= after).length;
    return {
      id: `${record.id}@${at}`,
      member: null,
      conversation: record.id,
      turns: own.turns,
      merges: own.merges,
      link: { parent: record.id, turns: kept },
      dropped: [],
      since: Date.parse(own.turns[kept]?.prompt.time ?? "") || 0,
      parent: null,
      shared: 0,
    };
  });
  return line;
}

/**
 * Finds the line's parent and its shared turns: the record's parent, or the
 * part that the parent dropped which shares more, and then the line that
 * owns the turn after which it left.
 */
function resolve(line: Line, lines: Map<string, Line>, seen = new Set<Line>()) {
  if (line.parent || !line.link || seen.has(line)) return;
  seen.add(line);
  const parent = lines.get(line.link.parent);
  if (!parent) return;
  resolve(parent, lines, seen);
  const most = line.link.turns;
  let base = parent;
  let shared = sameTurns(line.turns, parent.turns, most);
  for (const part of parent.dropped) {
    if (part === line) continue;
    resolve(part, lines, seen);
    const n = sameTurns(line.turns, part.turns, most);
    if (n > shared) [base, shared] = [part, n];
  }
  line.shared = shared;
  line.parent = ownerOf(base, shared);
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

/**
 * The line's own turns: those after the shared ones. A Claude fork has no
 * transcript before its first prompt, and until then the reader shows its
 * parent's whole conversation, so a branch's turn from before its fork that
 * reads as its parent's turn of the same number is none of its own.
 */
function ownTurns(line: Line): { turn: Turn; number: number }[] {
  const since = line.member && line.link ? line.since : 0;
  const theirs = line.parent?.turns ?? [];
  return line.turns
    .map((turn, i) => ({ turn, number: i + 1 }))
    .slice(line.shared)
    .filter(
      ({ turn, number }) =>
        !(Date.parse(turn.prompt.time ?? "") < since) ||
        theirs[number - 1]?.prompt.text.trim() !== turn.prompt.text.trim(),
    );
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
            after,
            source: from ? from.id : null,
            sourceName: source.name,
            way,
            through: from
              ? from.turns.filter((t) => t.prompt.at < upto).length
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
 * turn after it. Null when the family holds either agent not.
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
  return { turn, from: s.turns[turn]?.prompt.at ?? null };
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
    path[i] ? (path[i] as Line).shared : (path[i - 1] as Line).turns.length;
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
