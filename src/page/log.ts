// The log of a conversation's branches, the frame's buffer at
// /branches/<machine>/<root agent ID> (BRIEF.org, "The log"). It shows
// the family of the conversation as a graph, as magit's log does: one row
// per turn, oldest first across all branches, with the rails of the
// branches, the first line of each prompt, and what the turn took of the
// context. The newest row of a branch carries its label with the agent's
// status, and the current branch's label is filled. log-graph.ts lays the
// rows and the lanes out.
//
// The log shows in a window beside the conversation (C-x g,
// conversation-branches.ts). A move of its cursor changes nothing in the
// other window. SPC shows the row there: its branch's conversation at the
// row's block. M-RET does the same and makes the row's branch the current
// one, and the log keeps the keys. RET also moves to that conversation,
// and q puts the windows back as they were before the log. On a branch's
// newest row, RET and M-RET show the end of the conversation, its last
// block, since the agent went on after the row's prompt. In a window too
// narrow for two (style.css), only the active window shows, so the log
// shows in place of the conversation, and SPC and M-RET move to the
// conversation as RET does.
//
// b, m, and z open the menus of branch-commands.ts for the row: its branch
// and block, with the current branch, and on a side chat's row its agent's
// branch, whose merge menu then offers to keep the side chat as a branch.
// What a menu starts, such as a new branch or a merge box, shows in the
// conversation's window.
//
// The address's hash names where the log's cursor starts: #from=<agent
// ID>&block=<at>.<n>&back=<address>, the conversation that opened it, its
// selected block, and the address that q shows again.
//
// It is a page module as frame.ts says. The buffer holds the family, the
// level, the folds, and the current branch, and each view its DOM, its
// selection, and its keys. The family comes from family.ts, which asks
// again as the family changes, and the side chats from side.ts. The
// labels' statuses follow the store.

import type { AgentView, Change } from "../server/state.ts";
import type { FamilyJson } from "../view/branches.ts";
import {
  findMachine,
  isUnread,
  STATUS,
  type Status,
  statusOf,
} from "../view/view.ts";
import { startAvy } from "./avy-ui.ts";
import {
  type BranchAt,
  closeBranch,
  openBranchMenu,
  openMergeMenu,
  openSideMenu,
  resetBranch,
} from "./branch-commands.ts";
import { closeDialogKey } from "./close-dialog.ts";
import { type FamilyState, watchFamily } from "./family.ts";
import { forkDialogKey } from "./fork-dialog.ts";
import {
  addressBeside,
  type BufferHandle,
  followInOtherWindow,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  quitWindow,
  setAddress,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc, UNREAD_TITLE } from "./html.ts";
import {
  type CursorText,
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

/** Two windows side by side show only above this width (style.css). */
const ONE_WINDOW = "(max-width: 700px)";

const MARKUP = `
<header class="page-head">
  <nav class="mode-line" aria-label="Branches">
    <div class="zone where">
      <span class="segment name"><span class="fork-icon" aria-hidden="true">⑂</span><h1 class="title clip" id="title">Branches</h1></span>
      <span class="segment levels" id="levels"></span>
    </div>
    <span class="spacer"></span>
    <div class="zone quiet">
      <button type="button" class="segment" data-command="quit" id="quit">back <kbd data-key="quit"></kbd></button>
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
  <span><kbd data-key="close"></kbd> close</span>
  <span><kbd data-key="quit"></kbd> back</span>
  <button type="button" class="tool" data-command="help">Keys <kbd data-key="help"></kbd></button>
</footer>
`;

interface SavedLog {
  level: Level;
  folded: string[];
  current: string;
}

/** What a view of the log keeps in the reload snapshot: q's way back in its window. */
interface WayBack {
  /** What q shows again in the conversation's window: the address that C-x g came from. */
  back: string | null;
  /** Whether the cursor moved the conversation since the log opened. */
  followed: boolean;
}

/** Where the cursor starts, from the address's hash: the agent and its block. */
function startOf(hash: string): {
  from: string;
  block: { at: number; n: number } | null;
  back: string | null;
} | null {
  const params = new URLSearchParams(hash.slice(1));
  const from = params.get("from");
  if (!from) return null;
  const [at, n] = (params.get("block") ?? "").split(".").map(Number);
  const block =
    at !== undefined &&
    n !== undefined &&
    Number.isInteger(at) &&
    Number.isInteger(n)
      ? { at, n }
      : null;
  return { from, block, back: params.get("back") };
}

export function openLog(
  address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  const [, , machine = "", root = ""] = address.pathname
    .split("/")
    .map(decodeURIComponent);
  const kept = saved as Partial<SavedLog> | undefined;

  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  let family: FamilyState = { family: null, error: null };
  let level: Level = kept?.level ?? 2;
  const folded = new Set<string>(kept?.folded ?? []);
  /** The agent of the current branch: the one whose conversation had the cursor last. */
  let current = kept?.current ?? startOf(address.hash)?.from ?? root;
  /** A menu's failure, which stays until the next menu opens. */
  let notice = "";
  let graph: Graph | null = null;

  const views = new Set<{
    render(grew?: boolean): void;
    notice(): void;
    changed(change?: Change): void;
    activated(): void;
  }>();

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
    graph = family.family
      ? buildGraph(family.family, sides(family.family), level, folded)
      : null;
    for (const view of views) view.render(grew);
  }

  /** The current branch becomes the one of the agent `id`. */
  function setCurrent(id: string): void {
    if (current === id) return;
    current = id;
    update();
  }

  function setNotice(text: string): void {
    notice = text;
    for (const view of views) view.notice();
  }

  /**
   * C-x g's start (the address's hash): `from` becomes the current branch,
   * and the folds that hide it open.
   */
  function begin(from: string): void {
    current = from;
    folded.delete(from);
    const branches = family.family?.branches ?? [];
    for (
      let branch = branches.find((b) => b.id === from);
      branch;
      branch = branches.find((b) => b.id === branch?.parent)
    )
      folded.delete(laneKey(branch));
    update();
  }

  watchFamily(`${machine}:${root}`, signal, (heard) => {
    family = heard;
    update(true);
  });
  watchSides(signal, () => update());

  /** A lane's agent in the store, while it is open. */
  function agentOfLane(lane: Lane): AgentView | null {
    if (!lane.agent) return null;
    for (const { info, agents } of store.targets.values()) {
      if (info.label !== family.family?.machine && info.id !== machine)
        continue;
      const agent = agents.get(lane.id);
      if (agent) return agent;
    }
    return null;
  }

  /** The status of a lane's agent: the store's while it is open, or else the family's. */
  function statusOfLane(lane: Lane): Status | "closed" | null {
    const agent = agentOfLane(lane);
    return agent ? statusOf(agent) : (lane.agent?.status ?? null);
  }

  /** The lane's agent finished a turn that nobody has read since. */
  function isUnreadLane(lane: Lane): boolean {
    const agent = agentOfLane(lane);
    return !!agent && isUnread(agent);
  }

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): { snapshot(): unknown; restored: Promise<unknown> } {
    root.classList.add("log");
    root.innerHTML = MARKUP;
    bindReferences(root);
    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const rowsBox = find("rows");
    // The head and the hint stick to the window's edges, over the rows. A
    // row that scrolls into view stops clear of them (log.css), and the
    // hint's height changes with the window's width.
    const edges = [".page-head", ".log-hint"].map(
      (part) => root.querySelector(part) as HTMLElement,
    );
    const measure = () => {
      root.style.setProperty("--head-height", `${edges[0]?.offsetHeight}px`);
      root.style.setProperty("--hint-height", `${edges[1]?.offsetHeight}px`);
    };
    // At once too: the first row can scroll into view before the
    // observer's first call.
    measure();
    const clear = new ResizeObserver(measure);
    for (const edge of edges) clear.observe(edge);
    signal.addEventListener("abort", () => clear.disconnect());
    const echo = (text: string) => showEcho(text, false, signal);
    /** Where the cursor goes once the family came, from the address's hash. */
    let starting = startOf(start.address.hash);
    if (starting) begin(starting.from);
    // q's way back belongs to the view, since two windows can show the log.
    const saved = start.saved as Partial<WayBack> | undefined;
    const way: WayBack = starting
      ? { back: starting.back, followed: false }
      : { back: saved?.back ?? null, followed: saved?.followed ?? false };
    // A reload starts at the view's place, not at the hash again.
    if (start.address.hash) setAddress(root, start.address.pathname);
    let resolveRestored: () => void = () => {};
    const restored = new Promise<void>((done) => {
      resolveRestored = done;
    });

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
      const isCurrent = lane.agent && lane.id === current;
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
            `<button type="button" data-level="${n}" aria-pressed="${level === n}" title="${esc(LEVELS[n].title)} (${n})"><kbd>${n}</kbd><span class="word">${LEVELS[n].word}</span></button>`,
        )
        .join("");
      showNotice();
      const shown = graph;
      rowsBox.innerHTML = shown
        ? shown.rows.map((row) => rowHtml(row, shown)).join("")
        : "";
      updateSelection();
      const tip = head && shown?.lanes.find((lane) => lane.id === head)?.tip;
      if (tip && tip.key !== selectedItem()?.key) select(tip.key, true);
      if (shown && starting) {
        const row = rowOfEntry(shown, starting.from, starting.block);
        starting = null;
        if (row) select(row.key, true);
      }
      if (shown || family.error) resolveRestored();
    }

    // -----------------------------------------------------------------------
    // The cursor and the conversation beside the log

    /**
     * Shows the row in the other window, or with `focus` goes there. With
     * `end`, a branch's newest row shows the end of its conversation.
     */
    function show(row: Row | undefined, focus: boolean, end = false) {
      if (!row || !graph) return;
      const address = rowAddress(row, end);
      if (!address) return echo("No page shows this row");
      way.followed = true;
      followInOtherWindow(root, address, focus);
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
      level = next;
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
     * Makes the row's branch the current one and shows it in the other
     * window, or with `go` moves to its conversation. A branch's newest row
     * shows the end of its conversation, or with `atPrompt` its prompt, as
     * every other row does.
     */
    function choose(go: boolean, atPrompt = false): void {
      const row = selectedRow();
      if (!row) return;
      setCurrent(row.lane.agent ? row.lane.id : row.lane.conversation);
      show(row, go, !atPrompt);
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
        current,
        anchor: item,
        show: (address) => {
          way.followed = true;
          followInOtherWindow(root, address, true);
        },
        notice: setNotice,
        signal,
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
            inActiveWindow(root) &&
            !(focus instanceof HTMLInputElement) &&
            !(focus instanceof HTMLTextAreaElement)
          );
        },
      });

    function quit(): void {
      if (way.followed && way.back) followInOtherWindow(root, way.back);
      quitWindow(root);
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
      "select-branch": () => choose(matchMedia(ONE_WINDOW).matches),
      visit: () => choose(true),
      "show-row": () => {
        if (matchMedia(ONE_WINDOW).matches) choose(true, true);
        else show(selectedRow(), false);
      },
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
      quit,
      pins: openAllPins,
      "list-notes": openAllNotes,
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
        place: start.place,
        run: RUN,
        items: "#rows .log-row[data-key]",
        texts: () => [text()],
        // The keys of the dialogs that the log's commands open: C-g
        // cancels the branch dialog, and y and n answer the Close dialog.
        dialogKey: (name) => forkDialogKey(name) || closeDialogKey(name),
      },
      signal,
    );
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
      { signal },
    );

    // A click selects the row, and a double click goes to its conversation.
    rowsBox.addEventListener(
      "click",
      (e) => {
        const item = (e.target as Element).closest<HTMLElement>(".log-row");
        if (!item?.dataset.key) return;
        select(item.dataset.key);
      },
      { signal },
    );
    rowsBox.addEventListener("dblclick", () => choose(true), { signal });

    const hooks = {
      render,
      notice: showNotice,
      changed(change?: Change) {
        if (change?.type === "config")
          bindKeys(change.config.keys.log, change.config.keys.palette);
        // The labels' statuses follow the store. Only their change renders
        // the rows anew, which would take the anchor of an open menu.
        else if (graph && statusesNow() !== statuses) render();
      },
      // Back in the log after the cursor was in the conversation beside
      // it: that conversation's branch is the current one.
      activated() {
        const beside = inActiveWindow(root) && addressBeside(root);
        const [, page, there = "", id = ""] = beside
          ? new URL(beside, location.href).pathname
              .split("/")
              .map(decodeURIComponent)
          : [];
        const known = family.family;
        const infos = [...store.targets.values()].map((t) => t.info);
        if (
          page === "agents" &&
          known &&
          findMachine(infos, there)?.id === findMachine(infos, machine)?.id &&
          known.branches.some((b) => b.id === id && b.agent)
        )
          setCurrent(id);
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();

    return {
      snapshot: () => way,
      restored: restored.then(() => restoreDialog(root)),
    };
  }

  return {
    title: () => {
      const name = graph?.lanes[0]?.name;
      return name ? `Branches of ${name}` : "Branches";
    },
    view,
    live: () => ({ family, level, folded: [...folded], current, graph }),
    snapshot: (): SavedLog => ({ level, folded: [...folded], current }),
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
    activated: () => {
      for (const view of views) view.activated();
    },
  };
}
