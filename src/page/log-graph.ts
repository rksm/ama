// The graph of the log (BRIEF.org, "The log"), without DOM code, as
// layout.ts is: it turns a family's answer (src/view/branches.ts), the
// tab's side chats, the level, and the folds into rows and lanes.
//
// A lane is a branch: the root, a branch with an agent, a part that a
// rewind dropped, or a side chat of the tab. Its rows are its own turns'
// prompts and the merges into it, at level 3 its replies too, and at level
// 1 only the rows where lanes start, part, meet, and end. A fired wait's
// prompt (ama wait) shows only there at every level, since agents fire
// many waits, which would bury the other prompts. The rows of all
// lanes go oldest first, by time: a lane's rows keep their order, and a
// lane's first row comes after the row that it left from. A side chat has
// no time, since the tab keeps none, so its rows come last.
//
// Each lane with rows of its own takes a column: the root the first, and
// the others the leftmost one that is free from the row where the lane
// leaves its parent to its last row, or to the last merge of it into
// another lane. A branch that took no turn yet has a row of its own after
// its branch point. A folded lane keeps its newest row, and the lanes that
// left it hide.

import type { MergeWay } from "../conversation/marker.ts";
import type { SideExchange } from "../shared/side.ts";
import type {
  BranchAgentJson,
  BranchJson,
  EntryRef,
  FamilyJson,
  MergeJson,
  TurnJson,
} from "../view/branches.ts";
import { readFiredPrompt } from "../view/waits.ts";

export type Level = 1 | 2 | 3;

export type LaneKind = "root" | "branch" | "rewound" | "side";

export interface Lane {
  /** The branch's key in the family, or "<agent ID>~side" for a side chat. */
  id: string;
  /**
   * The lane's key across answers, which its folds and its rows' keys use:
   * its ID, or for a rewound part "<conversation>~rewound@<offset>", with
   * the offset of its first prompt. A rewound part's ID moves while no turn
   * followed its rewind.
   */
  key: string;
  kind: LaneKind;
  /** The agent's name, "rewound", or "btw". */
  name: string;
  /** The agent, or null for a rewound part and a side chat. */
  agent: BranchAgentJson | null;
  /** The ID of the agent whose conversation page shows the lane's rows. */
  conversation: string;
  /** That page, or null when the family names none. */
  page: string | null;
  /** The lane that it left, or null for the root. */
  parent: Lane | null;
  /** The turn of its parent's line after which it left: 0 for the root, and the parent's newest for a side chat. */
  shared: number;
  /** The color of a branch with an agent, 1 to 6 by age, and 0 for the root, a rewound part, and a side chat. */
  color: number;
  /** Its column, or null for a lane without rows of its own. */
  column: number | null;
  folded: boolean;
  /** How many turns of its own it has, which a folded lane's label names. */
  turns: number;
  /** Its rows, oldest first. */
  rows: Row[];
  /** The row of its parent's lane that it left from, or null for the root. */
  from: Row | null;
  /** Its newest row, or its branch point while it has none. */
  tip: Row | null;
  /** The rows of other lanes that merge from it. */
  merges: Row[];
  /** The index of the row where its rails start: its branch point, or its first row. */
  start: number;
  /** The index of its last row, or of the last merge from it, or -1. */
  end: number;
}

/** A start is the row of a branch that took no turn yet, after its branch point. */
export type RowKind = "prompt" | "reply" | "merge" | "side" | "start";

export interface Row {
  /** The row's key in the graph, which stays across levels and answers: "<lane key>#<at>.<n>", "<lane key>#side<i>" for a side chat's row, or "<lane key>#start". */
  key: string;
  lane: Lane;
  kind: RowKind;
  /** The turn along the lane's line that the row belongs to, or that a merge follows. */
  number: number;
  /** In ms since the epoch, or null. */
  time: number | null;
  /** The first line of the prompt or the reply, or the side question. */
  text: string;
  /** The row's entry in its lane's conversation, or null for a side chat's row and a start. */
  entry: EntryRef | null;
  /** The share of the model's window that the turn took, for a prompt's row (-1 to 1), or null. */
  context: number | null;
  /** For a merge's row: the source's key in the family, its lane while that shows, its name, and the way. */
  merge: {
    from: string | null;
    source: Lane | null;
    name: string;
    way: MergeWay;
  } | null;
  /** The lanes whose tip is this row, whose labels it shows. */
  labels: Lane[];
  /** The lanes that leave after this row. */
  leaves: Lane[];
  /** Its place among the graph's rows. */
  index: number;
}

export interface Graph {
  lanes: Lane[];
  rows: Row[];
  /** How many columns the rails take. */
  columns: number;
}

/**
 * The side chats of the tab, by the ID of the agent that they ask: the
 * questions and answers, and the offset of the block where the chat was
 * asked, or null for the agent's newest block.
 */
export type SideChats = ReadonlyMap<
  string,
  { exchanges: readonly SideExchange[]; at: number | null }
>;

/** The rows of the lane of `branch` at level 3, with what each turn took of the context. */
function laneRows(
  lane: Lane,
  branch: BranchJson,
  contextBefore: number | null,
): Row[] {
  const row = (
    kind: RowKind,
    number: number,
    entry: EntryRef,
    time: number | null,
    text: string,
  ): Row => ({
    key: `${lane.key}#${entry.at}.${entry.n}`,
    lane,
    kind,
    number,
    time,
    text,
    entry,
    context: null,
    merge: null,
    labels: [],
    leaves: [],
    index: -1,
  });
  const rows: Row[] = [];
  const sameEntry = (a: EntryRef, b: EntryRef) => a.at === b.at && a.n === b.n;
  const edge = (merge: MergeJson): Row["merge"] => ({
    from: merge.source,
    source: null,
    name: merge.sourceName,
    way: merge.way,
  });
  // A merge as a prompt is its turn's row (TurnJson.merge); a merge of turns
  // as history is a row of its own after the turn before it.
  const asPrompt = (turn: TurnJson) =>
    turn.merge === null
      ? undefined
      : branch.merges.find((merge) => sameEntry(merge.entry, turn.prompt));
  const prompts = new Set(branch.turns.map(asPrompt));
  const mergesAfter = (number: number) =>
    branch.merges
      .filter((merge) => merge.after === number && !prompts.has(merge))
      .map((merge) => ({
        ...row("merge", number, merge.entry, merge.time, ""),
        merge: edge(merge),
      }));
  rows.push(...mergesAfter(branch.shared));
  let before = contextBefore;
  for (const turn of branch.turns) {
    const merge = asPrompt(turn);
    const prompt = row(
      merge ? "merge" : "prompt",
      turn.number,
      turn.prompt,
      turn.time,
      turn.text,
    );
    if (merge) prompt.merge = edge(merge);
    if (turn.context !== null && before !== null)
      prompt.context = turn.context - before;
    before = turn.context;
    rows.push(prompt);
    for (const reply of turn.replies)
      if (reply.final)
        rows.push(row("reply", turn.number, reply, reply.time, reply.text));
    rows.push(...mergesAfter(turn.number));
  }
  return rows;
}

/** The share of the window that the line of `lane` held after its turn `number`, or null. */
function contextAt(
  family: FamilyJson,
  id: string | null,
  number: number,
): number | null {
  const branch = family.branches.find((b) => b.id === id);
  if (!branch) return null;
  if (number <= branch.shared) return contextAt(family, branch.parent, number);
  return branch.turns.find((turn) => turn.number === number)?.context ?? null;
}

/** The key of the lane of `branch` across answers (Lane.key). */
export const laneKey = (branch: BranchJson): string =>
  branch.agent || !branch.turns[0]
    ? branch.id
    : `${branch.conversation}~rewound@${branch.turns[0].prompt.at}`;

/**
 * The graph of `family` with the tab's side chats `sides`, at `level`,
 * with the lanes whose keys (Lane.key) `folded` holds folded. The root does not fold.
 */
export function buildGraph(
  family: FamilyJson,
  sides: SideChats,
  level: Level,
  folded: ReadonlySet<string>,
): Graph {
  const lanes: Lane[] = [];
  const byId = new Map<string, Lane>();
  let age = 0;
  const lane = (
    id: string,
    key: string,
    kind: LaneKind,
    fields: Pick<Lane, "name" | "agent" | "conversation" | "parent" | "shared">,
  ): Lane => {
    const made: Lane = {
      id,
      key,
      kind,
      ...fields,
      // A folded lane hides the lanes below it, so the page comes from the family.
      page:
        family.branches.find((b) => b.id === fields.conversation)?.agent
          ?.address ?? null,
      color: kind === "branch" ? (age++ % 6) + 1 : 0,
      column: null,
      folded: kind !== "root" && folded.has(key),
      turns: 0,
      rows: [],
      from: null,
      tip: null,
      merges: [],
      start: -1,
      end: -1,
    };
    lanes.push(made);
    byId.set(id, made);
    return made;
  };
  const hidden = (l: Lane | null): boolean =>
    l !== null && l.parent !== null && (l.parent.folded || hidden(l.parent));

  // The lanes, each after its parent, with their rows.
  for (const branch of family.branches) {
    const parent = branch.parent === null ? null : byId.get(branch.parent);
    if (branch.parent !== null && !parent) continue;
    const made = lane(
      branch.id,
      laneKey(branch),
      parent ? (branch.agent ? "branch" : "rewound") : "root",
      {
        name: branch.agent?.name ?? "rewound",
        agent: branch.agent,
        conversation: branch.conversation,
        parent: parent ?? null,
        shared: branch.shared,
      },
    );
    made.turns = branch.turns.length;
    // The root's first turn took all that its context held.
    const before = parent ? contextAt(family, branch.parent, branch.shared) : 0;
    made.rows = laneRows(made, branch, before);
  }
  for (const [agent, { exchanges, at }] of sides) {
    const parent = byId.get(agent);
    const branch = family.branches.find((b) => b.id === agent);
    if (!parent || !branch || !exchanges.length) continue;
    // It leaves after the turn that holds its block, or after the newest.
    const shared =
      at === null
        ? Number.POSITIVE_INFINITY
        : (branch.turns.findLast((turn) => turn.prompt.at <= at)?.number ??
          branch.shared);
    const side = lane(`${agent}~side`, `${agent}~side`, "side", {
      name: "btw",
      agent: null,
      conversation: agent,
      parent,
      shared,
    });
    side.turns = exchanges.length;
    exchanges.forEach((exchange, i) => {
      const row = (kind: RowKind, text: string, part: string): Row => ({
        key: `${side.key}#${part}${i}`,
        lane: side,
        kind,
        number: i + 1,
        time: null,
        text: firstLine(text),
        entry: null,
        context: null,
        merge: null,
        labels: [],
        leaves: [],
        index: -1,
      });
      side.rows.push(row("side", exchange.question, "side"));
      side.rows.push(row("reply", exchange.response, "answer"));
    });
  }

  // The rows that the level and the folds show.
  const shown = lanes.filter((l) => !hidden(l));
  for (const l of shown) {
    if (level < 3) l.rows = l.rows.filter((row) => row.kind !== "reply");
    if (l.folded) l.rows = l.rows.slice(-1);
  }
  // A lane leaves after its parent's last row of the turns that it shares,
  // or where its parent left when it shares none of the parent's own. A
  // branch that shares no turn at all leaves nowhere.
  for (const l of shown) {
    if (!l.parent) continue;
    l.from =
      l.parent.rows.findLast((row) => row.number <= l.shared) ?? l.parent.from;
  }
  // A branch that took no turn yet gets a row of its own after its branch
  // point, so the cursor reaches it.
  for (const l of shown)
    if (l.kind === "branch" && !l.rows.length && l.from)
      l.rows.push({
        key: `${l.key}#start`,
        lane: l,
        kind: "start",
        number: l.shared,
        time: l.from.time,
        text: "",
        entry: null,
        context: null,
        merge: null,
        labels: [],
        leaves: [],
        index: -1,
      });
  // A merge's edge comes from its source's lane while that shows.
  for (const l of shown)
    for (const row of l.rows) {
      if (!row.merge) continue;
      const source = shown.find((s) => s.id === row.merge?.from) ?? null;
      row.merge = { ...row.merge, source };
      if (source) row.merge.name = source.name;
      source?.merges.push(row);
    }
  // Level 1 keeps the rows where lanes start, part, meet, and end, and so
  // does every level for a fired wait's prompt.
  const keep = new Set<Row | null>(shown.map((l) => l.from));
  for (const l of shown) {
    keep.add(l.rows[0] ?? null);
    keep.add(l.rows.at(-1) ?? null);
  }
  const wake = (row: Row) =>
    row.kind === "prompt" && readFiredPrompt(row.text) !== null;
  for (const l of shown)
    l.rows = l.rows.filter(
      (row) =>
        keep.has(row) || row.kind === "merge" || (level > 1 && !wake(row)),
    );

  // The rows oldest first. A lane's next row is ready once the row that the
  // lane left from is placed. Among the ready ones, the oldest goes first; a
  // row without a time takes its lane's last time, or comes last.
  const rows: Row[] = [];
  const next = new Map(shown.map((l) => [l, 0]));
  const placing = new Set(shown.flatMap((l) => l.rows));
  const timeOf = (l: Lane, i: number): number => {
    for (let at = i; at >= 0; at--) {
      const time = l.rows[at]?.time;
      if (time !== null && time !== undefined) return time;
    }
    return Number.POSITIVE_INFINITY;
  };
  for (;;) {
    let best: Lane | undefined;
    let bestTime = 0;
    for (const l of shown) {
      const i = next.get(l) ?? 0;
      if (i >= l.rows.length) continue;
      if (l.from && placing.has(l.from) && l.from.index < 0) continue;
      const time = timeOf(l, i);
      if (!best || time < bestTime) {
        best = l;
        bestTime = time;
      }
    }
    if (!best) break;
    const i = next.get(best) ?? 0;
    const row = best.rows[i] as Row;
    row.index = rows.length;
    rows.push(row);
    next.set(best, i + 1);
  }

  // The tips, the labels, and the columns.
  for (const l of shown) {
    l.tip = l.rows.at(-1) ?? l.from;
    l.tip?.labels.push(l);
    l.from?.leaves.push(l);
    const own = [...l.rows, ...l.merges].map((row) => row.index);
    l.start = l.from ? l.from.index : (own[0] ?? -1);
    l.end = own.length ? Math.max(...own) : -1;
  }
  const ends: number[] = [];
  const byStart = [...shown].sort(
    (a, b) => a.start - b.start || lanes.indexOf(a) - lanes.indexOf(b),
  );
  for (const l of byStart) {
    if (!l.parent) {
      l.column = 0;
      ends[0] = Number.POSITIVE_INFINITY;
    } else if (l.rows.length) {
      let column = 1;
      while ((ends[column] ?? -1) >= l.start) column++;
      l.column = column;
      ends[column] = l.end;
    }
  }
  return { lanes: shown, rows, columns: Math.max(1, ends.length) };
}

/** The first line of a text. */
export const firstLine = (text: string): string =>
  text.trimStart().split("\n")[0]?.trim() ?? "";

/** A piece of the rails of a row, which the log draws (log.css). */
export type Rail =
  /** A lane's rail through the row, from its top to its bottom. */
  | { kind: "through"; lane: Lane; column: number }
  /** The rail of the root's first row, from its middle down. */
  | { kind: "down"; lane: Lane; column: number }
  /** The rail of a lane's last row, from its top to its middle. */
  | { kind: "up"; lane: Lane; column: number }
  /** A lane that leaves its parent's column at the row's middle, and turns down into its own. */
  | { kind: "leave"; lane: Lane; from: number; column: number }
  /** A merge's edge: the source's rail from the row's top, which turns into the target's column at the row's middle. */
  | { kind: "merge"; lane: Lane; from: number; column: number }
  /** The row's dot. */
  | { kind: "dot"; lane: Lane; column: number; row: RowKind };

/** The pieces of the rails of the row `row` of `graph`. */
export function railsOf(graph: Graph, row: Row): Rail[] {
  const rails: Rail[] = [];
  const i = row.index;
  for (const lane of graph.lanes) {
    const column = lane.column;
    if (column === null || i < lane.start || i > lane.end) continue;
    if (i === lane.start && lane.from) {
      const from = lane.from.lane.column ?? 0;
      rails.push({ kind: "leave", lane, from, column });
    } else if (i === lane.start) {
      if (lane.end > i) rails.push({ kind: "down", lane, column });
    } else if (i < lane.end) rails.push({ kind: "through", lane, column });
    else if (row.lane === lane) rails.push({ kind: "up", lane, column });
  }
  const source = row.merge?.source;
  if (source && source.column !== null)
    rails.push({
      kind: "merge",
      lane: source,
      from: source.column,
      column: row.lane.column ?? 0,
    });
  rails.push({
    kind: "dot",
    lane: row.lane,
    column: row.lane.column ?? row.lane.from?.lane.column ?? 0,
    row: row.kind,
  });
  return rails;
}

/**
 * The row that stands for the entry `ref` of the conversation of the agent
 * `agent`: the row of the newest entry of that conversation at or before
 * it, among the lanes that the page of `agent` shows. A block that the
 * conversation shares with its parent stands at its branch point.
 * lessismore: a shared block stands at the branch point, not at its own turn
 * in the parent's lane, since its offsets are the branch's own. Revisit when
 * the family's answer maps shared blocks to the parent's turns.
 */
export function rowOfEntry(
  graph: Graph,
  agent: string,
  ref: Place | null,
): Row | undefined {
  const own = graph.lanes.find((lane) => lane.id === agent);
  const rows = graph.rows.filter(
    (row) => row.entry && row.lane.conversation === agent,
  );
  if (ref) {
    const before = rows.filter((row) => !after(row.entry as Place, ref));
    const found = before.reduce<Row | undefined>(
      (best, row) =>
        !best || after(row.entry as Place, best.entry as Place) ? row : best,
      undefined,
    );
    if (found) return found;
    if (own?.from) return own.from;
  }
  return own?.tip ?? rows.at(-1) ?? graph.rows.at(-1);
}

/** An entry's offset and place in its line, without its block part. */
type Place = Pick<EntryRef, "at" | "n">;

/** Whether the entry `a` comes after `b` in their conversation. */
const after = (a: Place, b: Place) =>
  a.at > b.at || (a.at === b.at && a.n > b.n);

/** The lanes with rows or a branch point, in the order of their tips, which M-n and M-p step through. */
export const tipOrder = (graph: Graph): Lane[] =>
  graph.lanes
    .filter((lane) => lane.tip)
    .sort(
      (a, b) =>
        (a.tip?.index ?? 0) - (b.tip?.index ?? 0) ||
        graph.lanes.indexOf(a) - graph.lanes.indexOf(b),
    );

/**
 * The address of the conversation page that shows `row`, at the row's
 * block: the page of its lane's conversation, with #block=<block part>
 * (agent-links.ts). A row whose entry has no block part names the page
 * alone. With `end`, the newest row of an agent's branch names the page at
 * its end, #end (conversation.ts): there the conversation went on after
 * the row's prompt. Null when the family names no page for it.
 */
export function rowAddress(row: Row, end = false): string | null {
  const { page } = row.lane;
  if (!page) return null;
  if (end && row.lane.agent && row.lane.tip === row) return `${page}#end`;
  return row.entry?.block ? `${page}#block=${row.entry.block}` : page;
}
