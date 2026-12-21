// The entries of a Grok transcript line. See entries.ts for the model.
//
// Grok 1.0 writes updates.jsonl in the session folder: one session update per
// line. A message chunk holds a whole message, not a part of one. A tool call
// gets several updates; only the last one, with the final status, holds the
// result.

import type { Item } from "./entries.ts";

/**
 * Text in every line that can make a prompt or a reply. Tool calls and
 * their output fill most of a long updates.jsonl, so a read that needs only
 * the messages keeps the lines that hold one of these.
 */
export const MESSAGE_LINES = [
  '"sessionUpdate":"user_message_chunk"',
  '"sessionUpdate":"agent_message_chunk"',
];

type GrokLine = {
  /** Unix seconds. */
  timestamp?: number;
  params?: { update?: Update; _meta?: { agentTimestampMs?: number } };
};

type Update = {
  sessionUpdate?: string;
  /** A message chunk's `{ type, text }`, or a tool update's ToolContent[]. */
  content?: unknown;
  // tool_call, tool_call_update
  toolCallId?: string;
  title?: string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  status?: string;
  _meta?: {
    "x.ai/tool"?: { name?: string };
    backend?: boolean;
    hideFromScrollback?: boolean;
  };
  // turn_completed
  stop_reason?: string;
  agent_result?: string;
  // plan
  entries?: { content?: string; status?: string }[];
  // subagent_spawned, subagent_finished
  subagent_type?: string;
  description?: string;
  output?: string;
  // image_dropped
  notes?: string[];
};

type ToolContent = {
  type?: string;
  content?: { type?: string; text?: string };
  path?: string;
  oldText?: string;
  newText?: string;
};

// The rawInput fields that name what a call works on, the most telling first.
const TITLE_FIELDS = [
  "command",
  "file_path",
  "target_file",
  "target_directory",
  "pattern",
  "query",
];

/** The items of one parsed transcript line. `previous` is the line before it in the file, or undefined. */
export function grokItems(line: unknown, _previous: unknown): Item[] {
  const l = line as GrokLine;
  const u = l.params?.update;
  if (!u) return [];
  const ms =
    l.params?._meta?.agentTimestampMs ??
    (typeof l.timestamp === "number" ? l.timestamp * 1000 : undefined);
  const time = typeof ms === "number" ? new Date(ms).toISOString() : null;
  const text = (u.content as { text?: string } | undefined)?.text ?? "";

  switch (u.sessionUpdate) {
    case "user_message_chunk":
      if (!text) return [];
      // Grok hides the messages it writes itself, such as a reminder that a
      // background task finished.
      if (u._meta?.hideFromScrollback) {
        const label = text.match(/^<([a-z-]+)[\s>]/)?.[1] ?? "context";
        return [{ kind: "context", label, text, time }];
      }
      return [{ kind: "prompt", text, absorbed: false, images: [], time }];
    case "agent_message_chunk":
      return text ? [{ kind: "reply", text, final: true, time }] : [];
    case "agent_thought_chunk":
      return text ? [{ kind: "thinking", text, time }] : [];
    case "tool_call": {
      // A web search that Grok's model runs on the server arrives as a call
      // marked `backend`, without a query, and never gets a result.
      if (u._meta?.backend) return [];
      const input = u.rawInput ?? {};
      const title = TITLE_FIELDS.map((f) => input[f]).find(
        (v) => typeof v === "string",
      );
      return [
        {
          kind: "call",
          id: u.toolCallId ?? "",
          tool: u._meta?.["x.ai/tool"]?.name ?? u.title ?? "",
          title: (title ?? "").split("\n")[0] ?? "",
          input:
            typeof input.command === "string"
              ? input.command
              : JSON.stringify(input, null, 2),
          arguments: u.rawInput,
          time,
        },
      ];
    }
    case "tool_call_update": {
      // The updates before the final status only describe the running call.
      if (u.status !== "completed" && u.status !== "failed") return [];
      const blocks = Array.isArray(u.content)
        ? (u.content as ToolContent[])
        : [];
      const output = blocks
        .flatMap((b) =>
          b.type === "content" && typeof b.content?.text === "string"
            ? [b.content.text]
            : [],
        )
        .join("\n");
      const diffs = blocks.flatMap((b) =>
        b.type === "diff"
          ? [diff(b.path ?? "", b.oldText ?? "", b.newText ?? "")]
          : [],
      );
      return [
        {
          kind: "result",
          id: u.toolCallId ?? "",
          // Some tools, such as MCP tools, web search, and list_dir, report
          // their result only in rawOutput.
          output:
            blocks.length === 0 && u.rawOutput !== undefined
              ? JSON.stringify(u.rawOutput, null, 2)
              : output,
          error: u.status === "failed",
          diff: diffs.length > 0 ? diffs.join("\n") : null,
          images: [],
          time,
        },
      ];
    }
    case "turn_completed":
      if (u.stop_reason === "cancelled") {
        return [{ kind: "divider", label: "Interrupted", text: "", time }];
      }
      if (u.stop_reason === "error") {
        return [
          { kind: "divider", label: "Error", text: u.agent_result ?? "", time },
        ];
      }
      return [];
    case "plan": {
      const entries = Array.isArray(u.entries) ? u.entries : [];
      const text = entries
        .map((e) => `- ${e.content ?? ""} (${e.status ?? ""})`)
        .join("\n");
      return [{ kind: "context", label: "Plan", text, time }];
    }
    case "subagent_spawned":
      return [
        {
          kind: "context",
          label: "Subagent started",
          text: `${u.subagent_type ?? "subagent"}: ${u.description ?? ""}`,
          time,
        },
      ];
    case "subagent_finished":
      return [
        {
          kind: "context",
          label: `Subagent ${u.status ?? "finished"}`,
          text: u.output ?? "",
          time,
        },
      ];
    case "image_dropped":
      return [
        {
          kind: "context",
          label: "Image dropped",
          text: Array.isArray(u.notes) ? u.notes.join("\n") : "",
          time,
        },
      ];
    // The rest make no entries: hook runs, retries, background tasks, mode
    // changes, and recaps.
    default:
      return [];
  }
}

/**
 * Grok gives a file edit as the old and the new text, and a new file as the
 * new text only. The diff shows them as removed and added lines.
 */
// lessismore: no hunk header, so the page cannot show line numbers. Revisit
// when it should; the diff block's _meta.details holds old_line and new_line.
function diff(path: string, oldText: string, newText: string): string {
  const lines = (text: string, mark: string) =>
    text === ""
      ? []
      : text
          .replace(/\n$/, "")
          .split("\n")
          .map((l) => mark + l);
  return [
    `--- ${path}`,
    `+++ ${path}`,
    ...lines(oldText, "-"),
    ...lines(newText, "+"),
  ].join("\n");
}
