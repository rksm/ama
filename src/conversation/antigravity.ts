// The entries of an Antigravity transcript line. See entries.ts for the model.
//
// Antigravity CLI 1.5.16 writes transcript_full.jsonl in the conversation's
// brain folder: one line per step, each written once, and only appended to
// (BRIEF.org, "Antigravity's ACP mode"). A model step holds the reply, the thinking, and
// the tool calls, which name no ID. Each call's result is a step of its own,
// right after the model step and in the calls' order.

import { antigravityLife } from "./cache.ts";
import type { Item } from "./entries.ts";
import { markerDivider } from "./marker.ts";

/**
 * The efforts that end agy's model IDs, weakest first, as its --effort names
 * them: in transcripts, in `agy models`, and through a model gateway.
 */
export const LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** A model ID as its family and the effort that ends it, if one does. */
export function splitLevel(id: string): { base: string; level: string | null } {
  const level = LEVELS.find((l) => id.endsWith(`-${l}`)) ?? null;
  return { base: level ? id.slice(0, -level.length - 1) : id, level };
}

type ToolCall = { name?: string; args?: Record<string, unknown> };

type Media = {
  mime_type?: string;
  uri?: string;
};

type Step = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: ToolCall[];
  media?: Media[];
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  // RUN_COMMAND
  exit_code?: number | null;
  // ERROR_MESSAGE
  error?: string;
};

/**
 * An image file that an Antigravity step names on disk, relative to the
 * conversation's brain folder, with its MIME type.
 */
export type MediaRef = { mime: string; path: string };

/** Extensions of offloaded tool-result files that hold images. */
const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/**
 * Relative path of an Antigravity media file inside its session's brain
 * folder: `.user_uploaded/<file>`, `.system_generated/logs/media/<file>`,
 * or `.system_generated/steps/<N>/<file>`. Anything else is rejected so a
 * transcript line can never name a file outside the conversation's media.
 */
const BRAIN_MEDIA =
  /(?:^|\/)(\.user_uploaded|\.system_generated\/logs\/media|\.system_generated\/steps\/\d+)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

/** An offloaded resource line that agy writes in an MCP tool result's content. */
const OFFLOADED_RESOURCE = /^\[Resource offloaded to (file:\/\/[^\]]+)\]$/gm;

function brainMediaPath(uri: string): string | null {
  let path = uri;
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(path.slice("file://".length));
    } catch {
      return null;
    }
  }
  if (
    path.includes("..") ||
    path.includes("\0") ||
    path.includes("\n") ||
    path.includes("\r")
  ) {
    return null;
  }
  const match = BRAIN_MEDIA.exec(path);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * The image files that a parsed Antigravity step names on disk, in order,
 * relative to the conversation's brain folder. Prompt steps name uploaded
 * images in `media`; tool-result steps name images in `media` and, for
 * oversized MCP images that agy omits from `media`,
 * in `[Resource offloaded to file://...]` lines of `content`. Non-image media
 * such as PDFs are left out.
 */
export function antigravityMedia(line: unknown): MediaRef[] {
  if (!line || typeof line !== "object") return [];
  const step = line as Step;
  if (
    typeof step.step_index !== "number" ||
    step.source === "SYSTEM" ||
    step.type === "PLANNER_RESPONSE"
  ) {
    return [];
  }
  const refs: MediaRef[] = [];
  const seen = new Set<string>();
  const add = (mime: string, uri: string) => {
    const path = brainMediaPath(uri);
    if (!path || seen.has(path)) return;
    seen.add(path);
    refs.push({ mime, path });
  };
  if (Array.isArray(step.media)) {
    for (const item of step.media) {
      if (typeof item?.mime_type !== "string" || typeof item.uri !== "string") {
        continue;
      }
      const mime = item.mime_type.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mime.startsWith("image/")) add(mime, item.uri);
    }
  }
  if (step.type !== "USER_INPUT" && typeof step.content === "string") {
    for (const match of step.content.matchAll(OFFLOADED_RESOURCE)) {
      const uri = match[1];
      if (!uri) continue;
      const path = brainMediaPath(uri);
      if (!path?.startsWith(".system_generated/steps/")) continue;
      const dot = path.lastIndexOf(".");
      const mime =
        dot >= 0 ? IMAGE_EXTENSIONS[path.slice(dot).toLowerCase()] : undefined;
      if (mime) add(mime, uri);
    }
  }
  return refs;
}

/** The arguments that name what a call works on, for its one-line title. */
const TITLE_ARGS = [
  "CommandLine",
  "AbsolutePath",
  "Path",
  "TargetFile",
  "DirectoryPath",
  "Query",
  "query",
  "Pattern",
  "toolSummary",
];

/**
 * A subagent's opening prompt arrives as step 0, a SYSTEM_MESSAGE whose
 * sender is the parent's conversation ID (BRIEF.org, "Antigravity's ACP mode").
 */
const SUBAGENT_PROMPT =
  /^[\s\S]*?<SYSTEM_MESSAGE>\n\[Message\] [^\n]*sender=(?!system )[^\s/]+ priority=\S+ content=([\s\S]*)\n<\/SYSTEM_MESSAGE>$/;

/**
 * Reads `step_index` from the start of an Antigravity JSONL line when full
 * JSON parsing failed (a line cut at LINE_BYTES or torn mid-write). Shared by
 * `branchReader` and `writeAntigravityEditedCopy` so branch starts match.
 */
export function antigravityStepIndexFromPrefix(
  line: string,
): number | undefined {
  const m = /^\{"step_index"\s*:\s*(\d+)[,}]/.exec(line.slice(0, 64));
  return m ? Number(m[1]) : undefined;
}

/**
 * Walks Antigravity transcript lines in order and keeps only the active branch:
 * when a line's `step_index` is not above the previous line's, it starts a new
 * branch and drops back to the latest earlier line with at least that index
 * (docs/antigravity/SHORTCOMINGS.org). `rewound` holds the active lines that started a
 * new branch (those that `branchReader` prefixes with a `rewind` item at n=0).
 */
export function antigravityActiveWalk<T extends { step_index?: unknown }>(
  lines: readonly T[],
): { active: T[]; rewound: Set<T> } {
  const active: { step: number; line: T }[] = [];
  const rewound = new Set<T>();
  for (const line of lines) {
    const step = line?.step_index;
    if (typeof step !== "number") continue;
    const prev = active.at(-1)?.step;
    if (prev !== undefined && step <= prev) {
      let cut = active.length;
      while (cut > 0 && (active[cut - 1]?.step ?? -1) >= step) cut--;
      active.length = cut;
      rewound.add(line);
    }
    active.push({ step, line });
  }
  return { active: active.map((x) => x.line), rewound };
}

/** The items of one parsed transcript line. `previous` may be the step's PLANNER_RESPONSE. */
export function antigravityItems(
  line: unknown,
  previous: unknown,
  at?: number,
): Item[] {
  const step = line as Step;
  const time = step.created_at ?? null;
  const index = step.step_index;
  if (typeof index !== "number") return [];
  if (step.type === "USER_INPUT") {
    // A prompt may quote the tags, so it ends at the last closing one.
    const text = step.content ?? "";
    const open = text.indexOf("<USER_REQUEST>");
    const close = text.lastIndexOf("</USER_REQUEST>");
    const request =
      open < 0 || close < open
        ? text
        : text
            .slice(open + "<USER_REQUEST>".length, close)
            .replace(/^\n/, "")
            .replace(/\n$/, "");
    return [
      {
        kind: "prompt",
        text: request,
        absorbed: false,
        images: [],
        id: String(index),
        time,
      },
    ];
  }
  if (step.source === "SYSTEM") {
    switch (step.type) {
      case "CHECKPOINT":
        return [
          {
            kind: "divider",
            label: "Compacted",
            text: step.content ?? "",
            time,
          },
        ];
      case "ERROR_MESSAGE":
        return [
          { kind: "divider", label: "Error", text: step.error ?? "", time },
        ];
      default: {
        if (!step.content) return [];
        const marker = markerDivider(step.content, time);
        if (marker) return [marker];
        const prompt =
          index === 0 && step.type === "SYSTEM_MESSAGE"
            ? step.content.match(SUBAGENT_PROMPT)?.[1]
            : undefined;
        if (prompt !== undefined) {
          return [
            {
              kind: "prompt",
              text: prompt,
              absorbed: false,
              images: [],
              id: String(index),
              time,
            },
          ];
        }
        return [{ kind: "context", label: "system", text: step.content, time }];
      }
    }
  }
  if (step.type === "PLANNER_RESPONSE") {
    return modelItems(step, index, time, at);
  }
  // Any other model step is the result of a call, whose ID is its index.
  const output = resultText(step.content ?? "");
  const error = step.status === "ERROR" || (step.exit_code ?? 0) !== 0;
  return [
    {
      kind: "result",
      id: String(index),
      output,
      error,
      diff: error ? null : resultDiff(step, index, output, previous),
      images: [],
      time,
    },
  ];
}

/** Whether `line` is a PLANNER_RESPONSE step that holds tool calls for later results. */
export function isAntigravityPlanner(line: unknown): boolean {
  const step = line as Step | undefined;
  return (
    step?.type === "PLANNER_RESPONSE" &&
    typeof step.step_index === "number" &&
    Array.isArray(step.tool_calls) &&
    step.tool_calls.length > 0
  );
}

/** Whether `planner` is the PLANNER_RESPONSE whose tool_calls include `stepIndex`. */
export function coversAntigravityStep(
  planner: unknown,
  stepIndex: number,
): boolean {
  const step = planner as Step | undefined;
  if (
    step?.type !== "PLANNER_RESPONSE" ||
    typeof step.step_index !== "number" ||
    !Array.isArray(step.tool_calls)
  ) {
    return false;
  }
  const k = stepIndex - step.step_index - 1;
  return k >= 0 && k < step.tool_calls.length;
}

/**
 * The step index of a succeeded result step that needs its PLANNER_RESPONSE
 * call arguments to build a diff (edit_file, write_file, or a replace_file_content
 * without an inline diff block), or null for any other line.
 */
export function antigravityNeedsCall(line: unknown): number | null {
  const step = line as Step | undefined;
  if (
    typeof step?.step_index !== "number" ||
    step.type === "PLANNER_RESPONSE" ||
    step.type === "USER_INPUT" ||
    step.source === "SYSTEM" ||
    step.status === "ERROR" ||
    (step.exit_code ?? 0) !== 0
  ) {
    return null;
  }
  const output = resultText(step.content ?? "");
  if (step.type === "CODE_ACTION") {
    return output.includes("[diff_block_start]") ? null : step.step_index;
  }
  if (
    step.type === "GENERIC" &&
    (output === "Created file." ||
      EDIT_RESULT.test(output) ||
      output.startsWith("The following changes were made by the "))
  ) {
    return step.step_index;
  }
  return null;
}

/**
 * The thinking, the reply, the calls, and the context of a model step. Call
 * k gets the index of the step that will hold its result.
 */
function modelItems(
  step: Step,
  index: number,
  time: string | null,
  at?: number,
): Item[] {
  const items: Item[] = [];
  const calls = step.tool_calls ?? [];
  if (step.thinking)
    items.push({ kind: "thinking", text: step.thinking, time });
  if (step.content) {
    items.push({
      kind: "reply",
      text: step.content,
      final: calls.length === 0,
      ...(at !== undefined && { id: String(at) }),
      time,
    });
  }
  for (const [k, call] of calls.entries()) {
    const tool = call.name ?? "tool";
    const args = call.args ?? {};
    const command = args.CommandLine;
    const named =
      TITLE_ARGS.map((key) => args[key]).find(
        (value) => typeof value === "string" && value,
      ) ??
      (tool === "ask_question" ? questionTitle(args.questions) : undefined);
    items.push({
      kind: "call",
      id: String(index + 1 + k),
      tool,
      title: String(named ?? tool).slice(0, 200),
      input:
        typeof command === "string" ? command : JSON.stringify(args, null, 2),
      arguments: args,
      time,
    });
  }
  if (typeof step.input_tokens === "number") {
    const life = antigravityLife(step.model);
    items.push({
      kind: "usage",
      model: step.model ?? null,
      tokens:
        step.input_tokens +
        (step.cache_read_tokens ?? 0) +
        (step.output_tokens ?? 0),
      window: null,
      spent: {
        ...(step.model && { model: step.model }),
        input: step.input_tokens,
        cacheRead: step.cache_read_tokens ?? 0,
        cacheWrite: 0,
        output: step.output_tokens ?? 0,
        ...(life !== null && { life }),
      },
      time,
    });
  }
  return items;
}

function questionTitle(questions: unknown): string | undefined {
  if (!Array.isArray(questions)) return undefined;
  const titles = questions
    .map((q) =>
      q &&
      typeof q === "object" &&
      typeof (q as { question?: unknown }).question === "string"
        ? (q as { question: string }).question.trim()
        : "",
    )
    .filter(Boolean);
  return titles.length > 0 ? titles.join(" · ") : undefined;
}

/**
 * A result's text without what Antigravity wraps it in: the times before
 * it, and a command's indented exit line, which also indents the first
 * line of the output. A terminal's output ends its lines with CR LF.
 */
function resultText(text: string): string {
  return text
    .replace(/^((Created|Completed) At: .*\n)+/, "")
    .replace(/^\t{4}(The command .*)\n\t{4}Output:\n\t{4}/m, "$1\nOutput:\n")
    .replace(/\r$/gm, "")
    .trim();
}

// edit_file reports "Made N replacement(s) in <Path> starting at line <L> (+A/-D lines)."
// where <L> is the 1-based line where Target begins.
const EDIT_RESULT = /^Made (\d+) replacements? in .+? starting at line (\d+)\b/;
const CODE_ACTION_PATH =
  /^The following changes were made by the \S+ tool to: (.+?)\.(?:\s|$)/;
const DIFF_BLOCK = /\[diff_block_start\]\n([\s\S]*?)\n\[diff_block_end\]/;

/**
 * The unified diff for a succeeded file-edit result step, or null when the
 * call is not a file edit or its old text is not in the transcript (such as
 * write_file with Overwrite: true).
 */
function resultDiff(
  step: Step,
  index: number,
  output: string,
  previous: unknown,
): string | null {
  const call = callFor(index, previous);
  const args = call?.args ?? {};
  // Older agy's replace_file_content writes a CODE_ACTION step that already
  // holds a real unified diff with context and line numbers.
  if (step.type === "CODE_ACTION") {
    const block = output.match(DIFF_BLOCK)?.[1];
    if (block) {
      const path =
        output.match(CODE_ACTION_PATH)?.[1] ??
        (typeof args.TargetFile === "string" ? args.TargetFile : null);
      return path ? `--- ${path}\n+++ ${path}\n${block}` : block;
    }
  }
  if (!call) return null;
  switch (call.name) {
    case "edit_file": {
      if (
        typeof args.Path !== "string" ||
        typeof args.Target !== "string" ||
        typeof args.Replacement !== "string"
      ) {
        return null;
      }
      // Only a single replacement has one known line number; multiple
      // replacements report only the first occurrence's line.
      const match = output.match(EDIT_RESULT);
      const count = match ? Number(match[1]) : 0;
      const line = match ? Number(match[2]) : 0;
      const startLine = count === 1 && line >= 1 ? line : null;
      return unifiedEditDiff(
        args.Path,
        args.Target,
        args.Replacement,
        startLine,
      );
    }
    case "write_file": {
      if (typeof args.Path !== "string" || typeof args.Content !== "string") {
        return null;
      }
      // Overwrite may replace an existing file whose old text is not in the
      // transcript, and agy prints "Created file." either way.
      if (args.Overwrite === true) return null;
      if (args.Append === true) return appendFileDiff(args.Path, args.Content);
      return newFileDiff(args.Path, args.Content);
    }
    case "replace_file_content": {
      if (
        typeof args.TargetFile !== "string" ||
        typeof args.TargetContent !== "string" ||
        typeof args.ReplacementContent !== "string"
      ) {
        return null;
      }
      // StartLine is only a search-range bound, not guaranteed to be the exact
      // first line of TargetContent, so omit hunk line numbers in the fallback.
      return unifiedEditDiff(
        args.TargetFile,
        args.TargetContent,
        args.ReplacementContent,
        null,
      );
    }
    default:
      return null;
  }
}

/** The tool call in `previous` whose result lives at `index`, or null. */
function callFor(index: number, previous: unknown): ToolCall | null {
  if (!coversAntigravityStep(previous, index)) return null;
  const prev = previous as Step;
  return prev.tool_calls?.[index - (prev.step_index as number) - 1] ?? null;
}

function fileLines(text: string): string[] {
  if (text === "") return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

function newFileDiff(path: string, content: string): string {
  const lines = fileLines(content);
  if (lines.length === 0) return `--- /dev/null\n+++ ${path}`;
  return [
    "--- /dev/null",
    `+++ ${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

function appendFileDiff(path: string, content: string): string | null {
  const lines = fileLines(content);
  if (lines.length === 0) return null;
  return [`--- ${path}`, `+++ ${path}`, ...lines.map((l) => `+${l}`)].join(
    "\n",
  );
}

type DiffOp = { kind: " " | "-" | "+"; text: string };

/** Split old and new text into lines, dropping a trailing newline only when symmetric or against empty. */
function splitPair(oldText: string, newText: string): [string[], string[]] {
  if (oldText === "" && newText === "") return [[], []];
  const trim =
    oldText === "" ||
    newText === "" ||
    (oldText.endsWith("\n") && newText.endsWith("\n"));
  const split = (text: string) =>
    text === ""
      ? []
      : (trim && text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  return [split(oldText), split(newText)];
}

/** Cap on LCS table cells so huge edits fall back cleanly without stalling. */
const MAX_LCS_CELLS = 250_000;
const CONTEXT_LINES = 3;

function lineOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  const ops: DiffOp[] = oldLines
    .slice(0, prefix)
    .map((text) => ({ kind: " ", text }));

  if (a.length === 0 || b.length === 0 || a.length * b.length > MAX_LCS_CELLS) {
    for (const text of a) ops.push({ kind: "-", text });
    for (const text of b) ops.push({ kind: "+", text });
  } else {
    const m = a.length;
    const n = b.length;
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * stride + j] =
          a[i] === b[j]
            ? (dp[(i + 1) * stride + j + 1] ?? 0) + 1
            : Math.max(
                dp[(i + 1) * stride + j] ?? 0,
                dp[i * stride + j + 1] ?? 0,
              );
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ kind: " ", text: a[i] as string });
        i++;
        j++;
      } else if (
        (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
      ) {
        ops.push({ kind: "-", text: a[i] as string });
        i++;
      } else {
        ops.push({ kind: "+", text: b[j] as string });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "-", text: a[i++] as string });
    while (j < n) ops.push({ kind: "+", text: b[j++] as string });
  }

  for (const text of oldLines.slice(oldLines.length - suffix)) {
    ops.push({ kind: " ", text });
  }
  return ops;
}

/**
 * Line-level unified diff of `oldText` -> `newText` with up to 3 context lines
 * per hunk. Includes `@@ -old,n +new,m @@` line numbers only when `startLine`
 * is known (a single replacement with a reported start line).
 */
function unifiedEditDiff(
  path: string,
  oldText: string,
  newText: string,
  startLine: number | null,
): string | null {
  const [oldLines, newLines] = splitPair(oldText, newText);
  const ops = lineOps(oldLines, newLines);
  const ranges: { start: number; end: number }[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]?.kind === " ") continue;
    const start = Math.max(0, i - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, i + CONTEXT_LINES);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end + 1) prev.end = end;
    else ranges.push({ start, end });
  }
  if (ranges.length === 0) return null;

  // Track old/new offsets at each op index so hunk headers get exact line numbers.
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 0;
  let n = 0;
  for (const op of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (op.kind !== "+") o++;
    if (op.kind !== "-") n++;
  }

  const out = [`--- ${path}`, `+++ ${path}`];
  for (const [r, range] of ranges.entries()) {
    const slice = ops.slice(range.start, range.end + 1);
    if (startLine !== null) {
      const oldCount = slice.filter((op) => op.kind !== "+").length;
      const newCount = slice.filter((op) => op.kind !== "-").length;
      const oldBase = startLine + (oldAt[range.start] ?? 0);
      const newBase = startLine + (newAt[range.start] ?? 0);
      const oldStart = oldCount === 0 ? oldBase - 1 : oldBase;
      const newStart = newCount === 0 ? newBase - 1 : newBase;
      out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    } else if (r > 0) {
      out.push("@@");
    }
    for (const op of slice) out.push(`${op.kind}${op.text}`);
  }
  return out.join("\n");
}
