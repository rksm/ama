// Pure helpers for /status and /status/log/... (STATUS.org).
// No DOM, frame.ts, or server imports so Bun unit tests can import directly.

import { errorMessage } from "../shared/errors.ts";
import type {
  HealthIssue,
  LogEntry,
  RunnerLogSource,
  ServerLogSource,
} from "../shared/status.ts";
import {
  type LogLinkSpec,
  logApiPath,
  logLink,
  logMarkdownLink,
  logTargetLabel,
} from "./agent-links.ts";
import { parseAnsi } from "./ansi.ts";

export const DEFAULT_LOG_LINES = 500;

export type LogLevelFilter = "all" | "warn" | "error";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// ---------------------------------------------------------------------------
// Log viewer URL, source, filter, and formatting helpers

/** Splits `/api/status/logs/...` from `logApiPath(spec)` into base path and params. */
function splitApiPath(spec: LogLinkSpec): {
  base: string;
  params: URLSearchParams;
} {
  const full = logApiPath(spec);
  const qIndex = full.indexOf("?");
  if (qIndex === -1) return { base: full, params: new URLSearchParams() };
  return {
    base: full.slice(0, qIndex),
    params: new URLSearchParams(full.slice(qIndex + 1)),
  };
}

/** Builds `GET /api/status/logs/<subpath>?source=...&lines=...&before=...`. */
export function buildLogChunkUrl(
  spec: LogLinkSpec,
  options?: { lines?: number; before?: string | null },
): string {
  const { base, params } = splitApiPath(spec);
  params.set("lines", String(options?.lines ?? DEFAULT_LOG_LINES));
  if (options?.before) params.set("before", options.before);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Builds `GET /api/status/logs/<subpath>/stream?source=...&after=...`. */
export function buildLogStreamUrl(
  spec: LogLinkSpec,
  after?: string | null,
): string {
  const { base, params } = splitApiPath(spec);
  if (after) params.set("after", after);
  const qs = params.toString();
  return qs ? `${base}/stream?${qs}` : `${base}/stream`;
}

/** Builds the POST request target and body for opening a log in `$EDITOR`. */
export function buildLogEditorRequest(spec: LogLinkSpec): {
  url: string;
  body: { source?: string };
} {
  const { base, params } = splitApiPath(spec);
  const source = params.get("source") ?? undefined;
  return {
    url: `${base}/editor`,
    body: source ? { source } : {},
  };
}

/** Returns `spec` with its source changed when the kind supports multiple sources. */
export function withLogSource(
  spec: LogLinkSpec,
  source: string | undefined,
): LogLinkSpec {
  if (
    spec.kind === "runner" &&
    (source === "runner" || source === "unit" || source === "merged")
  ) {
    return source === "runner"
      ? { kind: "runner", machine: spec.machine, id: spec.id }
      : { kind: "runner", machine: spec.machine, id: spec.id, source };
  }
  if (spec.kind === "server" && (source === "ring" || source === "journal")) {
    return { kind: "server", machine: spec.machine, source };
  }
  return spec;
}

/** Active source identifier for a runner or server log target, or null if single-source. */
export function activeLogSource(spec: LogLinkSpec): string | null {
  if (spec.kind === "runner") return spec.source ?? "runner";
  if (spec.kind === "server") return spec.source ?? "ring";
  return null;
}

/** Next source in cycle for runner/server targets, or null when single-source. */
export function nextLogSource(spec: LogLinkSpec): LogLinkSpec | null {
  if (spec.kind === "runner") {
    const order: RunnerLogSource[] = ["runner", "unit", "merged"];
    const idx = order.indexOf(spec.source ?? "runner");
    const next = order[(idx + 1) % order.length] ?? "runner";
    return withLogSource(spec, next);
  }
  if (spec.kind === "server") {
    const order: ServerLogSource[] = ["ring", "journal"];
    const idx = order.indexOf(spec.source ?? "ring");
    const next = order[(idx + 1) % order.length] ?? "ring";
    return withLogSource(spec, next);
  }
  return null;
}

/** Strips ANSI SGR and control sequences using ansi.ts. */
export function stripAnsi(text: string): string {
  return parseAnsi(text)
    .map((span) => span.text)
    .join("");
}

/** Formats an epoch millisecond timestamp in local time (`HH:MM:SS` or `MMM D HH:MM:SS`). */
export function formatLogTime(ts: number | null, now = Date.now()): string {
  if (ts === null || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const ref = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay =
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate();
  if (sameDay) return clock;
  return `${MONTHS[d.getMonth()] ?? ""} ${d.getDate()} ${clock}`;
}

/** Compiles the text/regex log filter. Invalid regexes return an error message. */
export function compileLogFilter(
  query: string,
  regex: boolean,
):
  | { ok: true; match: ((entry: LogEntry) => boolean) | null }
  | { ok: false; error: string } {
  const trimmed = query.trim();
  if (!trimmed) return { ok: true, match: null };
  if (regex) {
    try {
      const re = new RegExp(trimmed, "i");
      return {
        ok: true,
        match: (entry) =>
          re.test(stripAnsi(entry.text)) || re.test(entry.source),
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
  const needle = trimmed.toLowerCase();
  return {
    ok: true,
    match: (entry) =>
      stripAnsi(entry.text).toLowerCase().includes(needle) ||
      entry.source.toLowerCase().includes(needle),
  };
}

/** Whether `entry.level` passes `level`. */
export function matchesLogLevel(
  entryLevel: LogEntry["level"],
  filter: LogLevelFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "warn") return entryLevel === "warn" || entryLevel === "error";
  return entryLevel === "error";
}

/** Filters log entries by level and text/regex query. */
export function filterLogEntries(
  entries: readonly LogEntry[],
  options: { level: LogLevelFilter; query: string; regex: boolean },
): { entries: LogEntry[]; error: string | null } {
  const compiled = compileLogFilter(options.query, options.regex);
  if (!compiled.ok) {
    return {
      entries: entries.filter((e) => matchesLogLevel(e.level, options.level)),
      error: compiled.error,
    };
  }
  const match = compiled.match;
  return {
    entries: entries.filter(
      (e) => matchesLogLevel(e.level, options.level) && (!match || match(e)),
    ),
    error: null,
  };
}

/** Formats visible log entries as plain text for clipboard copy. */
export function formatEntriesForCopy(
  entries: readonly LogEntry[],
  now = Date.now(),
): string {
  return entries
    .map((entry) => {
      const time = formatLogTime(entry.ts, now);
      const text = stripAnsi(entry.text);
      return [time, entry.source ? `[${entry.source}]` : "", text]
        .filter(Boolean)
        .join(" ");
    })
    .join("\n");
}

/** Builds a Markdown `ama:log:...` link for `spec` and optional display `label`. */
export function markdownLinkForLog(spec: LogLinkSpec, label?: string): string {
  const base = label?.trim() || logTargetLabel(spec);
  if (label?.trim()) {
    if (
      spec.kind === "runner" &&
      spec.source === "unit" &&
      !base.includes("unit")
    )
      return logMarkdownLink(`${base} · unit journal`, spec);
    if (
      spec.kind === "runner" &&
      spec.source === "merged" &&
      !base.includes("merged")
    )
      return logMarkdownLink(`${base} · merged`, spec);
    if (
      spec.kind === "server" &&
      spec.source === "journal" &&
      !base.includes("OS service")
    )
      return logMarkdownLink(`${base} · OS service log`, spec);
  }
  return logMarkdownLink(base, spec);
}

/** Default auto-follow flag for a target when not explicitly specified. */
export function defaultFollowFor(
  spec: LogLinkSpec,
  running?: boolean,
): boolean {
  if (running !== undefined) return running;
  return spec.kind !== "live";
}

// ---------------------------------------------------------------------------
// /status page formatting and filtering helpers

/** Formats a byte count into a short human string (`142 MB`, `48.2 GB`, `—`). */
export function formatBytes(bytes: number | null | undefined): string {
  if (
    bytes === null ||
    bytes === undefined ||
    !Number.isFinite(bytes) ||
    bytes < 0
  )
    return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Formats CPU percentage (`1.4%`, `12%`, `—`). */
export function formatCpu(cpuPct: number | null | undefined): string {
  if (cpuPct === null || cpuPct === undefined || !Number.isFinite(cpuPct))
    return "—";
  return cpuPct >= 10 ? `${Math.round(cpuPct)}%` : `${cpuPct.toFixed(1)}%`;
}

/** Formats Unix 1/5/15m load averages. */
export function formatLoad(
  load: [number, number, number] | null | undefined,
): string {
  if (!load) return "—";
  return load.map((v) => v.toFixed(2)).join(" ");
}

/** Short 7-character git commit hash. */
export function shortCommit(commit: string | null | undefined): string {
  if (!commit) return "";
  return commit.slice(0, 7);
}

/** Case-insensitive word-match filter over component text fields. */
export function matchesComponentFilter(
  fields: readonly (string | null | undefined)[],
  query: string,
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Canonical row key for a log target (strips any `?source=` query). */
export function statusRowKey(spec: LogLinkSpec): string {
  if (spec.kind === "runner")
    return logLink({ kind: "runner", machine: spec.machine, id: spec.id });
  if (spec.kind === "server")
    return logLink({ kind: "server", machine: spec.machine });
  return logLink(spec);
}

/** Builds `GET /api/status/runners?...` URL for browsing all closed runners. */
export function buildClosedRunnersUrl(options: {
  machine: string;
  q: string;
  limit: number;
  offset: number;
}): string {
  const params = new URLSearchParams();
  if (options.machine !== "all") params.set("machine", options.machine);
  params.set("closed", "all");
  if (options.q.trim()) params.set("q", options.q.trim());
  params.set("limit", String(options.limit));
  params.set("offset", String(options.offset));
  return `/api/status/runners?${params.toString()}`;
}

/** Whether any issue in the list is transient (clearable via Ack). */
export function hasTransientIssues(issues: readonly HealthIssue[]): boolean {
  return issues.some((issue) => !issue.persistent);
}

/** Highest severity across a list of health issues. */
export function worstIssueSeverity(
  issues: readonly HealthIssue[],
): "error" | "warn" | null {
  if (!issues.length) return null;
  return issues.some((i) => i.severity === "error") ? "error" : "warn";
}
