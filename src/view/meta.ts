// Agent and workspace metadata stored on the agent's machine: labels, AI
// summaries, workspace summary lines, manual statuses, silences, and pins.
// Pure data shapes, validators, and state transitions — no Bun, Node, or DOM
// APIs, so the runner, server, feed, and view all share it.

import {
  changePins,
  isPins,
  type Pin,
  type PinChange,
  pinBlockError,
} from "./pins.ts";
import {
  isTeamDigest,
  isTeamMilestone,
  type TeamDigest,
  type TeamMilestone,
} from "./team-digest.ts";
import { isTeamSettings, type TeamSettings } from "./team-settings.ts";
import { labelError } from "./view.ts";

export const SUMMARY_STATUSES = ["needs_you", "in_progress", "done"] as const;
export type ManualStatus = (typeof SUMMARY_STATUSES)[number];

export interface SummaryLink {
  label: string;
  url: string;
}

export interface AgentSummary {
  work: string;
  status: ManualStatus;
  next: string;
  questionBlock?: string;
  waitingOn?: CitedText;
  links: SummaryLink[];
  files?: string[];
  labels?: string[];
}

/** A finding or dependency with the time and address of its evidence. */
export interface CitedText {
  at: number;
  text: string;
  block: string;
}

export function isCitedText(value: unknown): value is CitedText {
  return (
    isRecord(value) &&
    isTime(value.at) &&
    typeof value.text === "string" &&
    value.text.trim().length > 0 &&
    pinBlockError(value.block) === null
  );
}

/** A headline groups evidence without changing the source text or its time. */
export interface Outcome {
  key: string;
  title: string;
}

export type ProgressEntry = (CitedText | TeamMilestone) & { outcome?: Outcome };

export function progressKey(item: ProgressEntry): string {
  return (
    item.outcome?.key ?? `${"worker" in item ? item.worker : ""}#${item.block}`
  );
}

/** Older conversations may never get another summary. Fold adjacent
 * near-duplicates in the view only, preserving the original evidence. */
export function progressGroups(items: ProgressEntry[]) {
  const groups = Map.groupBy(items, progressKey);
  let previous: ProgressEntry[] | undefined;
  let words = new Set<string>();
  for (const [key, entries] of groups) {
    const current = new Set(
      entries[0]?.text.toLowerCase().match(/[#\p{L}\d]{3,}/gu),
    );
    const common = words.intersection(current).size;
    if (
      previous &&
      common >= 5 &&
      common >= 0.8 * Math.max(words.size, current.size)
    ) {
      previous.push(...entries);
      groups.delete(key);
    } else {
      words = current;
      previous = entries;
    }
  }
  return groups;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isProgressEntry(value: unknown): value is ProgressEntry {
  return (
    isCitedText(value) &&
    (!("outcome" in value) ||
      (isRecord(value.outcome) &&
        nonempty(value.outcome.key) &&
        nonempty(value.outcome.title))) &&
    (!("worker" in value) ? !("related" in value) : isTeamMilestone(value))
  );
}

/** A stored agent summary, with what BRIEF.org's "Storage" asks to keep. */
export interface StoredSummary {
  summary: AgentSummary;
  milestone?: ProgressEntry;
  team?: TeamDigest[];
  teamTopics?: Record<string, string>;
  /** A second history entry in the same write. Only the newest entry is published. */
  teamMilestone?: TeamMilestone;
  /** Applies to history under the same lock as the new entries. Never sent in the feed. */
  outcomes?: { title: string; keys: string[] }[];
  /** When the summary ran, in ms since the epoch. */
  ranAt: number;
  /** The agent's last activity when the summary ran. */
  lastActivity: number | null;
  /**
   * The conversation that the summary was made from. A summary of another
   * conversation than the agent's counts as none. Summaries from before the
   * runners have none.
   */
  conversation?: string | null;
  stateChangeSeq: number;
  effort: string;
  runMs: number;
}

export interface StoredLine {
  line: string;
  ranAt: number;
  effort: string;
  runMs: number;
}

/**
 * Robert silenced the agent at `at`, when its status count was `stateChangeSeq`.
 */
export interface Silence {
  at: number;
  stateChangeSeq: number;
  /** Without this field, activity ends the silence. Otherwise only the deadline or a manual change does. */
  until?: number | "forever";
}

/**
 * Per-agent dashboard metadata stored in `agents/<id>/meta.json` on the
 * agent's machine. All fields are optional; an absent or empty file means no
 * metadata.
 */
export interface AgentMeta {
  team?: TeamSettings;
  /** Hand-set labels on this agent, sorted and deduplicated. */
  labels?: string[];
  /** AI labels Robert removed from this agent so later summaries skip them. */
  removedLabels?: string[];
  /** The latest AI summary of this agent. */
  summary?: StoredSummary;
  /** A status set by hand; cleared by the next summary. */
  manualStatus?: ManualStatus;
  /** The last silence, which may have expired. */
  silence?: Silence;
  /** Pinned blocks of this agent's conversation. */
  pins?: Pin[];
}

/** Per-workspace metadata stored in `workspaces/<id>.json`. */
export interface WorkspaceMeta {
  labels?: string[];
  line?: StoredLine;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A time in ms since the epoch: a whole number that a Date can hold. Others
 * break toISOString() or a cursor of the closed list.
 */
export function isTime(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    !Number.isNaN(new Date(value as number).getTime())
  );
}

export function isManualStatus(value: unknown): value is ManualStatus {
  return SUMMARY_STATUSES.includes(value as ManualStatus);
}

export function isSilence(value: unknown): value is Silence {
  const v = value as Silence | null;
  return (
    isRecord(v) &&
    isTime(v.at) &&
    Number.isInteger(v.stateChangeSeq) &&
    (v.until === undefined || v.until === "forever" || isTime(v.until))
  );
}

export function isLabels(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((l) => labelError(l) === null)
  );
}

export function isStoredSummary(value: unknown): value is StoredSummary {
  const v = value as StoredSummary | null;
  if (!isRecord(v) || !isRecord(v.summary)) return false;
  return (
    isTime(v.ranAt) &&
    (v.conversation == null || typeof v.conversation === "string") &&
    (v.milestone === undefined ||
      (!!v.conversation && isProgressEntry(v.milestone))) &&
    isTeamSettings({ topics: v.teamTopics }) &&
    (v.team === undefined ||
      (Array.isArray(v.team) && v.team.every(isTeamDigest))) &&
    (v.teamMilestone === undefined ||
      (!!v.conversation && isTeamMilestone(v.teamMilestone))) &&
    (v.outcomes === undefined ||
      (!!v.conversation &&
        Array.isArray(v.outcomes) &&
        v.outcomes.every(
          (o) =>
            isRecord(o) &&
            nonempty(o.title) &&
            Array.isArray(o.keys) &&
            o.keys.length > 0 &&
            o.keys.every(nonempty),
        ))) &&
    typeof v.summary.work === "string" &&
    typeof v.summary.next === "string" &&
    (v.summary.questionBlock === undefined ||
      pinBlockError(v.summary.questionBlock) === null) &&
    (v.summary.waitingOn === undefined ||
      (v.summary.status === "in_progress" &&
        isCitedText(v.summary.waitingOn))) &&
    SUMMARY_STATUSES.includes(v.summary.status) &&
    Array.isArray(v.summary.links) &&
    (v.summary.files === undefined || Array.isArray(v.summary.files)) &&
    (v.summary.labels === undefined ||
      (Array.isArray(v.summary.labels) &&
        v.summary.labels.every((l) => labelError(l) === null)))
  );
}

export function isStoredLine(value: unknown): value is StoredLine {
  const v = value as StoredLine | null;
  return isRecord(v) && isTime(v.ranAt) && typeof v.line === "string";
}

/** Normalizes a label list: deduplicated and sorted, or undefined when empty. */
function cleanLabels(
  labels: readonly string[] | undefined,
): string[] | undefined {
  if (!labels || labels.length === 0) return undefined;
  const clean = [...new Set(labels)].sort();
  return clean.length > 0 ? clean : undefined;
}

/**
 * Validates and normalizes a raw object into an `AgentMeta`, dropping any
 * malformed or empty fields so one bad field does not lose the rest.
 */
export function normalizeAgentMeta(value: unknown): AgentMeta {
  if (!isRecord(value)) return {};
  const out: AgentMeta = {};
  if (isTeamSettings(value.team)) out.team = value.team;
  if (isLabels(value.labels)) {
    const labels = cleanLabels(value.labels);
    if (labels) out.labels = labels;
  }
  if (isLabels(value.removedLabels)) {
    const removed = cleanLabels(value.removedLabels);
    if (removed) out.removedLabels = removed;
  }
  if (isStoredSummary(value.summary)) {
    out.summary = value.summary;
  }
  if (isManualStatus(value.manualStatus)) {
    out.manualStatus = value.manualStatus;
  }
  if (isSilence(value.silence)) {
    out.silence = value.silence;
  }
  if (isPins(value.pins)) {
    out.pins = value.pins;
  }
  return out;
}

export function isEmptyMeta(meta: AgentMeta): boolean {
  return (
    meta.team === undefined &&
    meta.labels === undefined &&
    meta.removedLabels === undefined &&
    meta.summary === undefined &&
    meta.manualStatus === undefined &&
    meta.silence === undefined &&
    meta.pins === undefined
  );
}

/**
 * Adds and removes manual labels on an agent's metadata, updating
 * `removedLabels` so removed AI labels stay suppressed until re-added.
 */
export function applyAgentLabels(
  meta: AgentMeta,
  add: readonly string[],
  remove: readonly string[],
): AgentMeta {
  const nextLabels = cleanLabels(
    [...(meta.labels ?? []), ...add].filter((l) => !remove.includes(l)),
  );
  const nextRemoved = cleanLabels(
    [...(meta.removedLabels ?? []), ...remove].filter((l) => !add.includes(l)),
  );
  const next: AgentMeta = { ...meta };
  if (nextLabels) next.labels = nextLabels;
  else delete next.labels;
  if (nextRemoved) next.removedLabels = nextRemoved;
  else delete next.removedLabels;
  return next;
}

/** Adds and removes labels on a workspace. */
export function applyWorkspaceLabels(
  labels: readonly string[] | undefined,
  add: readonly string[],
  remove: readonly string[],
): string[] | undefined {
  return cleanLabels(
    [...(labels ?? []), ...add].filter((l) => !remove.includes(l)),
  );
}

/** Applies a pin change (`pin`, `unpin`, `rename`) to an agent's metadata. */
export function applyAgentPins(meta: AgentMeta, change: PinChange): AgentMeta {
  const pins = changePins(meta.pins ?? [], change);
  const next: AgentMeta = { ...meta };
  if (pins.length > 0) next.pins = pins;
  else delete next.pins;
  return next;
}

/** Stores a new AI summary and clears any manual status (keeps silence). */
export function applyAgentSummary(
  meta: AgentMeta,
  summary: StoredSummary,
): AgentMeta {
  const next: AgentMeta = { ...meta, summary };
  delete next.manualStatus;
  return next;
}

/** Sets a manual status and clears any silence. */
export function applyManualStatus(
  meta: AgentMeta,
  status: ManualStatus,
): AgentMeta {
  const next: AgentMeta = { ...meta, manualStatus: status };
  delete next.silence;
  return next;
}

/** Sets a silence on an agent's metadata. */
export function applySilence(meta: AgentMeta, silence: Silence): AgentMeta {
  return { ...meta, silence };
}

/** Clears a silence from an agent's metadata. */
export function clearSilence(meta: AgentMeta): AgentMeta {
  if (!meta.silence) return meta;
  const next: AgentMeta = { ...meta };
  delete next.silence;
  return next;
}

/** Replaces `from` with `to` (or removes `from` when `to` is null) in a label list. */
export function renameLabelInList(
  labels: readonly string[],
  from: string,
  to: string | null,
): string[] {
  return [
    ...new Set(labels.flatMap((l) => (l !== from ? [l] : to ? [to] : []))),
  ].sort();
}

/**
 * Renames or removes `from` across an agent's manual labels, removed AI
 * labels, and stored summary's AI labels.
 *
 * `changed` is true when manual or summary AI labels held `from` (matching
 * Store.renameLabel's count). `updated` is true when any field changed
 * (including `removedLabels`).
 */
export function renameLabelInMeta(
  meta: AgentMeta,
  from: string,
  to: string | null,
): { meta: AgentMeta; changed: boolean; updated: boolean } {
  let changed = false;
  let updated = false;
  const next: AgentMeta = { ...meta };

  if (meta.labels?.includes(from)) {
    const swapped = cleanLabels(renameLabelInList(meta.labels, from, to));
    if (swapped) next.labels = swapped;
    else delete next.labels;
    changed = true;
    updated = true;
  }
  if (meta.removedLabels?.includes(from)) {
    const swapped = cleanLabels(
      renameLabelInList(meta.removedLabels, from, to),
    );
    if (swapped) next.removedLabels = swapped;
    else delete next.removedLabels;
    updated = true;
  }
  if (meta.summary?.summary.labels?.includes(from)) {
    const swapped = renameLabelInList(meta.summary.summary.labels, from, to);
    next.summary = {
      ...meta.summary,
      summary: { ...meta.summary.summary, labels: swapped },
    };
    changed = true;
    updated = true;
  }

  return { meta: updated ? next : meta, changed, updated };
}

/** Renames or removes `from` in a workspace's labels. */
export function renameLabelInWorkspace(
  labels: readonly string[] | undefined,
  from: string,
  to: string | null,
): { labels: string[] | undefined; changed: boolean } {
  if (!labels?.includes(from))
    return { labels: cleanLabels(labels), changed: false };
  return {
    labels: cleanLabels(renameLabelInList(labels, from, to)),
    changed: true,
  };
}

/**
 * Whether `summary` is already up to date for `(stateChangeSeq, conversation,
 * lastActivity)`. Used by the machine-side summary lease to skip duplicate
 * Codex runs across dashboards.
 */
export function isSummaryCurrent(
  summary: StoredSummary | undefined,
  stateChangeSeq: number,
  conversation: string | null,
  lastActivity: number | null,
): boolean {
  if (!summary) return false;
  if (
    summary.conversation !== undefined &&
    summary.conversation !== conversation
  ) {
    return false;
  }
  const newer =
    lastActivity !== null &&
    (summary.lastActivity === null || lastActivity > summary.lastActivity);
  return !newer && summary.stateChangeSeq === stateChangeSeq;
}
