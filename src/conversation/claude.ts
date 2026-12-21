// The entries of a Claude Code transcript line. See entries.ts for the model.
// The conversation lives in user and assistant lines, queued_command
// attachments, and local_command system lines. Other attachments, such as
// hook output and skill listings, are context. The other lines are
// bookkeeping: titles, modes, file history, API requests, hook summaries,
// turn times. A subagent's transcript, subagents/agent-<id>.jsonl next to the
// session's, holds the same lines, each marked isSidechain.

import { claudeLife } from "./cache.ts";
import { type Image, type Item, image } from "./entries.ts";
import { markerDivider } from "./marker.ts";

type Content = string | Block[];

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content?: Content;
      is_error?: boolean;
    }
  | {
      type: "image";
      source: { type: string; media_type: string; data: string };
    };

type Hunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Each starts with " ", "-", or "+". */
  lines: string[];
};

type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    ephemeral_5m_input_tokens?: number;
  } | null;
  output_tokens?: number;
};

// Every Claude model that Robert runs (Opus 5.5, Fable 5.1, Sonnet 5.5, and
// Haiku 5.5) has a context window of 1M tokens, and no line names it.
// lessismore: one window for all Claude models. Revisit when an agent runs a
// model with another window, such as Haiku 4.5 with 200k.
export const CONTEXT_WINDOW = 1_000_000;

type Line = {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isApiErrorMessage?: boolean;
  /** The reasoning effort of an assistant line's model call. */
  effort?: string;
  origin?: { kind?: string } | null;
  /** A system line's text. */
  content?: string;
  /** What a local command's output reports, such as a command that did not run. */
  commandOutcome?: { kind?: string };
  /** The command that a local command's output comes from, without its "/". */
  commandRun?: { command?: string; args?: string };
  message?: {
    /** The API's ID of the message, which every line of its blocks names. */
    id?: string;
    model?: string;
    stop_reason?: string | null;
    content?: Content;
    usage?: Usage;
  };
  /** An object, or a string for some errors, which has no patch either. */
  toolUseResult?: { structuredPatch?: Hunk[] } | null;
  attachment?: {
    type?: string;
    commandMode?: string;
    origin?: { kind?: string } | null;
    prompt?: Content;
  };
  /** An attachment's text as the agent got it, each in a system-reminder. */
  rendered?: { content: string }[];
};

/** The items of one parsed transcript line. */
export function claudeItems(line: unknown, _previous: unknown): Item[] {
  const e = line as Line;
  const time = e.timestamp ?? null;
  if (e.type === "assistant") return assistantItems(e, time);
  if (e.type === "user") {
    return userItems(e, time);
  }
  // Claude queues the prompts typed while the agent works, and the task
  // notifications that arrive meanwhile. It writes this line when it gives
  // one to the model with a tool result, within the turn ("absorbed_mid_turn"
  // in its queue-operation line). No user line repeats them. A prompt that
  // waits until the turn ends gets a user line instead, and starts a turn.
  if (e.type === "attachment" && e.attachment?.type === "queued_command") {
    const { prompt, commandMode, origin } = e.attachment;
    const { text, images } = textAndImages(prompt);
    if (commandMode === "prompt" && origin?.kind === "human") {
      return [
        {
          kind: "prompt",
          text: unwrapped(text.trim()),
          absorbed: true,
          images,
          time,
        },
      ];
    }
    return [context(text, time)];
  }
  if (e.type === "attachment") return attachmentItems(e, time);
  // A local command, such as /model, and its output. Claude Code 2.1.332
  // writes some commands as typed, such as one that it cannot run without
  // its terminal UI, and the output of such a command reports its outcome.
  // The output goes to the user, as in Claude Code's terminal: a mark named
  // by the command, its text the output. Run by the SDK, the output is
  // Markdown, such as /context's tables (2.1.337); run in a terminal, it has
  // colors instead.
  if (e.type === "system" && e.subtype === "local_command" && e.content) {
    const text = e.content.trim();
    if (text.startsWith("/")) {
      return [{ kind: "context", label: "command", text, time }];
    }
    const output = text.replace(/<\/?local-command-stdout>/g, "").trim();
    if (FAILED.includes(e.commandOutcome?.kind ?? "")) {
      return [{ kind: "divider", label: "Command failed", text: output, time }];
    }
    const run = e.commandRun;
    if (text.startsWith("<local-command-stdout>") && output && run?.command) {
      const label = `/${run.command} ${run.args ?? ""}`.trim();
      const markdown = output.includes("\x1b[") ? undefined : true;
      return [{ kind: "divider", label, text: output, time, markdown }];
    }
    return [context(text, time)];
  }
  // The isCompactSummary user line marks a compaction, so its system
  // compact_boundary line makes no item.
  return [];
}

/**
 * The outcomes of a local command that did not do what it was asked:
 * Claude Code cannot open its panel here, knows no such command, or ran it
 * and it failed. "restart_required" is no failure.
 */
const FAILED = ["unavailable_headless", "unknown", "failed"];

function assistantItems(e: Line, time: string | null): Item[] {
  const blocks = blocksOf(e.message?.content);
  // An API error is a <synthetic> line too.
  if (e.isApiErrorMessage) {
    const { text } = textAndImages(blocks);
    return [{ kind: "divider", label: "API error", text: text.trim(), time }];
  }
  // Claude writes "No response requested." as <synthetic> when Herdr
  // restores a session.
  if (e.message?.model === "<synthetic>") return [];
  // Claude writes each block of a message as a line of its own, and each
  // line carries the stop reason of the whole message. Text in a message that
  // goes on to call a tool is a progress note.
  const final = e.message?.stop_reason !== "tool_use";
  const id = e.message?.id;
  const items = blocks.flatMap((b): Item[] => {
    if (b.type === "text" && b.text.trim()) {
      return [
        { kind: "reply", text: b.text.trim(), final, time, ...(id && { id }) },
      ];
    }
    // Most thinking blocks hold only a signature.
    if (b.type === "thinking" && b.thinking.trim()) {
      return [{ kind: "thinking", text: b.thinking.trim(), time }];
    }
    if (b.type === "tool_use") return [callItem(b.id, b.name, b.input, time)];
    return [];
  });
  // The model read the input and wrote the output, and the next call reads
  // both.
  const u = e.message?.usage;
  const tokens =
    (u?.input_tokens ?? 0) +
    (u?.cache_creation_input_tokens ?? 0) +
    (u?.cache_read_input_tokens ?? 0) +
    (u?.output_tokens ?? 0);
  if (tokens > 0) {
    const life = claudeLife(u);
    items.push({
      kind: "usage",
      tokens,
      window: CONTEXT_WINDOW,
      model: null,
      spent: {
        ...(id && { id }),
        ...(e.message?.model && { model: e.message.model }),
        ...(e.effort && { effort: e.effort }),
        input: u?.input_tokens ?? 0,
        cacheRead: u?.cache_read_input_tokens ?? 0,
        cacheWrite: u?.cache_creation_input_tokens ?? 0,
        output: u?.output_tokens ?? 0,
        ...(life !== null && { life }),
      },
      time,
    });
  }
  return items;
}

// User lines that Claude Code writes itself: command output, reminders,
// interruptions, messages from other Claude sessions, and the summary after
// a compaction. A local command such as /copy or /model starts with
// <command-name> and never reaches the agent.
const INJECTED =
  /^(<(task-notification|local-command-[a-z]+|system-reminder|command-name)>|\[Request interrupted|This session is being continued|Another Claude session sent a message)/;

function userItems(e: Line, time: string | null): Item[] {
  const blocks = blocksOf(e.message?.content);
  const items: Item[] = [];
  const prompt = textAndImages(blocks);
  let text = prompt.text.trim();
  const images = prompt.images;
  // A shell command typed after "!" is a call of the tool "!". Claude Code
  // writes its output as the next line, whose parent is the command's line.
  // It records no exit code, and stderr often holds plain status text, so
  // the output never counts as failed.
  const command = text.match(/^<bash-input>(.*)<\/bash-input>$/s)?.[1];
  if (command !== undefined) {
    const input = command.trim();
    return [
      {
        kind: "call",
        id: e.uuid ?? "",
        tool: "!",
        title: input.split("\n")[0] ?? "",
        input,
        arguments: input,
        byUser: "seen",
        time,
      },
    ];
  }
  const output = text.match(
    /^<bash-stdout>(.*)<\/bash-stdout><bash-stderr>(.*)<\/bash-stderr>$/s,
  );
  if (output) {
    return [
      {
        kind: "result",
        id: e.parentUuid ?? "",
        output: [output[1], output[2]].filter((s) => s?.trim()).join("\n"),
        error: false,
        diff: null,
        images: [],
        time,
      },
    ];
  }
  // A fork's first prompt starts with the rules for forks, then its
  // directive. The same line holds the result of the parent's call that
  // started the fork, which is no part of the fork's work.
  const rules = text.match(/^<fork-boilerplate>.*?<\/fork-boilerplate>\s*/s);
  if (rules) {
    items.push(context(rules[0], time));
    text = text.slice(rules[0].length);
  } else {
    for (const b of blocks) {
      if (b.type !== "tool_result") continue;
      const result = textAndImages(b.content);
      items.push({
        kind: "result",
        id: b.tool_use_id,
        output: result.text,
        error: b.is_error === true,
        // Claude writes one tool result per line, so the line's patch is its.
        diff: unifiedDiff(e.toolUseResult?.structuredPatch),
        images: result.images,
        time,
      });
    }
  }
  if (!text && images.length === 0) return items;
  // The marker of a harness switch is an isMeta line (marker.ts). A merge's
  // markers come as plain user lines from a running Claude's input, and
  // their strict ID keeps a prompt out.
  const found = markerDivider(text, time);
  const marker =
    found?.kind === "divider" && (e.isMeta || found.merge || found.mergeEnd)
      ? found
      : null;
  if (e.isCompactSummary) {
    items.push({ kind: "divider", label: "Compacted", text, time });
  } else if (marker) {
    items.push(marker);
  } else if (text.startsWith("[Request interrupted")) {
    items.push({ kind: "divider", label: "Interrupted", text: "", time });
  } else if (
    // Newer versions mark who sent a prompt; older lines have no origin.
    e.isMeta ||
    (e.origin && e.origin.kind !== "human") ||
    INJECTED.test(text)
  ) {
    items.push(context(text, time));
  } else if (text.startsWith("<command-message>")) {
    // A skill command, shown as "/name args".
    const prompt = typedCommand(text);
    items.push({ kind: "prompt", text: prompt, absorbed: false, images, time });
  } else {
    const prompt = unwrapped(text);
    items.push({ kind: "prompt", text: prompt, absorbed: false, images, time });
  }
  // A runner's rewind names a prompt by its line (src/runner/claude.ts).
  const last = items.at(-1);
  if (last?.kind === "prompt" && e.uuid) last.id = e.uuid;
  return items;
}

/**
 * A prompt's own text. A teammate gets most prompts as one
 * <teammate-message>, and two in one prompt keep their tags, which name
 * each sender. Claude Code wraps each long or multi-line paste, such as
 * text that Herdr or the dashboard sends, in <pasted_content id="…"> with a
 * line break inside each end and a blank line on each side. A prompt with
 * images in its text holds several such pastes (see src/server/prompt.ts).
 * Without the wrappers, the pastes join the text around them as typed.
 */
function unwrapped(text: string): string {
  const teammate = text.match(
    /^<teammate-message [^>]*>(.*)<\/teammate-message>$/s,
  )?.[1];
  if (
    teammate !== undefined &&
    !/<\/?(teammate-message|pasted_content)[ >]/.test(teammate)
  ) {
    return teammate.trim();
  }
  return text
    .replace(
      /(?:\n\n)?<pasted_content id="([^"]*)">\n?(.*?)\n?<\/pasted_content id="\1">(?:\n\n)?/gs,
      "$2",
    )
    .trim();
}

// Attachments that are bookkeeping or nudges: the tool list, the token
// budget, facts that Claude keeps current, and reminders that repeat
// through a session. The auto mode note shows: it tells the agent how to
// choose its tools. Other types show, so that a
// new one shows up.
const HIDDEN_ATTACHMENTS = new Set([
  "deferred_tools_delta",
  "total_tokens_reminder",
  "date",
  "model",
  "environment",
  "silent_turn_reminder",
  "bash_output_audience_note",
  "task_reminder",
  "skill_mention",
]);

/**
 * An attachment as context, labeled by its type, such as "hook success" or
 * "skill listing". Its text is what Claude gave the agent. Claude gives none
 * for its own records, such as the allowed tools, or for a hook without
 * output.
 */
function attachmentItems(e: Line, time: string | null): Item[] {
  const type = e.attachment?.type ?? "";
  if (HIDDEN_ATTACHMENTS.has(type)) return [];
  const text = (e.rendered ?? [])
    // Without the wrapper, the page's preview shows the first line of text.
    .map((r) =>
      r.content.replace(/^<system-reminder>\n|\n<\/system-reminder>$/g, ""),
    )
    .join("\n\n")
    .trim();
  if (!text) return [];
  return [{ kind: "context", label: type.replaceAll("_", " "), text, time }];
}

/**
 * Injected text, labeled by its leading tag, such as "system-reminder". A
 * built-in command that Claude Code runs itself, such as /fork or /model,
 * is the command as typed, labeled "command" (see entries.ts).
 */
function context(text: string, time: string | null): Item {
  const trimmed = text.trim();
  if (trimmed.startsWith("<command-name>")) {
    return {
      kind: "context",
      label: "command",
      text: typedCommand(trimmed),
      time,
    };
  }
  const label = trimmed.match(/^<([a-z-]+)[\s>]/)?.[1] ?? "context";
  return { kind: "context", label, text: trimmed, time };
}

/** A command as typed, "/name args", from the tags Claude Code records it in. */
function typedCommand(text: string): string {
  const name = text.match(/<command-name>(.*?)<\/command-name>/s)?.[1];
  const args = text.match(/<command-args>(.*?)<\/command-args>/s)?.[1];
  return `${name ?? ""} ${args ?? ""}`.trim();
}

// The short title and the readable input of common tools, as the fields of
// their input that hold them. The title is the first field with text. Other
// tools get their first short string field as the title, and pretty JSON as
// the input. An edit's change shows as the diff of its result.
const TOOLS: Record<string, { title: string[]; input?: string }> = {
  Bash: { title: ["description", "command"], input: "command" },
  Read: { title: ["file_path"] },
  Edit: { title: ["file_path"], input: "file_path" },
  // A new file has no diff, so its content is the input.
  Write: { title: ["file_path"], input: "content" },
  NotebookEdit: { title: ["notebook_path"] },
  Glob: { title: ["pattern"] },
  Grep: { title: ["pattern"] },
  Agent: { title: ["description"] },
  Task: { title: ["description"] },
  WebFetch: { title: ["url"] },
  WebSearch: { title: ["query"] },
  Skill: { title: ["skill"] },
  ToolSearch: { title: ["query"] },
};

function callItem(
  id: string,
  tool: string,
  input: Record<string, unknown>,
  time: string | null,
): Item {
  const known = TOOLS[tool];
  const isText = (v: unknown): v is string =>
    typeof v === "string" && v.trim() !== "";
  const title = known
    ? known.title.map((k) => input[k]).find(isText)
    : Object.values(input)
        .filter(isText)
        .find((v) => v.length <= 100 && !v.includes("\n"));
  const readable = known?.input ? input[known.input] : undefined;
  return {
    kind: "call",
    id,
    tool,
    title: title?.trim().split("\n")[0] ?? "",
    input:
      typeof readable === "string" ? readable : JSON.stringify(input, null, 2),
    arguments: input,
    time,
  };
}

/** The hunks of an edit as a unified diff, or null without hunks. */
function unifiedDiff(hunks: Hunk[] | undefined): string | null {
  if (!hunks?.length) return null;
  return hunks
    .map((h) =>
      [
        `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
        ...h.lines,
      ].join("\n"),
    )
    .join("\n");
}

function blocksOf(content: Content | undefined): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

/** The text of the text blocks, untrimmed, and the images. */
function textAndImages(content: Content | undefined): {
  text: string;
  images: Image[];
} {
  const blocks = blocksOf(content);
  const text = blocks
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n");
  const images = blocks.flatMap((b) =>
    b.type === "image" && b.source.type === "base64"
      ? [image(b.source.media_type, b.source.data)]
      : [],
  );
  return { text, images };
}
