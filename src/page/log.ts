// The log of a conversation's branches (BRIEF.org, "The log"), a part of
// the conversation page: C-x g shows it on the left of the conversation, in
// the same window and buffer, as the Routines page holds its log book
// (routines-log.ts). It shows the family of the conversation as a graph, as
// magit's log does: one row per turn, oldest first across all branches,
// with the rails of the branches, the first line of each prompt, and what
// the turn took of the context. The newest row of a branch carries its
// label with the agent's status, and the label of the conversation beside
// the log, the current branch, is filled. log-graph.ts lays the rows and
// the lanes out.
//
// One part has the keys at a time, and the other looks as a window without
// them: s-b and s-f step between them, and a click gives a part the keys. A
// move of the log's cursor changes nothing in the conversation. SPC shows
// the row there: its branch's conversation at the row's block. M-RET shows
// the branch's conversation too, and the log keeps the keys. RET also gives
// the conversation the keys, and q closes the log. On a branch's newest row,
// RET and M-RET show the end of the conversation, its last block, since the
// agent went on after the row's prompt. A page too narrow for both shows
// only the part with the keys (log.css), so SPC and M-RET then give the
// conversation the keys, as RET does.
//
// b, m, and z open the menus of branch-commands.ts for the row: its branch
// and block, with the current branch, and on a side chat's row its agent's
// branch, whose merge menu then offers to keep the side chat as a branch.
// What a menu starts, such as a new branch or a merge box, shows in the
// conversation's part.
//
// The log belongs to the window while the window shows a conversation of
// its family: a branch that SPC, RET, a menu, M-N, or Back shows in the
// window is a new view of another buffer, which shows the log again with
// its level, its folds, its cursor, and the family's last answer, until its
// own comes. A conversation of another family in the window ends it, and
// so does q. The log keeps all that at module level, by the window's ID
// (`shown`), and in the conversation view's reload snapshot.
//
// The family comes from family.ts, which asks again as the family changes,
// and the side chats from side.ts. The labels' statuses follow the store.

import type { Change } from "../server/state.ts";
import type { FamilyJson } from "../view/branches.ts";
import { isUnread, STATUS, type Status, statusOf } from "../view/view.ts";
import { readFiredPrompt } from "../view/waits.ts";
import { startAvy } from "./avy-ui.ts";
import {
  type BranchAt,
  closeBranch,
  openBranchMenu,
  openMergeMenu,
  openSideMenu,
  resetBranch,
} from "./branch-commands.ts";
import { type Place, readPlace } from "./buffers.ts";
import { closeDialogKey } from "./close-dialog.ts";
import { type FamilyState, watchFamily } from "./family.ts";
import { forkDialogKey } from "./fork-dialog.ts";
import {
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  windowOf,
} from "./frame.ts";
import { bindReferences, esc, UNREAD_TITLE } from "./html.ts";
import {
  type CursorText,
  placeOf,
  type Run,
  registerKeys,
  restoreDialog,
  echo as showEcho,
} from "./keyboard.ts";
import { hasPrefixArg, LOG } from "./keys.ts";
import {
  buildGraph,
  type Graph,
  type Lane,
  type Level,
  laneKey,
  type Rail,
  type Row,
  railsOf,
  rowAddress,
  rowOfEntry,
  type SideChats,
  tipOrder,
} from "./log-graph.ts";
import { rowsText } from "./log-text.ts";
import { dragDivider } from "./part-divider.ts";
import { sideChat, watchSides } from "./side.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/** The words of the levels, which the mode line's buttons show. */
const LEVELS: Record<Level, { word: string; title: string }> = {
  1: {
    word: "points",
    title: "Only where branches start, part, meet, and end",
  },
  2: { word: "turns", title: "Every turn" },
  3: { word: "replies", title: "Every turn with its replies" },
};

/** A conversation page narrower than this shows only the part with the keys (.one-part in log.css). */
const ONE_PART = 760;

const MARKUP = `
<header class="page-head">
  <nav class="mode-line" aria-label="Branches">
    <div class="zone where">
      <span class="segment name"><span class="fork-icon" aria-hidden="true">⑂</span><h1 class="title clip" id="title">Branches</h1></span>
      <span class="segment levels" id="levels"></span>
    </div>
    <span class="spacer"></span>
    <div class="zone quiet">
      <button type="button" class="segment" data-command="quit" id="quit">close <kbd data-key="quit"></kbd></button>
    </div>
  </nav>
</header>
<main>
  <p id="notice" class="notice" role="status"></p>
  <div id="rows" class="log-rows" role="list"></div>
</main>
<!-- A line of keys: config.yaml's key-hints false hides it as a whole (.hints in style.css). -->
<footer class="log-hint hints">
  <span><kbd data-key="next-row"></kbd> <kbd data-key="previous-row"></kbd> rows</span>
  <span><kbd data-key="next-branch"></kbd> <kbd data-key="previous-branch"></kbd> branches</span>
  <span><kbd data-key="branch-point"></kbd> branch point</span>
  <span><kbd data-key="show-row"></kbd> show</span>
  <span><kbd data-key="visit"></kbd> go there</span>
  <span><kbd data-key="select-branch"></kbd> select</span>
  <span><kbd data-key="toggle-fold"></kbd> fold</span>
  <span><kbd data-key="branch-menu"></kbd> <kbd data-key="merge-menu"></kbd> <kbd data-key="side-menu"></kbd> branch, merge, side chat</span>
  <span><kbd data-key="reset-branch"></kbd> reset</span>
  <span><kbd data-key="close"></kbd> close branch</span>
  <span><kbd data-key="quit"></kbd> close log</span>
  <button type="button" class="tool" data-command="help">Keys <kbd data-key="help"></kbd></button>
</footer>
`;

/** A block of a conversation, as an entry's offset and its place in its line. */
type Block = { at: number; n: number };

/** What the log keeps in a window while the window shows its family. */
interface Kept {
  /** The agents whose conversations show the family, at its last answer: a view of one of them in the window shows the log. */
  agents: string[];
  level: Level;
  folded: string[];
  /** The cursor and the scroll. */
  place: Place | undefined;
  /** Whether the log has the keys. */
  keys: boolean;
  /** Whether the next conversation in the window shows the log, also one that the family does not name yet, as a new branch. */
  next: boolean;
  /** Where the cursor goes once the family came: C-x g's agent and its selected block. */
  from: { agent: string; block: Block | null } | null;
}

/** A window's log, with the family's last answer, which a new view shows until its own comes. */
interface Shown {
  kept: Kept;
  family: FamilyJson | null;
}

/** The log of each window that shows it, by the window's ID. */
const shown = new Map<string, Shown>();

/** A log that starts at `agent`'s block, with the keys. */
const fresh = (agent: string, block: Block | null): Kept => ({
  agents: [agent],
  level: 2,
  folded: [],
  place: undefined,
  keys: true,
  next: true,
  from: { agent, block },
});

/** What a reload snapshot kept of the log, from the untrusted sessionStorage, or null for none. */
function readKept(value: unknown): Kept | null {
  if (!value || typeof value !== "object") return null;
  const { agents, level, folded, place, keys } = value as Record<
    string,
    unknown
  >;
  const strings = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((item): item is string => typeof item === "string")
      : [];
  return {
    agents: strings(agents),
    level: level === 1 || level === 3 ? level : 2,
    folded: strings(folded),
    place: readPlace(place),
    keys: keys === true,
    next: true,
    from: null,
  };
}

/**
 * The overview's C-x g: the next conversation in the window of `root`, the
 * one of `agent`, shows the log of its branches, which takes the keys.
 */
export function showLogNext(root: HTMLElement, agent: string): void {
  const id = windowOf(root);
  if (id) shown.set(id, { kept: fresh(agent, null), family: null });
}

/** The log as the conversation view that holds it sees it. */
export interface LogPart {
  /** Whether the log shows and has the keys. */
  hasKeys(): boolean;
  /** s-b from the conversation: the log takes the keys, if it shows. */
  enter(): boolean;
  /** C-x g: shows the log with its cursor on the row of the conversation's `block`, and gives it the keys. */
  open(block: Block | null): void;
  /** Hears a change of the store, through the conversation's buffer. */
  changed(change?: Change): void;
  /** The log's part of the view's reload snapshot. */
  snapshot(): unknown;
}

/**
 * The log of the branches of `agent`'s conversation on `machine`, in the
 * conversation view `page`, whose own part is `main`, until `signal`, the
 * view's, aborts. It shows at once when the window showed the family's log
 * last, or when `saved`, the view's reload snapshot of it, says so.
 */
export function logPart(
  page: HTMLElement,
  main: HTMLElement,
  signal: AbortSignal,
  options: { machine: string; agent: string; saved: unknown },
): LogPart {
  const { machine, agent } = options;
  const window = windowOf(main);
  const restored = readKept(options.saved);
  if (window && restored)
    shown.set(window, {
      kept: restored,
      family: shown.get(window)?.family ?? null,
    });
  let mounted: ReturnType<typeof mount> | null = null;
  const entry = window ? shown.get(window) : undefined;
  if (entry && (entry.kept.next || entry.kept.agents.includes(agent))) {
    entry.kept.next = false;
    mounted = mount(entry);
  } else if (window && entry) shown.delete(window);

  /** Builds the log in a part on the left of `main`, until q or the view's end. */
  function mount(entry: Shown) {
    const { kept } = entry;
    const closing = new AbortController();
    signal.addEventListener("abort", () => closing.abort(), { once: true });
    const partSignal = closing.signal;
    const root = document.createElement("div");
    const divider = document.createElement("div");
    root.className = "part log";
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-label", "Resize the log of branches");
    page.prepend(root, divider);
    page.classList.add("with-log");
    dragDivider(page, [root, divider, main], partSignal, {
      key: "ama-log-split",
      share: 0.4,
      minFirst: 240,
    });
    const fit = () =>
      page.classList.toggle("one-part", page.offsetWidth < ONE_PART);
    fit();
    const resized = new ResizeObserver(fit);
    resized.observe(page);
    partSignal.addEventListener("abort", () => {
      resized.disconnect();
      root.remove();
      divider.remove();
      page.classList.remove("with-log", "one-part");
      main.classList.remove("inactive-part");
      main.style.flexGrow = "";
    });
    const onePart = () => page.classList.contains("one-part");

    /** Gives the keys to the log, or with false to the conversation. */
    function setKeys(keys: boolean): void {
      kept.keys = keys;
      // The log takes the keys from a focused field of the conversation,
      // such as the prompt box, which would keep them otherwise.
      const focus = document.activeElement;
      if (keys && focus instanceof HTMLElement && main.contains(focus))
        focus.blur();
      root.classList.toggle("inactive-part", !keys);
      main.classList.toggle("inactive-part", keys);
    }
    setKeys(kept.keys);
    // A click in a part gives it the keys, before the part's own click acts.
    const click = { capture: true, signal: partSignal };
    root.addEventListener("click", () => setKeys(true), click);
    main.addEventListener("click", () => setKeys(false), click);

    root.innerHTML = MARKUP;
    bindReferences(root);
    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const rowsBox = find("rows");
    // The head and the hint stick to the part's edges, over the rows. A row
    // that scrolls into view stops clear of them (log.css), and the hint's
    // height changes with the part's width.
    const edges = [".page-head", ".log-hint"].map(
      (part) => root.querySelector(part) as HTMLElement,
    );
    const measure = () => {
      root.style.setProperty("--head-height", `${edges[0]?.offsetHeight}px`);
      root.style.setProperty("--hint-height", `${edges[1]?.offsetHeight}px`);
      // An edge that grew, as a hint that wraps to one more line, may now
      // cover the cursor's row, which stopped clear of it before. A row
      // that Robert scrolled out of the view stays there.
      const row = root.querySelector(".log-row.selected");
      if (!row) return;
      const view = root.getBoundingClientRect();
      const at = row.getBoundingClientRect();
      if (at.bottom > view.top && at.top < view.bottom)
        row.scrollIntoView({ block: "nearest" });
    };
    // At once too: the first row can scroll into view before the
    // observer's first call.
    measure();
    const clear = new ResizeObserver(measure);
    for (const edge of edges) clear.observe(edge);
    partSignal.addEventListener("abort", () => clear.disconnect());
    const echo = (text: string) => showEcho(text, false, partSignal);

    let family: FamilyState = { family: entry.family, error: null };
    const folded = new Set<string>(kept.folded);
    let graph: Graph | null = null;
    /** A menu's failure, which stays until the next menu opens. */
    let notice = "";
    /** Where the cursor goes once the family came. */
    let starting = kept.from;
    kept.from = null;
    let dialogRestored = false;

    /** The side chats of the family's open agents in this tab. */
    function sides(of: FamilyJson): SideChats {
      return new Map(
        of.branches.flatMap((branch) =>
          branch.agent && branch.agent.status !== "closed"
            ? [[branch.id, sideChat(`${of.machine}/${branch.id}`)]]
            : [],
        ),
      );
    }

    /** Lays the graph out anew and shows it. With `grew`, the family may hold new turns. */
    function update(grew = false): void {
      const known = family.family;
      // C-x g's agent: the folds that hide it open.
      if (known && starting) {
        const branches = known.branches;
        folded.delete(starting.agent);
        for (
          let branch = branches.find((b) => b.id === starting?.agent);
          branch;
          branch = branches.find((b) => b.id === branch?.parent)
        )
          folded.delete(laneKey(branch));
      }
      kept.folded = [...folded];
      graph = known
        ? buildGraph(known, sides(known), kept.level, folded)
        : null;
      render(grew);
    }

    /** A lane's agent in the store, while it is open. */
    function agentOfLane(lane: Lane) {
      if (!lane.agent) return null;
      for (const { info, agents } of store.targets.values()) {
        if (info.label !== family.family?.machine && info.id !== machine)
          continue;
        const found = agents.get(lane.id);
        if (found) return found;
      }
      return null;
    }

    /** The status of a lane's agent: the store's while it is open, or else the family's. */
    function statusOfLane(lane: Lane): Status | "closed" | null {
      const found = agentOfLane(lane);
      return found ? statusOf(found) : (lane.agent?.status ?? null);
    }

    /** The lane's agent finished a turn that nobody has read since. */
    function isUnreadLane(lane: Lane): boolean {
      const found = agentOfLane(lane);
      return !!found && isUnread(found);
    }

    const selectedRow = (): Row | undefined =>
      graph?.rows.find((row) => row.key === selectedItem()?.key);

    // -----------------------------------------------------------------------
    // Rendering

    function railHtml(rail: Rail): string {
      const color = `var(--lane-${rail.lane.color})`;
      const kind = `k-${rail.lane.kind}`;
      if (rail.kind === "leave" || rail.kind === "merge") {
        // The bend's vertical part is in the column of the lane that goes
        // on: the new lane's for a leave, the source's for a merge.
        const [vertical, other] =
          rail.kind === "leave"
            ? [rail.column, rail.from]
            : [rail.from, rail.column];
        const side = vertical < other ? "left" : "right";
        const x = Math.min(rail.from, rail.column);
        const width = Math.abs(rail.column - rail.from);
        return `<i class="${rail.kind} ${side} ${kind}" style="--x:${x};--w:${width};--c:${color}"></i>`;
      }
      const row = rail.kind === "dot" ? ` r-${rail.row}` : "";
      return `<i class="${rail.kind}${row} ${kind}" style="--x:${rail.column};--c:${color}"></i>`;
    }

    function labelHtml(lane: Lane): string {
      const status = statusOfLane(lane);
      const square =
        lane.kind === "rewound"
          ? `<span class="mark" aria-hidden="true">↶</span>`
          : lane.kind === "side"
            ? `<span class="mark" aria-hidden="true">?</span>`
            : `<span class="square s-${status}" aria-hidden="true"></span>`;
      const word =
        status === "closed" ? "closed" : status ? STATUS[status].label : "";
      const title = lane.agent
        ? `${lane.agent.harness}${lane.agent.model ? ` · ${lane.agent.model}` : ""} · ${word}`
        : lane.kind === "rewound"
          ? "What a rewind dropped"
          : "The side chat of this tab";
      const more =
        lane.folded && lane.turns > 1
          ? `<span class="more">+${lane.turns - 1}</span>`
          : "";
      const isCurrent = lane.agent && lane.id === agent;
      // An unread agent's blue dot, as before its name on the overview.
      const mark = isUnreadLane(lane)
        ? `<span class="unread-dot" role="img" aria-label="Unread" title="${esc(UNREAD_TITLE)}"></span>`
        : "";
      return `<span class="ref k-${lane.kind}${isCurrent ? " current" : ""}${status === "closed" ? " closed" : ""}" style="--c:var(--lane-${lane.color})" title="${esc(title)}">${square}${esc(lane.name)}${more}</span>${mark}`;
    }

    function textHtml(row: Row): string {
      if (row.kind === "start")
        return `<span class="text none">no turn yet</span>`;
      // A merge as a prompt shows its message after the merge.
      if (row.merge)
        return `<span class="merged">⑂ merged from <b>${esc(row.merge.name)}</b> <span class="way">(${esc(row.merge.way)})</span></span>${row.text ? ` <span class="text">${esc(row.text)}</span>` : ""}`;
      // A fired wait's prompt, where it holds lanes together, as the
      // conversation page folds it.
      const wake = row.kind === "prompt" ? readFiredPrompt(row.text) : null;
      if (wake)
        return `<span class="text wake">⏲ wait fired: ${esc(wake.why)}</span>`;
      return `<span class="text">${esc(row.text)}</span>`;
    }

    const clock = (ms: number | null) => {
      if (ms === null) return "";
      const date = new Date(ms);
      return date.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      });
    };

    function rowHtml(row: Row, shown: Graph): string {
      const share =
        row.context === null
          ? ""
          : `${row.context >= 0 ? "+" : "−"}${Math.round(Math.abs(row.context) * 100)}%`;
      const when =
        row.time === null ? "" : new Date(row.time).toLocaleString("en-GB");
      return `<div class="log-row k-${row.lane.kind} r-${row.kind}" role="listitem" data-key="${esc(row.key)}"><time title="${esc(when)}">${clock(row.time)}</time><span class="rails" style="--columns:${shown.columns}">${railsOf(shown, row).map(railHtml).join("")}</span><span class="main">${row.labels.map(labelHtml).join("")}${textHtml(row)}</span><span class="share" title="What the turn took of the context">${share}</span></div>`;
    }

    function showNotice(): void {
      find("notice").textContent = family.error
        ? `Could not read the branches: ${family.error}`
        : graph
          ? notice
          : "Reading the branches…";
    }

    function setNotice(text: string): void {
      notice = text;
      showNotice();
    }

    /** The lanes' statuses, and which are unread, at the last render, which only the store changes. */
    let statuses = "";
    const statusesNow = () =>
      graph?.lanes
        .map((lane) => `${statusOfLane(lane)}.${isUnreadLane(lane)}`)
        .join(" ") ?? "";

    /** The graph of the last render. */
    let rendered: Graph | null = null;

    function render(grew = false): void {
      statuses = statusesNow();
      // The cursor on a branch's newest row follows the branch as the family
      // changes: after a new prompt, or a reset, it is on the branch's newest
      // row again. A new level or a fold leaves the cursor on its row.
      const before = grew
        ? rendered?.rows.find((row) => row.key === selectedItem()?.key)
        : undefined;
      const head = before && before.lane.tip === before ? before.lane.id : null;
      rendered = graph;
      const rootLane = graph?.lanes[0];
      find("title").textContent = rootLane
        ? `Branches of ${rootLane.name}`
        : "Branches";
      find("levels").innerHTML = ([1, 2, 3] as const)
        .map(
          (n) =>
            `<button type="button" data-level="${n}" aria-pressed="${kept.level === n}" title="${esc(LEVELS[n].title)} (${n})"><kbd>${n}</kbd><span class="word">${LEVELS[n].word}</span></button>`,
        )
        .join("");
      showNotice();
      const shownGraph = graph;
      rowsBox.innerHTML = shownGraph
        ? shownGraph.rows.map((row) => rowHtml(row, shownGraph)).join("")
        : "";
      updateSelection();
      const tip =
        head && shownGraph?.lanes.find((lane) => lane.id === head)?.tip;
      if (tip && tip.key !== selectedItem()?.key) select(tip.key, true);
      if (shownGraph && starting) {
        const row = rowOfEntry(shownGraph, starting.agent, starting.block);
        starting = null;
        if (row) select(row.key, true);
      }
      if ((shownGraph || family.error) && !dialogRestored) {
        dialogRestored = true;
        void restoreDialog(root);
      }
    }

    // -----------------------------------------------------------------------
    // The cursor and the conversation beside the log

    /**
     * Shows `address` in the conversation's part, a view of its buffer in
     * this window, which shows the log again. With `keys`, the log keeps
     * the keys, unless only one part shows.
     */
    function showThere(address: string, keys: boolean): void {
      setKeys(keys && !onePart());
      kept.next = true;
      go(main, address);
      // The same address mounts no new view, which would have taken it.
      if (!signal.aborted) kept.next = false;
    }

    /**
     * Shows the row in the conversation, and with `keys` keeps the keys. With
     * `end`, a branch's newest row shows the end of its conversation.
     */
    function show(row: Row | undefined, keys: boolean, end = false) {
      if (!row || !graph) return;
      const address = rowAddress(row, end);
      if (!address) return echo("No page shows this row");
      showThere(address, keys);
    }

    /** M-n and M-p: the newest row of the next or the previous branch. */
    function stepBranch(by: 1 | -1): void {
      const row = selectedRow();
      if (!graph || !row) return;
      const tips = tipOrder(graph);
      const at = tips.indexOf(row.lane);
      // From inside a branch, M-n goes to its own newest row first.
      const index =
        by > 0 && row.lane.tip !== row
          ? at
          : (at + by + tips.length) % tips.length;
      const lane = tips[index];
      if (!lane) return;
      if (lane.tip) select(lane.tip.key, true);
      const status = statusOfLane(lane);
      echo(
        `${lane.name}${status && status !== "closed" ? `: ${STATUS[status].label.toLowerCase()}` : status ? ": closed" : ""}`,
      );
    }

    function setLevel(next: Level): void {
      const row = selectedRow();
      kept.level = next;
      update();
      // The cursor stays on its row, or on the row of its lane before it.
      if (row && graph && !graph.rows.some((r) => r.key === row.key)) {
        const lane = graph.lanes.find((l) => l.id === row.lane.id);
        const near =
          lane?.rows.findLast((r) => r.index >= 0 && r.number <= row.number) ??
          lane?.tip;
        if (near) select(near.key, true);
      }
      echo(`Level ${next}: ${LEVELS[next].title.toLowerCase()}`);
    }

    function fold() {
      const row = selectedRow();
      if (!row) return;
      if (!row.lane.parent)
        return echo(
          "The first conversation does not fold: 1 shows the overview",
        );
      if (folded.has(row.lane.key)) folded.delete(row.lane.key);
      else folded.add(row.lane.key);
      update();
      const tip = graph?.lanes.find((lane) => lane.id === row.lane.id)?.tip;
      if (tip && tip.key !== row.key) select(tip.key, true);
    }

    /**
     * Opens a menu of branch-commands.ts for the selected row. A side chat's
     * row acts on its agent's branch at its newest block.
     */
    function menu(open: (at: BranchAt) => void): void {
      const row = selectedRow();
      const item =
        row &&
        rowsBox.querySelector<HTMLElement>(
          `.log-row[data-key="${CSS.escape(row.key)}"]`,
        );
      if (!row || !item || !family.family) return;
      setNotice("");
      const side = row.lane.kind === "side";
      open({
        family: family.family,
        branch: side ? row.lane.conversation : row.lane.id,
        block: side ? null : row.entry,
        side,
        current: agent,
        anchor: item,
        show: (address) => showThere(address, false),
        notice: setNotice,
        signal: partSignal,
      });
    }

    /** The rows as a text, whose cursor is the selected row, for a search and avy (log-text.ts). */
    const text = (): CursorText =>
      rowsText(rowsBox, {
        selected: () => selectedItem()?.key,
        select: (key) => select(key, true),
        here: () => {
          const focus = document.activeElement;
          return (
            kept.keys &&
            inActiveWindow(root) &&
            !(focus instanceof HTMLInputElement) &&
            !(focus instanceof HTMLTextAreaElement)
          );
        },
      });

    /** q: the log goes, and the conversation takes the whole page and the keys. */
    function close(): void {
      if (window) shown.delete(window);
      closing.abort();
      mounted = null;
    }

    const RUN: Run<typeof LOG> = {
      "next-row": (arg) => moveSelection("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveSelection("last-row"),
      "page-down": (arg) => moveSelection("page-down", arg),
      "page-up": (arg) => moveSelection("page-up", arg),
      recenter: () => recenter(),
      "next-branch": () => stepBranch(1),
      "previous-branch": () => stepBranch(-1),
      "branch-point": () => {
        const row = selectedRow();
        if (!row?.lane.parent)
          return echo("This is the first conversation: it left no other one");
        if (!row.lane.from)
          return echo(
            `"${row.lane.name}" shares no turn with "${row.lane.parent.name}"`,
          );
        select(row.lane.from.key, true);
        echo(`Where "${row.lane.name}" left "${row.lane.parent.name}"`);
      },
      "select-branch": () => show(selectedRow(), true, true),
      visit: () => show(selectedRow(), false, true),
      "show-row": () => show(selectedRow(), true),
      "avy-goto-char-timer": () => startAvy("timer", [text()]),
      "avy-goto-char-2-above": () => startAvy("above", [text()]),
      "avy-goto-char-2-below": () => startAvy("below", [text()]),
      "toggle-fold": fold,
      "branch-menu": () => menu(openBranchMenu),
      "reset-branch": () => menu(resetBranch),
      close: (arg) => menu((at) => closeBranch(at, hasPrefixArg(arg))),
      "merge-menu": () => menu(openMergeMenu),
      "side-menu": () => menu(openSideMenu),
      "level-1": () => setLevel(1),
      "level-2": () => setLevel(2),
      "level-3": () => setLevel(3),
      quit: close,
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const keep = () => {
      kept.place = placeOf(root);
    };
    const {
      bindKeys,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: LOG,
        place: kept.place,
        run: RUN,
        items: "#rows .log-row[data-key]",
        texts: () => [text()],
        hasKeys: () => kept.keys,
        // s-f: the conversation on the right takes the keys.
        stepPart: (direction) => {
          if (direction !== "right") return false;
          setKeys(false);
          return true;
        },
        onSelect: () => queueMicrotask(keep),
        // The keys of the dialogs that the log's commands open: C-g
        // cancels the branch dialog, and y and n answer the Close dialog.
        dialogKey: (name) => forkDialogKey(name) || closeDialogKey(name),
      },
      partSignal,
    );
    root.addEventListener("scroll", keep, {
      passive: true,
      signal: partSignal,
    });
    bindKeys(savedKeys("log"), savedKeys("palette"));
    showCommandKeys();
    find("levels").addEventListener(
      "click",
      (e) => {
        const button = (e.target as Element).closest<HTMLElement>(
          "[data-level]",
        );
        if (button) setLevel(Number(button.dataset.level) as Level);
      },
      { signal: partSignal },
    );

    // A click selects the row, and a double click goes to its conversation.
    rowsBox.addEventListener(
      "click",
      (e) => {
        const item = (e.target as Element).closest<HTMLElement>(".log-row");
        if (!item?.dataset.key) return;
        select(item.dataset.key);
      },
      { signal: partSignal },
    );
    rowsBox.addEventListener(
      "dblclick",
      () => show(selectedRow(), false, true),
      { signal: partSignal },
    );
    update();
    // After the keys, since a family that the tab knows already comes at once.
    watchFamily(`${machine}:${agent}`, partSignal, (heard) => {
      family = heard;
      if (heard.family) {
        entry.family = heard.family;
        kept.agents = heard.family.branches.map((b) => b.conversation);
      }
      update(true);
    });
    watchSides(partSignal, () => update());

    return {
      kept,
      setKeys,
      /** C-x g again: the cursor goes to the row of the conversation's block. */
      startAt(block: Block | null): void {
        starting = { agent, block };
        setKeys(true);
        update();
      },
      changed(change?: Change): void {
        if (change?.type === "config")
          bindKeys(change.config.keys.log, change.config.keys.palette);
        // The labels' statuses follow the store. Only their change renders
        // the rows anew, which would take the anchor of an open menu.
        else if (graph && statusesNow() !== statuses) render();
      },
    };
  }

  return {
    hasKeys: () => !!mounted?.kept.keys,
    enter: () => {
      if (!mounted) return false;
      mounted.setKeys(true);
      return true;
    },
    open: (block) => {
      if (mounted) return mounted.startAt(block);
      const opened: Shown = { kept: fresh(agent, block), family: null };
      opened.kept.next = false;
      if (window) shown.set(window, opened);
      mounted = mount(opened);
    },
    changed: (change) => mounted?.changed(change),
    snapshot: () => mounted?.kept,
  };
}
