// The entries of a Pi transcript line. See entries.ts for the model.
//
// Pi 1.4 writes version 3 session files: a header line, then lines that form
// a tree through `id` and `parentId`. The page shows the lines in file order,
// so an abandoned branch stays where Pi wrote it, inside a rewind fold.

import { type Image, type Item, image, type Spent } from "./entries.ts";
import { markerDivider, PI_MARKER_TYPE, PI_MERGE_TYPE } from "./marker.ts";

type Block = {
  type?: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
};
type Content = string | Block[] | undefined;

type Message = {
  role?: string;
  content?: Content;
  /**
   * When Pi made the message, in ms. An assistant message has it from its
   * start, so the RPC events of a running reply name it too.
   */
  timestamp?: number;
  // assistant
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: {
    totalTokens?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
  };
  // toolResult
  toolCallId?: string;
  isError?: boolean;
  details?: { patch?: unknown } | null;
  // bashExecution
  command?: string;
  output?: string;
  exitCode?: number;
  /** A command run with `!!`, which Pi keeps from the model. */
  excludeFromContext?: boolean;
  // custom
  customType?: string;
};

type PiLine = {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: Message;
  // compaction, branch_summary
  summary?: string;
  // usage entry, compaction, branch_summary
  usage?: Message["usage"];
  // custom_message
  customType?: string;
  content?: Content;
};

/** The items of one parsed transcript line. */
export function piItems(line: unknown, _previous: unknown): Item[] {
  const l = line as PiLine;
  const time = l.timestamp ?? null;
  const items: Item[] = [];
  switch (l.type) {
    case "branch_summary": {
      items.push({
        kind: "divider",
        label: "Branch summary",
        text: l.summary ?? "",
        time,
      });
      const spent = piSpent(l.usage);
      if (spent) items.push({ kind: "spend", spent, time });
      break;
    }
    case "message":
      if (l.message) items.push(...messageItems(l.message, l.id ?? "", time));
      break;
    case "compaction": {
      items.push({
        kind: "divider",
        label: "Compacted",
        text: l.summary ?? "",
        time,
      });
      const spent = piSpent(l.usage);
      if (spent) items.push({ kind: "spend", spent, time });
      break;
    }
    case "usage": {
      const spent = piSpent(l.usage);
      if (spent) items.push({ kind: "spend", spent, time });
      break;
    }
    // An extension's message to the model. Pi's own view hides it when
    // `display` is false, but the page hides all context unless asked, so
    // it shows each one as context.
    // The marker of a harness switch is one too (marker.ts).
    case "custom_message":
      items.push(
        ((l.customType === PI_MARKER_TYPE || l.customType === PI_MERGE_TYPE) &&
          markerDivider(textOf(l.content), time)) ||
          context(l.customType, l.content, time),
      );
      break;
    // The rest make no entries: the session header, model, thinking level,
    // and name changes, context edits, and `custom` lines, which hold an
    // extension's own state and never reach the model.
  }
  return items;
}

/**
 * The lines of the active branch, oldest first. The last tree line is the
 * leaf that Pi restores, and its ancestors form the active branch; other
 * branches were abandoned. The walk ends at a parent that is not in `lines`,
 * as in a read that starts after the session's start.
 */
export function activeBranch(lines: unknown[]): unknown[] {
  const tree = (lines as PiLine[]).filter(isTree);
  const byId = new Map(tree.map((l) => [l.id, l]));
  const branch = new Set<PiLine>(); // leaf first; a cycle ends the walk
  let line = tree.at(-1);
  while (line && !branch.has(line)) {
    branch.add(line);
    line = byId.get(line.parentId ?? undefined);
  }
  return [...branch].reverse();
}

/**
 * The ID of an assistant message, which the session file and the RPC events
 * of the running reply both name: the time that Pi made it, in ms. Pi makes
 * one message at a time, so no two share it.
 */
export function piMessageId(message: { timestamp?: unknown }): string | null {
  return typeof message.timestamp === "number"
    ? String(message.timestamp)
    : null;
}

/** A tree line has an `id` and a `parentId`. The session header has only an `id`. */
function isTree(line: PiLine | undefined): line is PiLine {
  return typeof line?.id === "string" && line.parentId !== undefined;
}

// Pi writes a /skill: call as the whole skill text, then the arguments.
const SKILL = /^<skill name="([^"]*)"[^>]*>[\s\S]*?<\/skill>\s*/;

function messageItems(m: Message, id: string, time: string | null): Item[] {
  switch (m.role) {
    case "user": {
      let text = textOf(m.content);
      const images = imagesOf(m.content);
      const skill = text.match(SKILL);
      if (skill)
        text = `/skill:${skill[1]} ${text.slice(skill[0].length)}`.trim();
      const items: Item[] = [];
      if (text.trim() || images.length > 0) {
        items.push({ kind: "prompt", text, absorbed: false, images, time, id });
      }
      if (skill) {
        items.push({
          kind: "context",
          label: `Skill ${skill[1]}`,
          text: skill[0].trim(),
          time,
        });
      }
      return items;
    }
    case "assistant": {
      const items: Item[] = [];
      const message = piMessageId(m);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === "text" && b.text?.trim()) {
          items.push({
            kind: "reply",
            text: b.text,
            final: true,
            time,
            ...(message && { id: message }),
          });
        } else if (b.type === "thinking" && b.thinking?.trim()) {
          items.push({ kind: "thinking", text: b.thinking, time });
        } else if (b.type === "toolCall") {
          items.push(call(b.id ?? "", b.name ?? "", b.arguments ?? {}, time));
        }
      }
      if (m.stopReason === "aborted") {
        items.push({ kind: "divider", label: "Interrupted", text: "", time });
        const spent = piSpent(m.usage, m.model);
        if (spent) items.push({ kind: "spend", spent, time });
      } else if (m.stopReason === "error") {
        items.push({
          kind: "divider",
          label: "Error",
          text: m.errorMessage ?? "",
          time,
        });
        const spent = piSpent(m.usage, m.model);
        if (spent) items.push({ kind: "spend", spent, time });
      } else if (m.usage?.totalTokens && m.provider && m.model) {
        // Pi's own count leaves out interrupted and failed calls too.
        items.push({
          kind: "usage",
          tokens: m.usage.totalTokens,
          window: null,
          model: `${m.provider}/${m.model}`,
          spent: {
            model: m.model,
            input: m.usage.input ?? 0,
            cacheRead: m.usage.cacheRead ?? 0,
            cacheWrite: m.usage.cacheWrite ?? 0,
            output: m.usage.output ?? 0,
            ...(m.usage.cost?.total !== undefined && {
              cost: m.usage.cost.total,
            }),
          },
          time,
        });
      }
      return items;
    }
    case "toolResult": {
      const items: Item[] = [
        {
          kind: "result",
          id: m.toolCallId ?? "",
          output: textOf(m.content),
          error: m.isError === true,
          // The edit tool's `details.patch` is a unified diff. Its
          // `details.diff` is Pi's display form with line numbers.
          diff: typeof m.details?.patch === "string" ? m.details.patch : null,
          images: imagesOf(m.content),
          time,
        },
      ];
      // Tool results can carry usage when the tool performed nested model work.
      const spent = piSpent(m.usage);
      if (spent) items.push({ kind: "spend", spent, time });
      return items;
    }
    // A shell command that the user ran with `!`. It has no call ID, so the
    // call and its result share the line's ID.
    case "bashExecution":
      return [
        {
          ...call(id, "bash", { command: m.command ?? "" }, time),
          byUser: m.excludeFromContext ? "hidden" : "seen",
        },
        {
          kind: "result",
          id,
          output: m.output ?? "",
          // Pi leaves the exit code out when the command was cancelled.
          error: m.exitCode !== 0,
          diff: null,
          images: [],
          time,
        },
      ];
    case "custom":
      return [context(m.customType, m.content, time)];
    // A system message holds the system prompt and the tools: no entries.
    default:
      return [];
  }
}

/**
 * The title names the command or the file a call works on. A call of
 * another harness, from a harness switch, can name its file as Claude
 * Code's do, `file_path`.
 */
function call(
  id: string,
  tool: string,
  args: Record<string, unknown>,
  time: string | null,
): Extract<Item, { kind: "call" }> {
  const command = typeof args.command === "string" ? args.command : null;
  const file = args.path ?? args.file_path;
  const path = typeof file === "string" ? file : null;
  return {
    kind: "call",
    id,
    tool,
    title: (command ?? path ?? "").split("\n")[0] ?? "",
    input: command ?? JSON.stringify(args, null, 2),
    arguments: args,
    time,
  };
}

function context(
  customType: string | undefined,
  content: Content,
  time: string | null,
): Item {
  return {
    kind: "context",
    label: customType ?? "custom",
    text: textOf(content),
    time,
  };
}

/**
 * Non-context spend from a Pi usage object (compaction, branch summary,
 * `usage` entry, `toolResult.usage`, or aborted/errored assistant message).
 * Only assistant messages pass `model`, so nested/extension models never
 * overwrite `turn.model`.
 */
function piSpent(usage: Message["usage"], model?: string): Spent | null {
  if (!usage) return null;
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const output = usage.output ?? 0;
  const cost = usage.cost?.total;
  if (!input && !cacheRead && !cacheWrite && !output && cost === undefined) {
    return null;
  }
  return {
    ...(model && { model }),
    input,
    cacheRead,
    cacheWrite,
    output,
    ...(cost !== undefined && { cost }),
  };
}

function textOf(content: Content): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b) =>
      b.type === "text" && typeof b.text === "string" ? [b.text] : [],
    )
    .join("\n");
}

function imagesOf(content: Content): Image[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) =>
    b.type === "image" && typeof b.data === "string"
      ? [image(b.mimeType ?? "", b.data)]
      : [],
  );
}
