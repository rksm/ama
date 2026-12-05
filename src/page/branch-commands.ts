// The branch, merge, and side chat commands (BRIEF.org, "The menus"),
// which the log and the conversation page share.
// Each menu is a transient, as magit's: one key opens the app's menu
// (menu.ts) under an anchor, and a single key there runs an item or flips a
// switch. The caller names where the commands act: the family, the branch
// and the block at point, and the current branch. The menus' keys are the
// tables BRANCH_MENU, MERGE_MENU, and SIDE_MENU of keys.ts, with
// config.yaml's keys.

import type { AgentView } from "../server/state.ts";
import type { BranchJson, EntryRef, FamilyJson } from "../view/branches.ts";
import { closedApiPath } from "../view/closed.ts";
import type { MergeWay } from "../view/merge.ts";
import { findMachine } from "../view/view.ts";
import { post } from "./agent-panel.ts";
import { turnWords } from "./branch-page.ts";
import { askClose } from "./close-dialog.ts";
import { askFamilyWithout } from "./family.ts";
import { askFork } from "./fork-dialog.ts";
import { echo } from "./keyboard.ts";
import {
  BRANCH_MENU,
  type Commands,
  type KeySection,
  MERGE_MENU,
  SIDE_MENU,
  type Table,
  withKeys,
} from "./keys.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import { startMerge } from "./merge-box.ts";
import { openPalette } from "./palette.ts";
import { renameAgent } from "./runner-actions.ts";
import { closeSide, hasSide, sideForkPrompt, toggleSide } from "./side.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";

/** Where the commands act: the log's row, or the conversation's selected block. */
export interface BranchAt {
  /** The family, as GET /api/branches answers it. */
  family: FamilyJson;
  /** The key of the branch at point, in family.branches. */
  branch: string;
  /**
   * The block at point, in the offsets of the page of that branch's
   * `conversation`, or null for the branch's newest block. The commands
   * read only its offset and place.
   */
  block: Pick<EntryRef, "at" | "n"> | null;
  /** Whether point is on the side chat of that branch's agent, not on the branch. */
  side?: boolean;
  /** The key of the current branch: the one whose conversation last had the cursor. */
  current: string;
  /** The element that the menu hangs from, such as the row or the selected block. */
  anchor: HTMLElement;
  /**
   * Shows a page where the caller wants it: a new branch, the merge's
   * target with its merge box open, or a side chat's agent.
   */
  show: (address: string) => void;
  /** The calling buffer's notice, for a failure that should stay. */
  notice: (text: string) => void;
  /** The calling buffer's signal: a late answer shows nothing after it aborted. */
  signal: AbortSignal;
}

/** The menu's last showing, whose listener on its buffer's signal ends with it. */
let lastShown: AbortController | null = null;

/** Whether the merge menu's switch closes the source after a merge. It holds for the tab, as magit's switches do for a session. */
let closeSource = false;

/**
 * Shows a menu: each command of the table, with its configured key, and
 * what `items` says it does now. A command without an item does not show.
 */
function openMenu<T extends Table>(
  at: BranchAt,
  table: T,
  section: KeySection,
  note: string,
  items: Partial<
    Record<Commands<T>, Omit<MenuItem, "key" | "label"> & { label?: string }>
  >,
): void {
  const bound = withKeys(table, savedKeys(section));
  const shown = bound.flatMap((s) =>
    s.commands.flatMap((c) => {
      const item = items[c.name as Commands<T>];
      // A long label ends in an ellipsis (style.css): its title holds it whole.
      const label = item?.label ?? c.label;
      return item
        ? [{ title: label, ...item, label, key: c.keys[0], keys: c.keys }]
        : [];
    }),
  );
  // The menu goes with the buffer that opened it. A switch shows the menu
  // again, which ends the listener of its last showing.
  lastShown?.abort();
  const shows = new AbortController();
  lastShown = shows;
  showMenu(at.anchor, shown, {
    note,
    transient: true,
    onClose: () => shows.abort(),
  });
  at.signal.addEventListener(
    "abort",
    () => {
      if (menuAnchor() === at.anchor) closeMenu(false);
    },
    { once: true, signal: shows.signal },
  );
}

const branchOf = (at: BranchAt, key: string): BranchJson | undefined =>
  at.family.branches.find((b) => b.id === key);

/** A branch's name, as the menus and the merge box say it. */
const nameOf = (branch: BranchJson): string =>
  branch.agent?.name ?? `the part that ${branch.conversation} dropped`;

const isOpen = (branch: BranchJson | undefined): boolean =>
  !!branch?.agent && branch.agent.status !== "closed";

/** The machine's label, as the side chats and merge boxes key their agents. */
const machineLabel = (at: BranchAt): string => {
  const machine = findMachine(
    [...store.targets.values()].map((t) => t.info),
    at.family.machine,
  );
  return machine?.label ?? at.family.machine;
};

/** The store's view of an open agent of the family. */
function agentView(at: BranchAt, id: string): AgentView | undefined {
  const machine = findMachine(
    [...store.targets.values()].map((t) => t.info),
    at.family.machine,
  );
  return machine ? store.targets.get(machine.id)?.agents.get(id) : undefined;
}

/** What the block at point is, in words, such as "turn 3, …" or "its newest turn". */
const blockWords = (at: BranchAt, branch: BranchJson): string =>
  turnWords(branch, at.block?.at ?? null) ?? "the block";

// ---------------------------------------------------------------------------
// The branch menu

/** The branch menu: a new branch after the block at point, and rename. */
export function openBranchMenu(at: BranchAt): void {
  const branch = branchOf(at, at.branch);
  if (!branch) {
    echo("The log does not know this branch yet");
    return;
  }
  const open = isOpen(branch);
  openMenu(at, BRANCH_MENU, "branch-menu", nameOf(branch), {
    "branch-new": {
      label: `New branch after ${blockWords(at, branch)}`,
      run: () => newBranch(at, branch),
    },
    "branch-rename": {
      disabled: !open,
      ...(!open && { title: "Only an open branch takes a new name" }),
      run: () => {
        const view = agentView(at, branch.id);
        if (view) renameAgent(at.notice, at.family.machine, view);
        else echo("Only an open branch takes a new name");
      },
    },
  });
}

/**
 * Closes the branch at point, after the Close dialog, as k closes an agent
 * on the other pages. With `forget`, it leaves no entry in Recently
 * closed, so the branch leaves the log too.
 */
export function closeBranch(at: BranchAt, forget: boolean): void {
  const branch = branchOf(at, at.branch);
  if (at.side) echo("A side chat is no branch: its menu drops it");
  else if (!branch?.agent) echo("A dropped part has no agent to close");
  else if (isOpen(branch))
    void askClose(
      at.notice,
      at.signal,
      at.family.machine,
      branch.id,
      "close",
      machineLabel(at),
      forget,
    );
  else if (forget) void forgetBranch(at, branch);
  else echo(`${nameOf(branch)} is closed already: C-u forgets it`);
}

/**
 * Forgets a closed branch, as Forget on the Recently closed page does,
 * without a question. The branch then leaves the log.
 */
async function forgetBranch(at: BranchAt, branch: BranchJson): Promise<void> {
  const error = await post(
    closedApiPath(at.family.machine, branch.id, "forget"),
    {},
  );
  if (at.signal.aborted) return;
  if (error) return at.notice(`Could not forget ${nameOf(branch)}: ${error}`);
  echo(`Forgot ${nameOf(branch)}`);
  askFamilyWithout(at.family.machine, branch.id);
}

/**
 * The resets that wait for their branch's conversation page, by machine and
 * agent: the prompt to rewind to, in the page's offsets, and when x asked. The page runs the rewind, with its dialog, once it has loaded the
 * prompt (conversation.ts), and a reset that no page took within
 * RESET_WAIT_MS is gone.
 */
const resets = new Map<string, { at: number; asked: number }>();
const resetHeard = new Set<() => void>();
const RESET_WAIT_MS = 30_000;

/** The prompt that a reset of the agent's branch waits to rewind to, if any. */
export function pendingReset(machine: string, agent: string): number | null {
  const key = `${machine}/${agent}`;
  const reset = resets.get(key);
  if (reset && Date.now() - reset.asked > RESET_WAIT_MS) resets.delete(key);
  return resets.get(key)?.at ?? null;
}

/** Takes the agent's waiting reset: its page asks about the rewind now. */
export function takeReset(machine: string, agent: string): void {
  resets.delete(`${machine}/${agent}`);
}

/** Calls `heard` at each new reset, until the signal aborts. */
export function onReset(heard: () => void, signal: AbortSignal): void {
  resetHeard.add(heard);
  signal.addEventListener("abort", () => resetHeard.delete(heard), {
    once: true,
  });
}

/**
 * Resets the branch to the turn of the block at point, as git's reset: a
 * rewind to the prompt of the turn after it, which the branch's page asks
 * about in its Rewind dialog. A rewind goes back only to a prompt of the
 * branch's own, so the turn is one of its own turns, and the turn after
 * it is no merge.
 */
export function resetBranch(at: BranchAt): void {
  const branch = branchOf(at, at.branch);
  if (at.side) {
    echo("A side chat is no branch: keep it as a branch first");
    return;
  }
  if (!branch?.agent || !isOpen(branch)) {
    echo("Only an open branch resets");
    return;
  }
  const block = at.block;
  const index = block
    ? branch.turns.findLastIndex((turn) => turn.prompt.at <= block.at)
    : branch.turns.length - 1;
  const next = branch.turns[index + 1];
  if (index < 0)
    echo(
      "A reset goes back only along the branch's own turns: start a new branch after this block",
    );
  else if (!next) echo(`${nameOf(branch)} ends with this turn already`);
  else if (next.merge)
    echo(
      "The turn after it is a merge, and a rewind goes back only to a prompt: reset to the turn before",
    );
  else {
    resets.set(`${machineLabel(at)}/${branch.id}`, {
      at: next.prompt.at,
      asked: Date.now(),
    });
    // The page goes to the prompt, which loads it from an older page too.
    const { block: part } = next.prompt;
    const { address } = branch.agent;
    at.show(part ? `${address}#block=${part}` : address);
    for (const heard of resetHeard) heard();
  }
}

/** Opens the branch dialog for a branch after the block at point. */
function newBranch(at: BranchAt, branch: BranchJson): void {
  const source = branchOf(at, branch.conversation);
  if (!isOpen(source)) {
    echo("A closed branch starts no branch. Resume it first, then branch it.");
    return;
  }
  const block = at.block;
  askFork({
    show: at.show,
    notice: at.notice,
    signal: at.signal,
    machine: at.family.machine,
    agent: {
      id: branch.conversation,
      name: source?.agent?.name ?? null,
      conversation: true,
    },
    where: `On ${machineLabel(at)}.`,
    ...(block && {
      at: { at: block.at, text: `After ${blockWords(at, branch)}.` },
    }),
  });
}

// ---------------------------------------------------------------------------
// The merge menu

/**
 * The merge menu: the branch at point into the current one as a message,
 * as picked blocks, or as all its turns; the current one into another
 * branch; and the switch that closes the source afterwards.
 */
export function openMergeMenu(at: BranchAt): void {
  const current = branchOf(at, at.current);
  const point = branchOf(at, at.branch);
  if (!current || !point) {
    echo("The log does not know this branch yet");
    return;
  }
  if (at.side) {
    openSideKeep(at, point);
    return;
  }
  const source = point.id !== current.id ? nameOf(point) : "a branch";
  const into = (way: MergeWay) => () => mergeInto(at, way);
  openMenu(at, MERGE_MENU, "merge-menu", `Merge into ${nameOf(current)}`, {
    "merge-message": {
      label: `${source} into ${nameOf(current)}, as a message that it drafts`,
      run: into("message"),
    },
    "merge-blocks": {
      label: `${source} into ${nameOf(current)}, as picked blocks`,
      run: into("blocks"),
    },
    "merge-turns": {
      label: `${source} into ${nameOf(current)}, as all its turns`,
      run: into("turns"),
    },
    "merge-into-other": {
      label:
        point.id !== current.id && isOpen(point)
          ? `${nameOf(current)} into ${nameOf(point)}`
          : `${nameOf(current)} into another branch`,
      run: () => mergeOut(at),
    },
    "merge-close-source": {
      checked: closeSource,
      keepOpen: true,
      run: () => {
        closeSource = !closeSource;
        openMergeMenu(at);
      },
    },
  });
}

/** The branches that can be a merge's source: those with an agent, open or closed. */
const sources = (at: BranchAt, not: string) =>
  at.family.branches.filter((b) => b.agent && b.id !== not);

/** Merges the branch at point into the current one, or a branch picked in the palette when the two are one. */
function mergeInto(at: BranchAt, way: MergeWay): void {
  const current = branchOf(at, at.current);
  const point = branchOf(at, at.branch);
  if (!current || !point) return;
  if (point.id !== current.id) {
    merge(at, point, current, way);
    return;
  }
  pick(at, `Merge into ${nameOf(current)}`, sources(at, current.id), (b) =>
    merge(at, b, current, way),
  );
}

/** Merges the current branch into the open branch at point, or into one picked in the palette. */
function mergeOut(at: BranchAt): void {
  const current = branchOf(at, at.current);
  const point = branchOf(at, at.branch);
  if (!current) return;
  if (point && point.id !== current.id && isOpen(point)) {
    merge(at, current, point, "message");
    return;
  }
  pick(
    at,
    `Merge ${nameOf(current)} into`,
    at.family.branches.filter((b) => b.id !== current.id && isOpen(b)),
    (b) => merge(at, current, b, "message"),
  );
}

/** Opens the merge box on the target's page. */
function merge(
  at: BranchAt,
  source: BranchJson,
  target: BranchJson,
  way: MergeWay,
): void {
  if (!source.agent) {
    echo("A dropped part has no agent to merge from. Make it a branch first.");
    return;
  }
  if (!isOpen(target) || !target.agent) {
    echo(`${nameOf(target)} takes no merge: its agent is closed`);
    return;
  }
  startMerge(
    machineLabel(at),
    { id: target.id, name: target.agent.name },
    { id: source.id, name: source.agent.name },
    way,
    closeSource,
  );
  at.show(target.agent.address);
}

/** Lists branches in the palette, and runs `run` with the picked one. */
function pick(
  at: BranchAt,
  title: string,
  branches: BranchJson[],
  run: (branch: BranchJson) => void,
): void {
  if (!branches.length) {
    echo("No other branch fits");
    return;
  }
  openPalette(
    branches.map((b) => ({
      label: nameOf(b),
      detail: `${b.agent?.harness ?? ""} · ${b.agent?.status ?? ""} · ${b.turns.length} own turns`,
      run: () => run(b),
    })),
    title,
    { signal: at.signal },
  );
}

// ---------------------------------------------------------------------------
// The side chat menu

/** The side chat menu: ask at the block at point, keep the side chat as a branch, drop it. */
export function openSideMenu(at: BranchAt): void {
  const branch = branchOf(at, at.branch);
  const agent = branch && branchOf(at, branch.conversation);
  if (!branch || !agent?.agent) {
    echo("The log does not know this branch yet");
    return;
  }
  const key = `${machineLabel(at)}/${agent.id}`;
  const has = hasSide(key);
  const open = isOpen(agent);
  openMenu(at, SIDE_MENU, "side-menu", `Side chat of ${nameOf(agent)}`, {
    "side-ask": {
      label: `Ask a side question at ${blockWords(at, branch)}`,
      disabled: !open || has,
      ...(has && { title: "This branch has a side chat already" }),
      run: () => {
        const view = agentView(at, agent.id);
        if (!view) {
          echo("The dashboard does not list this agent yet");
          return;
        }
        toggleSide(
          key,
          view.record.runner.turns,
          at.block && {
            at: at.block.at,
            what: blockWords(at, branch),
          },
        );
        if (agent.agent) at.show(agent.agent.address);
      },
    },
    "side-keep": {
      disabled: !has || !open,
      run: () => keepSide(at, agent, key),
    },
    "side-drop": {
      disabled: !has,
      run: () => {
        closeSide(key);
        echo("Dropped the side chat");
      },
    },
  });
}

/** The merge menu on a side chat: it merges nothing until it is a branch, so the menu offers to keep it as one. */
function openSideKeep(at: BranchAt, branch: BranchJson): void {
  const agent = branchOf(at, branch.conversation);
  const key = agent?.agent && `${machineLabel(at)}/${agent.id}`;
  if (!agent || !key || !hasSide(key)) {
    echo("This branch has no side chat");
    return;
  }
  openMenu(
    at,
    SIDE_MENU,
    "side-menu",
    "A side chat is no merge source until it is kept as a branch",
    {
      "side-keep": {
        disabled: !isOpen(agent),
        run: () => keepSide(at, agent, key),
      },
    },
  );
}

/** Opens the branch dialog with the side chat as the branch's first prompt, after the block where it was asked. */
function keepSide(at: BranchAt, agent: BranchJson, key: string): void {
  const kept = sideForkPrompt(key);
  if (!kept) {
    echo("The side chat has no answer yet");
    return;
  }
  askFork({
    show: at.show,
    notice: at.notice,
    signal: at.signal,
    machine: at.family.machine,
    agent: {
      id: agent.id,
      name: agent.agent?.name ?? null,
      conversation: true,
    },
    where: `On ${machineLabel(at)}.`,
    ...(kept.at && {
      at: { at: kept.at.at, text: `After ${kept.at.what}.` },
    }),
    side: { prompt: kept.prompt, close: () => closeSide(key) },
  });
}
