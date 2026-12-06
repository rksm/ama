// The tab's copy of the server's store, which the frame's stream of
// /api/events keeps current (frame.ts), and the theme. A buffer reads it at
// its mount and at each change that the frame passes on. The frame saves
// config.yaml's settings for the pages in the saved view (start.ts), and the
// pages read them there.

import type { Config } from "../server/config.ts";
import type {
  AgentView,
  Change,
  Clippy,
  Settings,
  State,
  TargetInfo,
} from "../server/state.ts";
import type { HealthIssue } from "../shared/status.ts";
import { linksBetween, type Note } from "../view/notes.ts";
import type { QuotaJson, QuotaPrices } from "../view/quota.ts";
import { findMachine } from "../view/view.ts";
import {
  savedTheme,
  saveView,
  showEmacsSelection,
  showKeyHints,
  showTheme,
} from "./start.ts";

/** The store as the frame heard it last. */
export const store = {
  /** Whether the first state came. */
  loaded: false,
  /** Whether the stream has been down for a while (stream.ts). */
  down: false,
  staleDays: 7,
  /** The server's switches. While "Show sub-agents" is off, the server sends no sub-agents. */
  settings: { showSubAgents: false, autoSummaries: false } as Settings,
  targets: new Map<
    string,
    { info: TargetInfo; agents: Map<string, AgentView> }
  >(),
  /** Which agent is Clippy, also while it does not run (CLIPPY.org). */
  clippy: null as Clippy | null,
  /** config.yaml as the server sent it last, or null before. */
  config: null as Config | null,
  /** Why the server refused config.yaml, if it did. */
  configError: null as string | null,
  /** The problem of each snippet file that the server skipped, as the server words it. */
  snippetProblems: [] as string[],
  /** The model accounts' quota as the server fetched it last, or null (BRIEF.org, "Quota"). */
  quota: null as QuotaJson | null,
  /** Why the server's last fetch of the quota failed, or null. */
  quotaError: null as string | null,
  /** The models' prices, which come with the quota. */
  prices: {} as QuotaPrices,
  /** The notes by ID (BRIEF.org, "Notes"). */
  notes: new Map<string, Note>(),
  /** The notes that link each note, by the linked note's ID (linksBetween), as of the server's last change of the notes. */
  linkedFrom: new Map<string, string[]>(),
  /** The problems of the notes' folder, as the server words them. */
  noteProblems: [] as string[],
  /** Active ambient health issues (STATUS.org). Empty when healthy or unsupported. */
  statusIssues: [] as HealthIssue[],
  /** The theme that the overview's menu picked. */
  theme: savedTheme(),
};

/** The store in the shape that the view takes (view.ts's buildView). */
export function storeState(): State {
  return {
    staleDays: store.staleDays,
    ...store.settings,
    targets: [...store.targets.values()].map(({ info, agents }) => ({
      ...info,
      agents: [...agents.values()],
    })),
    clippy: store.clippy,
  };
}

/**
 * Applies a change of the stream. The org notes' event "org" changes no part
 * of the store: the notes page reads the files again (notes.ts).
 */
export function apply(change: Change): void {
  if (change.type === "state") {
    store.loaded = true;
    store.staleDays = change.state.staleDays;
    const { showSubAgents, autoSummaries } = change.state;
    store.settings = { showSubAgents, autoSummaries };
    store.clippy = change.state.clippy;
    const maybeIssues = (
      change.state as State & { statusIssues?: HealthIssue[] }
    ).statusIssues;
    if (Array.isArray(maybeIssues)) store.statusIssues = maybeIssues;
    store.targets.clear();
    for (const { agents, ...info } of change.state.targets) {
      store.targets.set(info.id, {
        info,
        agents: new Map(agents.map((a) => [a.record.id, a])),
      });
    }
  } else if (change.type === "target") {
    const target = store.targets.get(change.target.id);
    if (target) target.info = change.target;
  } else if (change.type === "settings") {
    const { showSubAgents, autoSummaries } = change;
    store.settings = { showSubAgents, autoSummaries };
  } else if (change.type === "config") {
    const { config } = change;
    store.config = config;
    store.configError = change.error;
    store.staleDays = config.staleDays;
    // The pages read these through start.ts, and so does the next load.
    saveView({
      maxWidth: config.maxWidth,
      conversation: config.conversation,
      keys: config.keys,
      openFiles: config.openFiles,
      openLinks: config.openLinks,
      filtersPerTab: config.filtersPerTab,
      completion: config.completion,
      notesCopilot: config.notes.copilot,
      emacsSelection: config.emacsSelection,
      keyHints: config.keyHints,
      windmovePrompts: config.windmovePrompts,
      avy: config.avy,
    });
    showEmacsSelection(config.emacsSelection);
    showKeyHints(config.keyHints);
  } else if (change.type === "clippy") {
    store.clippy = change.clippy;
  } else if (change.type === "snippets") {
    store.snippetProblems = change.problems;
  } else if (change.type === "quota") {
    store.quota = change.quota;
    store.quotaError = change.error;
    store.prices = { ownPrices: change.ownPrices, prices: change.prices };
  } else if (change.type === "notes") {
    if (change.full) store.notes.clear();
    for (const note of change.notes) store.notes.set(note.id, note);
    for (const id of change.gone) store.notes.delete(id);
    store.linkedFrom = linksBetween(store.notes.values());
    store.noteProblems = change.problems;
  } else if (change.type === "agents") {
    const target = store.targets.get(change.target);
    if (!target) return;
    for (const agent of change.upsert)
      target.agents.set(agent.record.id, agent);
    for (const paneId of change.remove) target.agents.delete(paneId);
  }
}

/**
 * Sets an agent's unread mark in the tab's copy before the server's change
 * comes. Mark unread goes back to the overview at once (markUnread in
 * conversation.ts), so under "Unread only" the overview lists the agent and
 * selects its row at its first render. The server's next change of the
 * agent replaces the copy.
 */
export function setUnread(machine: string, id: string, unread: boolean): void {
  const infos = [...store.targets.values()].map((target) => target.info);
  const target = store.targets.get(findMachine(infos, machine)?.id ?? "");
  const agent = target?.agents.get(id);
  if (target && agent)
    target.agents.set(id, { ...agent, record: { ...agent.record, unread } });
}

/** Updates the tab's copy of active ambient health issues (STATUS.org). */
export function setStatusIssues(issues: HealthIssue[]): void {
  store.statusIssues = issues;
}

/** Shows the theme "auto", "light", or "dark", and saves it for every page and the next load. */
export function setTheme(theme: "auto" | "light" | "dark"): void {
  store.theme = theme;
  showTheme(theme);
  saveView({ theme });
}
