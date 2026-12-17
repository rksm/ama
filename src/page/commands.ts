// Canonical Emacs-style M-x command names and domain sections for the command
// palette (BRIEF.org, "Keyboard"). Each binding in keys.ts keeps its internal
// `name` for runtime handlers and existing config.yaml files, while M-x shows
// the prefixed command name (`mx`) with its concise Marginalia description
// (`label`) grouped under sticky domain sections, with Settings & Quick
// Filters, Multiple Cursors, and Text Editing demoted to the bottom.

import {
  ARG_COMMANDS,
  CLOSED,
  CONVERSATION,
  type Context,
  LOG,
  NOTES,
  OUTLINE,
  OVERVIEW,
  QUOTA,
  ROUTINE_EDITOR,
  ROUTINES,
  ROUTINES_LOG,
  ROUTINES_TIMELINE,
  SEARCH,
  STATS,
  STATUS,
  STATUS_LOG,
  type Table,
  WORKERS,
} from "./keys.ts";

export type CommandSection =
  | "Agents"
  | "Conversation"
  | "Branching"
  | "Side Chat"
  | "Notes"
  | "Pins"
  | "Prompt"
  | "Workspaces"
  | "Labels"
  | "View & Filters"
  | "Closed"
  | "Stats"
  | "Quota"
  | "Routines"
  | "Search"
  | "Status & Logs"
  | "Copy"
  | "Navigation"
  | "Folding"
  | "Avy"
  | "Pages"
  | "Clippy"
  | "MCP"
  | "Snippets"
  | "Copilot"
  | "Windows"
  | "Buffers"
  | "Tabs"
  | "Core & Config"
  | "Settings & Quick Filters"
  | "Multiple Cursors"
  | "Text Editing";

/** Default display order of M-x sections: ama domains first, plumbing next, noisy sets last. */
export const SECTION_ORDER: readonly CommandSection[] = [
  "Agents",
  "Conversation",
  "Branching",
  "Side Chat",
  "Copy",
  "Notes",
  "Pins",
  "Prompt",
  "Workspaces",
  "Labels",
  "View & Filters",
  "Closed",
  "Stats",
  "Quota",
  "Routines",
  "Search",
  "Status & Logs",
  "Navigation",
  "Folding",
  "Avy",
  "Pages",
  "Clippy",
  "MCP",
  "Snippets",
  "Copilot",
  "Windows",
  "Buffers",
  "Tabs",
  "Core & Config",
  "Settings & Quick Filters",
  "Multiple Cursors",
  "Text Editing",
];

export type PageTableName =
  | "overview"
  | "conversation"
  | "closed"
  | "stats"
  | "quota"
  | "routines"
  | "routines-log"
  | "routines-timeline"
  | "routine-editor"
  | "search"
  | "notes"
  | "status"
  | "status-log"
  | "log"
  | "workers";

export interface CommandSpec {
  /** Canonical Emacs-style command name shown in M-x. */
  mx: string;
  /** Logical domain section in M-x. */
  section: CommandSection;
  /** Optional subtle scope tag when narrower than the section (e.g. "app", "note"). */
  tag?: string;
}

/** Primary section promoted to the top of M-x for each page. */
const PAGE_PRIMARY: Record<PageTableName, CommandSection> = {
  overview: "Agents",
  conversation: "Conversation",
  closed: "Closed",
  stats: "Stats",
  quota: "Quota",
  routines: "Routines",
  "routines-log": "Routines",
  "routines-timeline": "Routines",
  "routine-editor": "Routines",
  search: "Search",
  notes: "Notes",
  status: "Status & Logs",
  "status-log": "Status & Logs",
  log: "Branching",
  workers: "Agents",
};

/** Context-local section promoted ahead of everything when focus sits there. */
function focusSection(
  contexts: readonly Context[],
): CommandSection | undefined {
  if (contexts.includes("merge")) return "Branching";
  if (contexts.includes("editor")) return "Conversation";
  if (contexts.includes("note") || contexts.includes("note-editor"))
    return "Notes";
  if (contexts.includes("panel") || contexts.includes("question"))
    return "Prompt";
  return undefined;
}

/** Canonical M-x metadata by internal command name from keys.ts. */
const BASE_SPECS: Record<string, CommandSpec> = {
  // Core & Config
  palette: { mx: "ama-palette", section: "Core & Config" },
  "resume-list": { mx: "ama-resume-list", section: "Core & Config" },
  help: { mx: "ama-help", section: "Core & Config" },
  cancel: { mx: "ama-cancel", section: "Core & Config" },
  "edit-config": { mx: "config-edit", section: "Core & Config" },

  // Tabs
  "new-tab": { mx: "tab-new", section: "Tabs" },
  "close-tab": { mx: "tab-close", section: "Tabs" },
  "rename-tab": { mx: "tab-rename", section: "Tabs" },
  "next-tab": { mx: "tab-next", section: "Tabs", tag: "app" },
  "previous-tab": { mx: "tab-previous", section: "Tabs", tag: "app" },
  "move-tab-right": { mx: "tab-move-right", section: "Tabs", tag: "app" },
  "move-tab-left": { mx: "tab-move-left", section: "Tabs", tag: "app" },
  "reopen-tab": { mx: "tab-reopen", section: "Tabs", tag: "app" },
  "switch-to-tab": { mx: "tab-switch", section: "Tabs", tag: "app" },
  "select-tab-1": { mx: "tab-select-1", section: "Tabs", tag: "app" },
  "select-tab-2": { mx: "tab-select-2", section: "Tabs", tag: "app" },
  "select-tab-3": { mx: "tab-select-3", section: "Tabs", tag: "app" },
  "select-tab-4": { mx: "tab-select-4", section: "Tabs", tag: "app" },
  "select-tab-5": { mx: "tab-select-5", section: "Tabs", tag: "app" },
  "select-tab-6": { mx: "tab-select-6", section: "Tabs", tag: "app" },
  "select-tab-7": { mx: "tab-select-7", section: "Tabs", tag: "app" },
  "select-tab-8": { mx: "tab-select-8", section: "Tabs", tag: "app" },
  "select-tab-9": { mx: "tab-select-9", section: "Tabs", tag: "app" },
  "close-other-tabs": { mx: "tab-close-others", section: "Tabs", tag: "app" },
  "history-back": { mx: "tab-history-back", section: "Tabs", tag: "app" },
  "history-forward": { mx: "tab-history-forward", section: "Tabs", tag: "app" },

  // Windows (authentic Emacs names)
  "split-window-right": { mx: "split-window-right", section: "Windows" },
  "split-window-below": { mx: "split-window-below", section: "Windows" },
  "delete-window": { mx: "delete-window", section: "Windows" },
  "delete-other-windows": { mx: "delete-other-windows", section: "Windows" },
  "balance-windows": { mx: "balance-windows", section: "Windows" },
  "other-window": { mx: "other-window", section: "Windows" },
  "scroll-other-window": { mx: "scroll-other-window", section: "Windows" },
  "scroll-other-window-down": {
    mx: "scroll-other-window-down",
    section: "Windows",
  },
  "windmove-right": { mx: "windmove-right", section: "Windows" },
  "windmove-left": { mx: "windmove-left", section: "Windows" },
  "windmove-up": { mx: "windmove-up", section: "Windows" },
  "windmove-down": { mx: "windmove-down", section: "Windows" },
  "winner-undo": { mx: "winner-undo", section: "Windows" },
  "winner-redo": { mx: "winner-redo", section: "Windows" },

  // Buffers (authentic Emacs names)
  "switch-to-buffer": { mx: "switch-to-buffer", section: "Buffers" },
  "switch-to-buffer-other-window": {
    mx: "switch-to-buffer-other-window",
    section: "Buffers",
  },
  "previous-buffer": { mx: "previous-buffer", section: "Buffers" },
  "next-buffer": { mx: "next-buffer", section: "Buffers" },
  "kill-buffer": { mx: "kill-buffer", section: "Buffers" },

  // Pages
  overview: { mx: "overview-open", section: "Pages" },
  "recently-closed": { mx: "closed-open", section: "Pages" },
  stats: { mx: "stats-open", section: "Pages" },
  quota: { mx: "quota-open", section: "Pages" },
  routines: { mx: "routines-open", section: "Pages" },
  "routines-timeline": { mx: "routines-timeline-open", section: "Pages" },
  status: { mx: "status-open", section: "Pages" },
  "search-sessions": { mx: "search-open", section: "Pages" },

  // Agents
  "new-agent": { mx: "agent-new", section: "Agents" },
  "agent-start-meta": { mx: "agent-start-meta", section: "Agents" },
  "agent-start-scratch": { mx: "agent-start-scratch", section: "Agents" },
  close: { mx: "agent-close", section: "Agents" },
  "close-and-cleanup": { mx: "agent-close-and-cleanup", section: "Agents" },
  "cancel-wait": { mx: "agent-cancel-wait", section: "Agents" },
  "keep-warm": { mx: "agent-keep-warm", section: "Agents" },
  "compact-window": { mx: "agent-compact-window", section: "Agents" },
  stop: { mx: "agent-stop", section: "Agents" },
  resume: { mx: "agent-resume", section: "Agents" },
  restart: { mx: "agent-restart", section: "Agents" },
  "restart-all": { mx: "agent-restart-all", section: "Agents" },
  "resume-after-restart": {
    mx: "agent-resume-after-reboot",
    section: "Agents",
  },
  "new-conversation": { mx: "agent-new-conversation", section: "Agents" },
  "change-folder": { mx: "agent-change-directory", section: "Agents" },
  "rename-agent": { mx: "agent-rename", section: "Agents" },
  "move-agent": { mx: "agent-move", section: "Agents" },
  "permission-mode": { mx: "agent-permission-mode", section: "Agents" },
  model: { mx: "agent-model", section: "Agents" },
  refresh: { mx: "agent-refresh", section: "Agents" },
  "refresh-all": { mx: "agent-refresh-all", section: "Agents" },
  "refresh-summary": { mx: "agent-refresh-summary", section: "Agents" },
  "status-needs_you": { mx: "agent-status-needs-you", section: "Agents" },
  "status-in_progress": { mx: "agent-status-in-progress", section: "Agents" },
  "status-done": { mx: "agent-status-done", section: "Agents" },
  "hide-agent": { mx: "agent-hide", section: "Agents" },
  "hide-agent-forever": { mx: "agent-hide-forever", section: "Agents" },
  "status-silenced": { mx: "agent-silence", section: "Agents" },
  "mark-unread": { mx: "agent-mark-unread", section: "Agents" },
  "mark-row": { mx: "overview-mark-row", section: "Agents" },
  "mark-all": { mx: "overview-mark-all", section: "Agents" },
  "unmark-all": { mx: "overview-unmark-all", section: "Agents" },
  "invert-marks": { mx: "overview-invert-marks", section: "Agents" },
  "mark-unread-stay": {
    mx: "agent-mark-unread-stay",
    section: "Agents",
    tag: "prompt",
  },
  "show-runner-log": { mx: "agent-show-runner-log", section: "Agents" },
  subagents: { mx: "agent-sub-agents", section: "Agents" },
  "next-agent": { mx: "agent-next", section: "Agents", tag: "prompt" },
  "previous-agent": { mx: "agent-previous", section: "Agents", tag: "prompt" },

  // Conversation
  prompt: { mx: "conversation-prompt", section: "Conversation" },
  "edit-block": { mx: "conversation-edit-block", section: "Conversation" },
  "save-edit": {
    mx: "conversation-save-edit",
    section: "Conversation",
    tag: "editor",
  },
  "cancel-edit": {
    mx: "conversation-cancel-edit",
    section: "Conversation",
    tag: "editor",
  },
  rewind: { mx: "conversation-rewind", section: "Conversation" },
  "view-block": { mx: "conversation-view-block", section: "Conversation" },
  "show-progress": {
    mx: "conversation-toggle-progress",
    section: "Conversation",
  },
  "show-summary": {
    mx: "conversation-toggle-summary",
    section: "Conversation",
  },
  "show-context": {
    mx: "conversation-toggle-context",
    section: "Conversation",
  },
  "show-tools": { mx: "conversation-toggle-tools", section: "Conversation" },
  "show-thinking": {
    mx: "conversation-toggle-thinking",
    section: "Conversation",
  },
  "collapse-agent-messages": {
    mx: "conversation-toggle-agent-messages",
    section: "Conversation",
  },

  // Workspaces
  "new-workspace": { mx: "workspace-new", section: "Workspaces" },
  "rename-workspace": { mx: "workspace-rename", section: "Workspaces" },
  "move-workspace": { mx: "workspace-move", section: "Workspaces" },
  narrow: { mx: "workspace-narrow", section: "Workspaces" },
  widen: { mx: "workspace-widen", section: "Workspaces" },

  // Labels
  "edit-labels": { mx: "label-edit", section: "Labels" },
  "filter-label": { mx: "label-filter", section: "Labels" },

  // Prompt
  send: { mx: "prompt-send", section: "Prompt" },
  steer: { mx: "prompt-steer", section: "Prompt" },
  "steer-queued": { mx: "prompt-steer-queued", section: "Prompt" },
  "take-out-queued": { mx: "prompt-take-out-queued", section: "Prompt" },
  "stage-prompt": { mx: "prompt-stage", section: "Prompt" },
  "pop-staged-prompt": { mx: "prompt-pop-staged", section: "Prompt" },
  "previous-sent-prompt": { mx: "prompt-previous-sent", section: "Prompt" },
  "next-sent-prompt": { mx: "prompt-next-sent", section: "Prompt" },
  "search-prompts": { mx: "prompt-search-history", section: "Prompt" },
  "insert-conversation": {
    mx: "prompt-insert-agent-links",
    section: "Prompt",
  },
  "immediate-send": {
    mx: "prompt-immediate-send-toggle",
    section: "Prompt",
  },
  "immediate-send-on": { mx: "prompt-immediate-send-on", section: "Prompt" },
  "immediate-send-off": { mx: "prompt-immediate-send-off", section: "Prompt" },
  "generate-recommended-reply": {
    mx: "prompt-recommend-reply",
    section: "Prompt",
  },
  "answer-question": { mx: "prompt-answer-question", section: "Prompt" },

  // Snippets
  "insert-snippet": { mx: "snippet-insert", section: "Snippets" },
  "new-snippet": { mx: "snippet-new", section: "Snippets" },
  "edit-snippet": { mx: "snippet-edit", section: "Snippets" },

  // Copilot
  "copilot-accept-completion": {
    mx: "copilot-accept-completion",
    section: "Copilot",
  },
  "copilot-accept-completion-by-word": {
    mx: "copilot-accept-completion-by-word",
    section: "Copilot",
  },
  "copilot-accept-completion-by-line": {
    mx: "copilot-accept-completion-by-line",
    section: "Copilot",
  },
  "copilot-next-completion": {
    mx: "copilot-next-completion",
    section: "Copilot",
  },
  "copilot-previous-completion": {
    mx: "copilot-previous-completion",
    section: "Copilot",
  },
  "copilot-complete": { mx: "copilot-complete", section: "Copilot" },
  "copilot-mode": { mx: "copilot-mode", section: "Copilot" },
  "copilot-restart": { mx: "copilot-restart", section: "Copilot" },

  // Notes
  notes: { mx: "note-open-page", section: "Notes" },
  // The notes page (notes.ts): its tree, its document, and the document's edit.
  "open-row": { mx: "note-open-row", section: "Notes" },
  "close-row": { mx: "note-close-row", section: "Notes" },
  "into-document": { mx: "note-focus-document", section: "Notes" },
  "to-tree": { mx: "note-focus-tree", section: "Notes" },
  "edit-document": { mx: "note-edit-document", section: "Notes" },
  "open-in-emacs": { mx: "note-open-in-emacs", section: "Notes" },
  "accept-edit": { mx: "note-accept-edit", section: "Notes", tag: "editor" },
  "reject-edit": { mx: "note-reject-edit", section: "Notes", tag: "editor" },
  "drop-edit": { mx: "note-drop-edit", section: "Notes", tag: "editor" },
  "new-note": { mx: "note-new", section: "Notes" },
  "all-notes": { mx: "note-list-all", section: "Notes" },
  "list-notes": { mx: "note-list-all", section: "Notes" },
  "insert-note-links": { mx: "note-insert-links", section: "Notes" },
  "note-block": { mx: "note-add-on-block", section: "Notes" },
  "note-file": { mx: "note-pick-file", section: "Notes", tag: "editor" },
  "move-note": { mx: "note-move", section: "Notes", tag: "note" },
  "promote-heading": {
    mx: "note-promote-heading",
    section: "Notes",
    tag: "editor",
  },
  "demote-heading": {
    mx: "note-demote-heading",
    section: "Notes",
    tag: "editor",
  },
  "move-subtree-up": {
    mx: "note-move-subtree-up",
    section: "Notes",
    tag: "editor",
  },
  "move-subtree-down": {
    mx: "note-move-subtree-down",
    section: "Notes",
    tag: "editor",
  },
  "insert-heading": {
    mx: "note-insert-heading",
    section: "Notes",
    tag: "editor",
  },
  "promote-subtree": {
    mx: "note-promote-subtree",
    section: "Notes",
    tag: "editor",
  },
  "demote-subtree": {
    mx: "note-demote-subtree",
    section: "Notes",
    tag: "editor",
  },
  "insert-heading-after": {
    mx: "note-insert-heading-after-subtree",
    section: "Notes",
    tag: "editor",
  },
  "insert-todo-heading": {
    mx: "note-insert-todo-heading",
    section: "Notes",
    tag: "editor",
  },
  "insert-todo-heading-after": {
    mx: "note-insert-todo-heading-after-subtree",
    section: "Notes",
    tag: "editor",
  },
  "toggle-heading": {
    mx: "note-toggle-heading",
    section: "Notes",
    tag: "editor",
  },
  "next-todo-word": {
    mx: "note-next-todo-word",
    section: "Notes",
    tag: "editor",
  },
  "previous-todo-word": {
    mx: "note-previous-todo-word",
    section: "Notes",
    tag: "editor",
  },
  "priority-up": { mx: "note-priority-up", section: "Notes", tag: "editor" },
  "priority-down": {
    mx: "note-priority-down",
    section: "Notes",
    tag: "editor",
  },
  "set-priority": { mx: "note-set-priority", section: "Notes", tag: "editor" },
  schedule: { mx: "note-schedule", section: "Notes", tag: "editor" },
  deadline: { mx: "note-deadline", section: "Notes", tag: "editor" },
  timestamp: { mx: "note-timestamp", section: "Notes", tag: "editor" },
  "timestamp-inactive": {
    mx: "note-timestamp-inactive",
    section: "Notes",
    tag: "editor",
  },
  "cut-subtree": { mx: "note-cut-subtree", section: "Notes", tag: "editor" },
  "copy-subtree": { mx: "note-copy-subtree", section: "Notes", tag: "editor" },
  "paste-subtree": {
    mx: "note-paste-subtree",
    section: "Notes",
    tag: "editor",
  },
  "into-note": { mx: "note-focus-margin", section: "Notes" },
  "toggle-margin": { mx: "note-toggle-margin", section: "Notes" },
  "leave-notes": { mx: "note-leave-margin", section: "Notes", tag: "note" },
  "show-on-notes-page": {
    mx: "note-show-on-page",
    section: "Notes",
    tag: "note",
  },
  "note-quote-into-prompt": {
    mx: "note-quote-into-prompt",
    section: "Notes",
    tag: "note",
  },
  "open-note": { mx: "note-open", section: "Notes", tag: "note" },
  "edit-note": { mx: "note-edit", section: "Notes", tag: "note" },
  "next-note": { mx: "note-next", section: "Notes", tag: "note" },
  "previous-note": { mx: "note-previous", section: "Notes", tag: "note" },
  "next-link": { mx: "note-next-link", section: "Notes", tag: "note" },
  "previous-link": { mx: "note-previous-link", section: "Notes", tag: "note" },
  "toggle-task": { mx: "note-toggle-task", section: "Notes", tag: "note" },
  "toggle-note-done": { mx: "note-toggle-done", section: "Notes", tag: "note" },
  "note-labels": { mx: "note-edit-labels", section: "Notes", tag: "note" },
  "delete-note": { mx: "note-delete", section: "Notes", tag: "note" },
  "note-source": { mx: "note-goto-source", section: "Notes", tag: "note" },
  "copy-note-link": { mx: "note-copy-link", section: "Notes", tag: "note" },
  "copy-note-quote": { mx: "note-copy-quote", section: "Notes", tag: "note" },
  "filter-state": { mx: "note-filter-tree-state", section: "Notes" },
  "filter-tag": { mx: "note-filter-tree-tag", section: "Notes" },

  // Pins
  "all-pins": { mx: "pin-list-all", section: "Pins" },
  pins: { mx: "pin-list-all", section: "Pins" },
  "pin-block": { mx: "pin-toggle", section: "Pins" },
  "pin-box": { mx: "pin-toggle-box", section: "Pins" },
  "next-pin": { mx: "pin-next", section: "Pins" },
  "previous-pin": { mx: "pin-previous", section: "Pins" },
  "note-pin": { mx: "pin-note", section: "Pins" },
  "go-to-pinned": { mx: "pin-goto", section: "Pins" },
  "back-from-pinned": { mx: "pin-back", section: "Pins" },

  // Branching & Merging
  "new-branch": { mx: "branch-new", section: "Branching" },
  "reset-branch": { mx: "branch-reset", section: "Branching" },
  "widen-workers": { mx: "workers-widen", section: "Agents" },
  "narrow-workers": { mx: "workers-narrow", section: "Agents" },
  "next-topic": { mx: "worker-next-topic", section: "Agents" },
  "previous-topic": { mx: "worker-previous-topic", section: "Agents" },
  "show-workers": { mx: "workers", section: "Agents" },
  "filter-workers": { mx: "worker-filter", section: "Agents" },
  "preview-worker": { mx: "worker-preview", section: "Agents" },
  "visit-worker": { mx: "worker-visit", section: "Agents" },
  "back-to-lead": { mx: "worker-back-to-lead", section: "Agents" },
  "quit-workers": { mx: "workers-quit", section: "Agents" },
  "add-worker": { mx: "worker-add", section: "Agents" },
  "move-worker": { mx: "worker-move", section: "Agents" },
  "rename-topic": { mx: "worker-rename-topic", section: "Agents" },
  "unlink-worker": { mx: "worker-unlink", section: "Agents" },
  "dismiss-report": { mx: "worker-dismiss-report", section: "Agents" },
  "branch-log": { mx: "branch-log", section: "Branching" },
  "next-branch": { mx: "branch-next", section: "Branching" },
  "previous-branch": { mx: "branch-previous", section: "Branching" },
  "branch-point": { mx: "branch-point", section: "Branching" },
  "branch-parent": { mx: "branch-parent", section: "Branching" },
  "branch-menu": { mx: "branch-menu", section: "Branching" },
  "merge-menu": { mx: "merge-menu", section: "Branching" },
  merge: { mx: "merge-run", section: "Branching", tag: "merge" },
  "cancel-merge": { mx: "merge-cancel", section: "Branching", tag: "merge" },
  "next-merge-way": {
    mx: "merge-next-way",
    section: "Branching",
    tag: "merge",
  },
  "select-branch": { mx: "branch-log-select", section: "Branching" },
  visit: { mx: "branch-log-visit", section: "Branching" },
  "show-row": { mx: "branch-log-preview", section: "Branching" },
  "level-1": { mx: "branch-log-level-1", section: "Branching" },
  "level-2": { mx: "branch-log-level-2", section: "Branching" },
  "level-3": { mx: "branch-log-level-3", section: "Branching" },
  quit: { mx: "branch-log-quit", section: "Branching" },

  // Side Chat
  "side-question": { mx: "side-toggle", section: "Side Chat" },
  "close-side-question": { mx: "side-close", section: "Side Chat" },
  "side-menu": { mx: "side-menu", section: "Side Chat" },

  // Copy
  "copy-agent-id": { mx: "copy-agent-id", section: "Copy" },
  "copy-agent-link": { mx: "copy-agent-link", section: "Copy" },
  "copy-agent": { mx: "copy-agent-link", section: "Copy" },
  "copy-session": { mx: "copy-session-id", section: "Copy" },
  "copy-folder": { mx: "copy-working-directory", section: "Copy" },
  "copy-name": { mx: "copy-name", section: "Copy" },
  "copy-block": { mx: "copy-block", section: "Copy" },
  "copy-block-part": { mx: "copy-block-part", section: "Copy" },
  "copy-quote": { mx: "copy-quote", section: "Copy" },
  "copy-markdown-file": { mx: "copy-markdown-file", section: "Copy" },
  "copy-block-link": { mx: "copy-block-link", section: "Copy" },
  "quote-into-prompt": { mx: "prompt-quote-block", section: "Prompt" },
  "copy-resume": { mx: "copy-resume-command", section: "Copy" },
  "copy-file": { mx: "copy-session-file", section: "Copy" },
  "copy-file-line": { mx: "copy-session-file-line", section: "Copy" },
  "copy-match": { mx: "copy-match-link", section: "Copy" },

  // Navigation
  back: { mx: "nav-back", section: "Navigation" },
  open: { mx: "nav-open-panel", section: "Navigation" },
  conversation: { mx: "nav-open-conversation", section: "Navigation" },
  "conversation-other-window": {
    mx: "nav-open-conversation-other-window",
    section: "Navigation",
  },
  "display-other-window": {
    mx: "nav-display-conversation-other-window",
    section: "Navigation",
  },
  "open-link": { mx: "nav-open-link", section: "Navigation" },
  "open-skill": { mx: "nav-open-skill", section: "Navigation" },
  "agent-link-other-window": {
    mx: "nav-open-link-other-window",
    section: "Navigation",
  },
  jump: { mx: "nav-jump", section: "Navigation" },
  "next-row": { mx: "nav-next-row", section: "Navigation" },
  "previous-row": { mx: "nav-previous-row", section: "Navigation" },
  "next-group": { mx: "nav-next-group", section: "Navigation" },
  "previous-group": { mx: "nav-previous-group", section: "Navigation" },
  "group-header": { mx: "nav-group-header", section: "Navigation" },
  "next-waiting": { mx: "nav-next-waiting", section: "Navigation" },
  "previous-waiting": { mx: "nav-previous-waiting", section: "Navigation" },
  "first-row": { mx: "nav-first-row", section: "Navigation" },
  "last-row": { mx: "nav-last-row", section: "Navigation" },
  "next-block": { mx: "nav-next-block", section: "Navigation" },
  "next-heading": { mx: "nav-next-heading", section: "Navigation" },
  "previous-heading": { mx: "nav-previous-heading", section: "Navigation" },
  "next-visible-heading": {
    mx: "nav-next-visible-heading",
    section: "Navigation",
  },
  "previous-visible-heading": {
    mx: "nav-previous-visible-heading",
    section: "Navigation",
  },
  "forward-heading-same-level": {
    mx: "nav-forward-heading-same-level",
    section: "Navigation",
  },
  "backward-heading-same-level": {
    mx: "nav-backward-heading-same-level",
    section: "Navigation",
  },
  "up-heading": { mx: "nav-up-heading", section: "Navigation" },
  "jump-to-heading": { mx: "nav-jump-to-heading", section: "Navigation" },
  "follow-link": { mx: "nav-follow-link", section: "Navigation" },
  "previous-block": { mx: "nav-previous-block", section: "Navigation" },
  "backward-block": { mx: "nav-backward-block", section: "Navigation" },
  "forward-block": { mx: "nav-forward-block", section: "Navigation" },
  "next-prompt": { mx: "nav-next-prompt", section: "Navigation" },
  "previous-prompt": { mx: "nav-previous-prompt", section: "Navigation" },
  "first-block": { mx: "nav-first-block", section: "Navigation" },
  "last-block": { mx: "nav-last-block", section: "Navigation" },
  "page-down": { mx: "nav-page-down", section: "Navigation" },
  "page-up": { mx: "nav-page-up", section: "Navigation" },
  recenter: { mx: "nav-recenter", section: "Navigation" },
  "scroll-line-down": { mx: "nav-scroll-line-down", section: "Navigation" },
  "scroll-line-up": { mx: "nav-scroll-line-up", section: "Navigation" },
  "scroll-down": {
    mx: "nav-scroll-conversation-down",
    section: "Navigation",
    tag: "prompt",
  },
  "scroll-up": {
    mx: "nav-scroll-conversation-up",
    section: "Navigation",
    tag: "prompt",
  },

  // Folding
  "toggle-fold": { mx: "fold-toggle", section: "Folding" },
  "toggle-fold-all": { mx: "fold-toggle-all", section: "Folding" },
  fold: { mx: "fold-close", section: "Folding" },
  unfold: { mx: "fold-open", section: "Folding" },
  "fold-heading": { mx: "fold-cycle-heading", section: "Folding" },
  "cycle-folds": { mx: "fold-cycle-file", section: "Folding" },

  // Avy
  "avy-goto-char-timer": { mx: "avy-goto-char-timer", section: "Avy" },
  "avy-goto-char-2-above": { mx: "avy-goto-char-2-above", section: "Avy" },
  "avy-goto-char-2-below": { mx: "avy-goto-char-2-below", section: "Avy" },

  // View & Filters
  "show-all": { mx: "view-show-all", section: "View & Filters" },
  "show-open": { mx: "view-show-open", section: "View & Filters" },
  "show-turn": { mx: "view-show-turn", section: "View & Filters" },
  "show-done": { mx: "view-show-done", section: "View & Filters" },
  "show-you": { mx: "view-show-attention", section: "View & Filters" },
  "chip-blocked": { mx: "view-toggle-blocked", section: "View & Filters" },
  "chip-working": { mx: "view-toggle-working", section: "View & Filters" },
  "chip-needs_you": { mx: "view-toggle-needs-you", section: "View & Filters" },
  "chip-in_progress": {
    mx: "view-toggle-in-progress",
    section: "View & Filters",
  },
  "chip-done": { mx: "view-toggle-done", section: "View & Filters" },
  "chip-unsummarized": {
    mx: "view-toggle-unsummarized",
    section: "View & Filters",
  },
  "chip-silenced": { mx: "view-toggle-silenced", section: "View & Filters" },
  "unread-only": { mx: "view-toggle-unread-only", section: "View & Filters" },
  "hide-stale": { mx: "view-toggle-hide-stale", section: "View & Filters" },
  "set-stale-age": { mx: "view-set-stale-age", section: "View & Filters" },
  "reset-stale-age": { mx: "view-reset-stale-age", section: "View & Filters" },
  "sub-agents": { mx: "view-toggle-sub-agents", section: "View & Filters" },
  compact: { mx: "view-toggle-compact", section: "View & Filters" },
  "show-cache": { mx: "view-toggle-cache", section: "View & Filters" },
  "keep-branches": {
    mx: "view-toggle-keep-branches",
    section: "View & Filters",
  },
  "cache-only": { mx: "view-toggle-cache-only", section: "View & Filters" },
  "waits-only": { mx: "view-toggle-waits-only", section: "View & Filters" },
  "sort-cache": { mx: "view-toggle-sort-by-cache", section: "View & Filters" },
  "group-by": { mx: "view-group-by", section: "View & Filters" },
  "toggle-group": {
    mx: "view-toggle-workspace-grouping",
    section: "View & Filters",
  },
  "sort-by": { mx: "view-sort-by", section: "View & Filters" },
  "reset-filters": { mx: "view-reset-filters", section: "View & Filters" },
  search: { mx: "view-search", section: "View & Filters" },
  reload: { mx: "view-reload", section: "View & Filters" },

  // Closed
  "show-log": { mx: "closed-show-log", section: "Closed" },
  forget: { mx: "closed-forget", section: "Closed" },
  "show-runs": { mx: "closed-toggle-runs", section: "Closed" },

  // Stats
  range: { mx: "stats-range", section: "Stats" },
  "add-filter": { mx: "stats-add-filter", section: "Stats" },
  "clear-filters": { mx: "stats-clear-filters", section: "Stats" },
  "count-sub-agents": { mx: "stats-toggle-sub-agents", section: "Stats" },
  "fetch-prices": { mx: "stats-refresh-prices", section: "Stats" },

  // Quota
  "fetch-quota": { mx: "quota-refresh", section: "Quota" },
  "quota-window": { mx: "quota-mode-line-window", section: "Quota" },
  "windows-span": { mx: "quota-toggle-span", section: "Quota" },
  "windows-earlier": { mx: "quota-pan-earlier", section: "Quota" },
  "windows-later": { mx: "quota-pan-later", section: "Quota" },
  "windows-now": { mx: "quota-pan-now", section: "Quota" },

  // Routines
  "open-routine": { mx: "routine-open", section: "Routines" },
  "pause-routine": { mx: "routine-pause-or-resume", section: "Routines" },
  "run-routine": { mx: "routine-run-now", section: "Routines" },
  "toggle-trial": { mx: "routine-toggle-trial", section: "Routines" },
  "toggle-limits": { mx: "routine-toggle-limits", section: "Routines" },
  "toggle-trigger": { mx: "routine-toggle-trigger", section: "Routines" },
  "change-trigger": { mx: "routine-trigger", section: "Routines" },
  "pick-approver": { mx: "routine-pick-approver", section: "Routines" },
  "clear-approver": { mx: "routine-clear-approver", section: "Routines" },
  "tidy-memory": { mx: "routine-tidy-now", section: "Routines" },
  "toggle-tidy-mode": { mx: "routine-toggle-tidy-mode", section: "Routines" },
  "pick-tidy-schedule": { mx: "routine-tidy-schedule", section: "Routines" },
  "talk-to-keeper": { mx: "routine-talk-to-keeper", section: "Routines" },
  "change-routine": { mx: "routine-change", section: "Routines" },
  "rename-routine": { mx: "routine-rename", section: "Routines" },
  "move-routine": { mx: "routine-move", section: "Routines" },
  "remove-routine": { mx: "routine-remove", section: "Routines" },
  "open-run": { mx: "routine-open-run", section: "Routines" },
  "answer-entry": { mx: "routine-answer", section: "Routines" },
  "wrong-result": { mx: "routine-correct-result", section: "Routines" },
  "undo-change": { mx: "routine-undo-change", section: "Routines" },
  "toggle-all-routines": {
    mx: "routine-log-toggle-all",
    section: "Routines",
  },
  "toggle-log-book": {
    mx: "routine-toggle-log-book",
    section: "Routines",
  },
  "toggle-timeline": {
    mx: "routine-toggle-timeline",
    section: "Routines",
  },
  "routine-start": { mx: "routine-start", section: "Routines" },
  "show-timer-log": { mx: "routine-timer-log", section: "Routines" },
  "show-timeline": { mx: "routines-timeline-open", section: "Routines" },
  "next-item": { mx: "routine-timeline-next-item", section: "Routines" },
  "previous-item": {
    mx: "routine-timeline-previous-item",
    section: "Routines",
  },
  "zoom-6h": { mx: "routine-timeline-zoom-6h", section: "Routines" },
  "zoom-24h": { mx: "routine-timeline-zoom-24h", section: "Routines" },
  "zoom-7d": { mx: "routine-timeline-zoom-7d", section: "Routines" },
  "zoom-in": { mx: "routine-timeline-zoom-in", section: "Routines" },
  "zoom-out": { mx: "routine-timeline-zoom-out", section: "Routines" },
  "pan-earlier": { mx: "routine-timeline-pan-earlier", section: "Routines" },
  "pan-later": { mx: "routine-timeline-pan-later", section: "Routines" },
  "jump-now": { mx: "routine-timeline-jump-now", section: "Routines" },
  "cycle-watch": { mx: "routine-timeline-cycle-watch", section: "Routines" },
  "toggle-future": {
    mx: "routine-timeline-toggle-future",
    section: "Routines",
  },
  "toggle-runs": { mx: "routine-timeline-toggle-runs", section: "Routines" },
  "toggle-active-only": {
    mx: "routine-timeline-toggle-active-only",
    section: "Routines",
  },
  "open-item": { mx: "routine-timeline-open-item", section: "Routines" },
  "sort-routines": { mx: "routine-sort", section: "Routines" },
  "toggle-routine-grouping": {
    mx: "routine-toggle-grouping",
    section: "Routines",
  },
  "toggle-event-lines": {
    mx: "routine-toggle-event-lines",
    section: "Routines",
  },
  "commit-routine": { mx: "routine-editor-commit", section: "Routines" },
  "drop-routine": { mx: "routine-editor-discard", section: "Routines" },
  "toggle-yaml": { mx: "routine-editor-toggle-yaml", section: "Routines" },
  "view-overview": { mx: "routine-section-setup", section: "Routines" },
  "view-runs": { mx: "routine-section-runs", section: "Routines" },
  "view-events": { mx: "routine-section-events", section: "Routines" },
  "view-checks": { mx: "routine-section-checks", section: "Routines" },
  "view-access": { mx: "routine-section-access", section: "Routines" },
  "view-files": { mx: "routine-section-files", section: "Routines" },
  "next-view": { mx: "routine-next-section", section: "Routines" },
  "previous-view": { mx: "routine-previous-section", section: "Routines" },

  // Search
  "toggle-regex": { mx: "search-toggle-regex", section: "Search" },
  "toggle-word": { mx: "search-toggle-word", section: "Search" },
  "cycle-case": { mx: "search-cycle-case", section: "Search" },
  "cycle-state": { mx: "search-cycle-state", section: "Search" },
  "reset-search": { mx: "search-reset", section: "Search" },
  "export-results": { mx: "search-export", section: "Search" },

  // Status & Logs
  "all-machines": { mx: "status-all-machines", section: "Status & Logs" },
  "pick-machine": { mx: "status-pick-machine", section: "Status & Logs" },
  "toggle-metrics": { mx: "status-toggle-metrics", section: "Status & Logs" },
  "toggle-load-mode": {
    mx: "status-toggle-load-mode",
    section: "Status & Logs",
  },
  "metrics-range": { mx: "status-metrics-range", section: "Status & Logs" },
  "metrics-range-15m": {
    mx: "status-metrics-range-15m",
    section: "Status & Logs",
  },
  "metrics-range-1h": {
    mx: "status-metrics-range-1h",
    section: "Status & Logs",
  },
  "metrics-range-6h": {
    mx: "status-metrics-range-6h",
    section: "Status & Logs",
  },
  "metrics-range-24h": {
    mx: "status-metrics-range-24h",
    section: "Status & Logs",
  },
  "metrics-range-7d": {
    mx: "status-metrics-range-7d",
    section: "Status & Logs",
  },
  "metrics-zoom-in": {
    mx: "status-metrics-zoom-in",
    section: "Status & Logs",
  },
  "metrics-zoom-out": {
    mx: "status-metrics-zoom-out",
    section: "Status & Logs",
  },
  "open-log": { mx: "status-open-log", section: "Status & Logs" },
  "open-log-other-window": {
    mx: "status-open-log-other-window",
    section: "Status & Logs",
  },
  "toggle-follow": { mx: "log-toggle-follow", section: "Status & Logs" },
  "toggle-wrap": { mx: "log-toggle-wrap", section: "Status & Logs" },
  "cycle-source": { mx: "log-cycle-source", section: "Status & Logs" },
  "cycle-level": { mx: "log-cycle-level", section: "Status & Logs" },
  "load-earlier": { mx: "log-load-earlier", section: "Status & Logs" },
  "open-in-editor": { mx: "log-open-in-editor", section: "Status & Logs" },
  "copy-log-link": { mx: "copy-log-link", section: "Copy" },
  "copy-log-text": { mx: "copy-log-text", section: "Copy" },
  "toggle-line-selection": {
    mx: "log-toggle-line-selection",
    section: "Status & Logs",
  },
  "select-all-log-lines": {
    mx: "log-select-all-lines",
    section: "Status & Logs",
  },
  "restart-component": {
    mx: "status-restart-component",
    section: "Status & Logs",
  },
  "toggle-closed-runners": {
    mx: "status-toggle-closed-runners",
    section: "Status & Logs",
  },
  "ack-issues": { mx: "status-ack-issues", section: "Status & Logs" },
  "close-log": { mx: "status-close-log", section: "Status & Logs" },
  "open-status": {
    mx: "status-open-other-window",
    section: "Status & Logs",
  },
  "back-to-status": { mx: "status-open", section: "Pages" },
  "scroll-left": { mx: "nav-scroll-left", section: "Navigation" },
  "scroll-right": { mx: "nav-scroll-right", section: "Navigation" },
  "first-line": { mx: "nav-first-row", section: "Navigation" },
  "last-line": { mx: "nav-last-row", section: "Navigation" },

  // Clippy
  clippy: { mx: "clippy-toggle", section: "Clippy" },
  "clippy-close": { mx: "clippy-close", section: "Clippy" },
  "clippy-promote": { mx: "clippy-promote", section: "Clippy" },

  // MCP
  "manage-mcp": { mx: "mcp-agent", section: "MCP" },
  "manage-global-mcp": { mx: "mcp-global", section: "MCP" },

  // Multiple Cursors (authentic Emacs mc/* names)
  "mc/mark-next-lines": {
    mx: "mc/mark-next-lines",
    section: "Multiple Cursors",
  },
  "mc/mark-previous-lines": {
    mx: "mc/mark-previous-lines",
    section: "Multiple Cursors",
  },
  "mc/mark-next-like-this": {
    mx: "mc/mark-next-like-this",
    section: "Multiple Cursors",
  },
  "mc/mark-previous-like-this": {
    mx: "mc/mark-previous-like-this",
    section: "Multiple Cursors",
  },
  "mc/edit-lines": { mx: "mc/edit-lines", section: "Multiple Cursors" },
  "mc/cycle-forward": { mx: "mc/cycle-forward", section: "Multiple Cursors" },
  "mc/cycle-backward": { mx: "mc/cycle-backward", section: "Multiple Cursors" },

  // Text Editing (ama writing helpers + authentic Emacs names)
  newline: { mx: "edit-newline", section: "Text Editing" },
  edit: { mx: "edit-in-editor", section: "Text Editing" },
  "complete-word": { mx: "edit-complete-word", section: "Text Editing" },
  "complete-file": { mx: "edit-complete-file", section: "Text Editing" },
  "insert-date": { mx: "edit-insert-date", section: "Text Editing" },
  indent: { mx: "edit-indent", section: "Text Editing" },
  outdent: { mx: "edit-outdent", section: "Text Editing" },
  "join-line": { mx: "join-line", section: "Text Editing" },
  "join-next-line": { mx: "join-next-line", section: "Text Editing" },
  "join-lines-comma-separated": {
    mx: "join-lines-comma-separated",
    section: "Text Editing",
  },
  "join-lines-space-separated": {
    mx: "join-lines-space-separated",
    section: "Text Editing",
  },
  "recenter-top-bottom": { mx: "recenter-top-bottom", section: "Text Editing" },
  "toggle-truncate-lines": {
    mx: "toggle-truncate-lines",
    section: "Text Editing",
  },
  "beginning-of-line": { mx: "beginning-of-line", section: "Text Editing" },
  "end-of-line": { mx: "end-of-line", section: "Text Editing" },
  "next-line": { mx: "next-line", section: "Text Editing" },
  "previous-line": { mx: "previous-line", section: "Text Editing" },
  "forward-char": { mx: "forward-char", section: "Text Editing" },
  "backward-char": { mx: "backward-char", section: "Text Editing" },
  "forward-word": { mx: "forward-word", section: "Text Editing" },
  "backward-word": { mx: "backward-word", section: "Text Editing" },
  "forward-sentence": { mx: "forward-sentence", section: "Text Editing" },
  "backward-sentence": { mx: "backward-sentence", section: "Text Editing" },
  "forward-paragraph": { mx: "forward-paragraph", section: "Text Editing" },
  "backward-paragraph": { mx: "backward-paragraph", section: "Text Editing" },
  "beginning-of-buffer": { mx: "beginning-of-buffer", section: "Text Editing" },
  "end-of-buffer": { mx: "end-of-buffer", section: "Text Editing" },
  "goto-window-top-center-up": {
    mx: "goto-window-top-center-up",
    section: "Text Editing",
  },
  "goto-window-top-center-down": {
    mx: "goto-window-top-center-down",
    section: "Text Editing",
  },
  "open-line": { mx: "open-line", section: "Text Editing" },
  "open-space": { mx: "open-space", section: "Text Editing" },
  "delete-char": { mx: "delete-char", section: "Text Editing" },
  "transpose-chars": { mx: "transpose-chars", section: "Text Editing" },
  "transpose-words": { mx: "transpose-words", section: "Text Editing" },
  "kill-line": { mx: "kill-line", section: "Text Editing" },
  "kill-word": { mx: "kill-word", section: "Text Editing" },
  "backward-kill-word": { mx: "backward-kill-word", section: "Text Editing" },
  "delete-backward-line": {
    mx: "delete-backward-line",
    section: "Text Editing",
  },
  "duplicate-line": { mx: "duplicate-line", section: "Text Editing" },
  "move-text-up": { mx: "move-text-up", section: "Text Editing" },
  "move-text-down": { mx: "move-text-down", section: "Text Editing" },
  "kill-region": { mx: "kill-region", section: "Text Editing" },
  "kill-ring-save": { mx: "kill-ring-save", section: "Text Editing" },
  yank: { mx: "yank", section: "Text Editing" },
  "yank-pop": { mx: "yank-pop", section: "Text Editing" },
  "select-word": { mx: "select-word", section: "Text Editing" },
  "select-line": { mx: "select-line", section: "Text Editing" },
  "select-paragraph": { mx: "select-paragraph", section: "Text Editing" },
  "select-all": { mx: "select-all", section: "Text Editing" },
  "iy-go-to-char": { mx: "iy-go-to-char", section: "Text Editing" },
  "iy-go-up-to-char-backward": {
    mx: "iy-go-up-to-char-backward",
    section: "Text Editing",
  },
  "isearch-forward": { mx: "isearch-forward", section: "Text Editing" },
  "isearch-backward": { mx: "isearch-backward", section: "Text Editing" },
  "er/expand-region": { mx: "er/expand-region", section: "Text Editing" },
  "er/contract-region": { mx: "er/contract-region", section: "Text Editing" },
  "set-mark-command": { mx: "set-mark-command", section: "Text Editing" },
  "pop-to-mark-command": { mx: "pop-to-mark-command", section: "Text Editing" },
  "exchange-point-and-mark": {
    mx: "exchange-point-and-mark",
    section: "Text Editing",
  },
  "upcase-region": { mx: "upcase-region", section: "Text Editing" },
  "downcase-region": { mx: "downcase-region", section: "Text Editing" },
  undo: { mx: "undo", section: "Text Editing" },
};

/** Page-specific overrides where an internal name has a distinct scope or deduplicates with another command. */
const PAGE_OVERRIDES: Partial<
  Record<PageTableName, Record<string, CommandSpec>>
> = {
  conversation: {
    pins: { mx: "pin-list", section: "Pins" },
    "list-notes": { mx: "note-list", section: "Notes" },
  },
  log: {
    close: { mx: "branch-close", section: "Branching" },
  },
  routines: {
    quit: { mx: "routine-quit", section: "Routines" },
    // The page's c, one M-x entry with the frame's routine-start.
    "start-routine": { mx: "routine-start", section: "Routines" },
  },
  "routines-log": {
    quit: { mx: "routine-quit", section: "Routines" },
  },
  "routines-timeline": {
    quit: { mx: "routine-quit", section: "Routines" },
  },
  "routine-editor": {
    quit: { mx: "routine-quit", section: "Routines" },
  },
  notes: {
    // On /notes, a heading's commands are primary to the page, so drop the "note" scope tag.
    "toggle-task": { mx: "note-toggle-task", section: "Notes" },
    "toggle-note-done": { mx: "note-toggle-done", section: "Notes" },
    "note-labels": { mx: "note-edit-labels", section: "Notes" },
    "delete-note": { mx: "note-delete", section: "Notes" },
    "note-source": { mx: "note-goto-source", section: "Notes" },
    "copy-note-link": { mx: "note-copy-link", section: "Notes" },
    "move-note": { mx: "note-move", section: "Notes" },
    search: { mx: "note-search-tree", section: "Notes" },
    // The org keys work in the document too, so they drop the "editor" tag.
    ...Object.fromEntries(
      OUTLINE.map(({ name }) => {
        const { tag: _, ...spec } = BASE_SPECS[name] as CommandSpec;
        return [name, spec];
      }),
    ),
  },
};

const PAGE_TABLES: ReadonlyMap<Table, PageTableName> = new Map<
  Table,
  PageTableName
>([
  [OVERVIEW, "overview"],
  [CONVERSATION, "conversation"],
  [CLOSED, "closed"],
  [STATS, "stats"],
  [QUOTA, "quota"],
  [ROUTINES, "routines"],
  [ROUTINES_LOG, "routines-log"],
  [ROUTINES_TIMELINE, "routines-timeline"],
  [ROUTINE_EDITOR, "routine-editor"],
  [SEARCH, "search"],
  [NOTES, "notes"],
  [STATUS, "status"],
  [STATUS_LOG, "status-log"],
  [LOG, "log"],
  [WORKERS, "workers"],
]);

/** Identifies a known page table from keys.ts. */
export function pageTableName(table: Table): PageTableName | undefined {
  return PAGE_TABLES.get(table);
}

/** Looks up the canonical M-x command spec for an internal command name on `page`. */
export function commandSpec(
  name: string,
  page?: PageTableName,
): CommandSpec | undefined {
  return (page ? PAGE_OVERRIDES[page]?.[name] : undefined) ?? BASE_SPECS[name];
}

/** Slugifies a dynamic value (machine, workspace, etc.) for a kebab-case command suffix. */
export function commandSlug(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "item";
}

export interface MxItem<T> {
  label: string;
  doc?: string;
  keys?: string;
  section?: string;
  tag?: string;
  /** For a toggle: whether it is on, which the list shows as a check mark. */
  checked?: boolean | "excluded" | "partial";
  run: T;
}

const ARG_COMMAND_SET = new Set<string>(ARG_COMMANDS);

/**
 * Builds the sectioned M-x entry list for a page's bound table and its dynamic
 * entries. Known commands get their Emacs-style prefixed name, Marginalia
 * description, and domain section; duplicates that resolve to the same
 * canonical M-x command (such as all-pins and pins outside conversation) merge
 * into one entry with combined keys.
 */
export function buildMxEntries<T>(options: {
  table: Table;
  page?: PageTableName;
  contexts: readonly Context[];
  run: (name: string) => T;
  /** Whether a toggle command of the page is on, or undefined for a command that is no toggle. */
  checked?: (name: string) => boolean | undefined;
  extra?: readonly MxItem<T>[];
}): MxItem<T>[] {
  const { table, page, contexts, run, checked, extra = [] } = options;
  const activeSections = [
    ...table.filter((s) => contexts.includes(s.context)),
    ...table.filter((s) => !contexts.includes(s.context)),
  ];

  // Collect deduplicated entries by canonical M-x name, preserving first-seen order within each section.
  interface Collected {
    label: string;
    doc?: string;
    keys: string[];
    section?: string;
    tag?: string;
    checked?: boolean | "excluded" | "partial";
    run: T;
  }
  const byMx = new Map<string, Collected>();
  const collected: Collected[] = [];
  const seenInternal = new Set<string>();

  for (const { commands } of activeSections) {
    for (const { name, label, keys } of commands) {
      if (ARG_COMMAND_SET.has(name) || seenInternal.has(name)) continue;
      seenInternal.add(name);
      const spec = commandSpec(name, page);
      const mx = spec?.mx ?? name;
      const existing = byMx.get(mx);
      if (existing) {
        for (const key of keys) {
          if (!existing.keys.includes(key)) existing.keys.push(key);
        }
        continue;
      }
      const on = checked?.(name);
      const item: Collected = {
        label: spec ? spec.mx : label,
        ...(spec ? { doc: label, section: spec.section } : {}),
        ...(spec?.tag ? { tag: spec.tag } : {}),
        ...(on !== undefined && { checked: on }),
        keys: [...keys],
        run: run(name),
      };
      byMx.set(mx, item);
      collected.push(item);
    }
  }

  // Merge dynamic entries (start-meta, filters, settings, etc.).
  const extraItems: Collected[] = [];
  for (const entry of extra) {
    extraItems.push({
      label: entry.label,
      doc: entry.doc,
      keys: entry.keys ? [entry.keys] : [],
      section: entry.section,
      tag: entry.tag,
      checked: entry.checked,
      run: entry.run,
    });
  }

  const all = [...collected, ...extraItems];
  const hasSections = all.some((item) => item.section !== undefined);
  if (!hasSections) {
    return all.map((item) => ({
      label: item.label,
      ...(item.doc ? { doc: item.doc } : {}),
      ...(item.keys.length ? { keys: item.keys.join(", ") } : {}),
      ...(item.tag ? { tag: item.tag } : {}),
      ...(item.checked !== undefined && { checked: item.checked }),
      run: item.run,
    }));
  }

  // Determine section display order: focus-local section first, then page primary, then SECTION_ORDER.
  const order: CommandSection[] = [];
  const addSection = (section: CommandSection | undefined) => {
    if (section && !order.includes(section)) order.push(section);
  };
  addSection(focusSection(contexts));
  if (page) addSection(PAGE_PRIMARY[page]);
  for (const section of SECTION_ORDER) addSection(section);

  const buckets = new Map<string, Collected[]>();
  const unsectioned: Collected[] = [];
  for (const item of all) {
    if (!item.section) {
      unsectioned.push(item);
      continue;
    }
    let list = buckets.get(item.section);
    if (!list) {
      list = [];
      buckets.set(item.section, list);
    }
    list.push(item);
  }

  const orderedSections = [
    ...order.filter((s) => buckets.has(s)),
    ...[...buckets.keys()].filter((s) => !order.includes(s as CommandSection)),
  ];

  const out: MxItem<T>[] = [];
  for (const section of orderedSections) {
    for (const item of buckets.get(section) ?? []) {
      out.push({
        label: item.label,
        ...(item.doc ? { doc: item.doc } : {}),
        ...(item.keys.length ? { keys: item.keys.join(", ") } : {}),
        section,
        ...(item.tag ? { tag: item.tag } : {}),
        ...(item.checked !== undefined && { checked: item.checked }),
        run: item.run,
      });
    }
  }
  for (const item of unsectioned) {
    out.push({
      label: item.label,
      ...(item.doc ? { doc: item.doc } : {}),
      ...(item.keys.length ? { keys: item.keys.join(", ") } : {}),
      ...(item.tag ? { tag: item.tag } : {}),
      ...(item.checked !== undefined && { checked: item.checked }),
      run: item.run,
    });
  }
  return out;
}
