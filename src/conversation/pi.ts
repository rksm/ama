// The entries of a Pi transcript line. See entries.ts for the model.
//
// Pi 1.4 writes version 3 session files: a header line, then lines that form
// a tree through `id` and `parentId`. The page shows the lines in file order,
// so the entries of an abandoned branch stay where Pi wrote them, and a
// divider marks each place where the branch changes.

import { type Image, type Item, image } from "./entries.ts";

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
  // assistant
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: { totalTokens?: number };
  // toolResult
  toolCallId?: string;
  isError?: boolean;
  details?: { patch?: unknown } | null;
  // bashExecution
  command?: string;
  output?: string;
  exitCode?: number;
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
  // custom_message
  customType?: string;
  content?: Content;
};

/** The items of one parsed transcript line. `previous` is the line before it in the file, or undefined. */
export function piItems(line: unknown, previous: unknown): Item[] {
  const l = line as PiLine;
  const time = l.timestamp ?? null;
  // Pi writes a branch summary when the user moves to another branch with
  // /tree, so the summary is the divider of that change.
  if (l.type === "branch_summary") {
    return [
      { kind: "divider", label: "Branch changed", text: l.summary ?? "", time },
    ];
  }
  const items: Item[] = [];
  // In file order, a tree line's parent is mostly the line before it. When
  // it is not, this line continues another branch.
  // lessismore: a read starts without the line before it, so a branch change
  // on the first line of a window or a follower shows no divider, and "Show
  // all" on such a line drops it. Revisit when Pi sessions show often.
  const prev = previous as PiLine | undefined;
  if (isTree(l) && isTree(prev) && l.parentId !== prev.id) {
    items.push({ kind: "divider", label: "Branch changed", text: "", time });
  }
  switch (l.type) {
    case "message":
      if (l.message) items.push(...messageItems(l.message, l.id ?? "", time));
      break;
    case "compaction":
      items.push({
        kind: "divider",
        label: "Compacted",
        text: l.summary ?? "",
        time,
      });
      break;
    // An extension's message to the model. Pi's own view hides it when
    // `display` is false, but the page hides all context unless asked, so
    // it shows each one as context.
    case "custom_message":
      items.push(context(l.customType, l.content, time));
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
        items.push({ kind: "prompt", text, queued: false, images, time });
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
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === "text" && b.text?.trim()) {
          items.push({ kind: "reply", text: b.text, final: true, time });
        } else if (b.type === "thinking" && b.thinking?.trim()) {
          items.push({ kind: "thinking", text: b.thinking, time });
        } else if (b.type === "toolCall") {
          items.push(call(b.id ?? "", b.name ?? "", b.arguments ?? {}, time));
        }
      }
      if (m.stopReason === "aborted") {
        items.push({ kind: "divider", label: "Interrupted", text: "", time });
      } else if (m.stopReason === "error") {
        items.push({
          kind: "divider",
          label: "Error",
          text: m.errorMessage ?? "",
          time,
        });
      } else if (m.usage?.totalTokens && m.provider && m.model) {
        // Pi's own count leaves out interrupted and failed calls too.
        items.push({
          kind: "usage",
          tokens: m.usage.totalTokens,
          window: null,
          model: `${m.provider}/${m.model}`,
          time,
        });
      }
      return items;
    }
    case "toolResult":
      return [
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
    // A shell command that the user ran with `!`. It has no call ID, so the
    // call and its result share the line's ID.
    case "bashExecution":
      return [
        call(id, "bash", { command: m.command ?? "" }, time),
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

/** The title names the command or the file a call works on. */
function call(
  id: string,
  tool: string,
  args: Record<string, unknown>,
  time: string | null,
): Item {
  const command = typeof args.command === "string" ? args.command : null;
  const path = typeof args.path === "string" ? args.path : null;
  return {
    kind: "call",
    id,
    tool,
    title: (command ?? path ?? "").split("\n")[0] ?? "",
    input: command ?? JSON.stringify(args, null, 2),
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
