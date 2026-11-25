// The Claude Code writer of a harness switch (HARNESS-SWITCH.org, "The door
// of each harness"): the received conversation as the lines of a Claude Code
// transcript, which Claude Code resumes and which claude.ts reads back. Each
// line has the fields that Claude Code itself writes, as the experiment's
// full form has them (docs/harness-switch/E-claude.org). The model needs
// `type`, `uuid`, `parentUuid`, and `message.content`, and the page's parser
// `timestamp` and a call's `stop_reason`.
//
// The lines form one chain by `uuid` and `parentUuid`. A broken chain
// resumes without an error, and the model then knows nothing.

import type { Image } from "./entries.ts";
import { type Received, SUMMARY_LEAD } from "./received.ts";

/** The version of Claude Code whose lines these are (E-claude.org). */
const VERSION = "2.1.331";

type Block =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }
  | { type: "tool_use"; id: string; name: string; input: object }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | Block[];
      is_error: boolean;
    };

/**
 * Claude's name for a folder's sessions folder: each character other than a
 * letter or a digit becomes "-".
 * lessismore: Claude cuts a name longer than 200 characters and adds a hash
 * of the path, so such a folder lists no sessions and takes no harness
 * switch. Revisit when Robert works in one.
 */
export function claudeProject(cwd: string): string | null {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return name.length <= 200 ? name : null;
}

/**
 * The transcript's lines, as JSON texts, for the session `sessionId` in the
 * folder `cwd`: one line per item, and one more for a call's result, and the
 * marker's line last. A prompt or a reply without content has no line. A line takes its item's time, or else the line's before
 * it. The marker, and a first line without a time, take `time`, the time of
 * the switch.
 */
export function claudeLines(conversation: {
  items: readonly Received[];
  /** The marker's text (markerText in marker.ts). */
  marker: string;
  sessionId: string;
  cwd: string;
  time: string;
}): string[] {
  const { items, marker, sessionId, cwd, time } = conversation;
  const lines: string[] = [];
  let parent: string | null = null;
  let previous = time;
  const ids = new Set<string>();
  const line = (fields: Record<string, unknown>, at: string | null) => {
    const uuid = crypto.randomUUID();
    previous = at ?? previous;
    lines.push(
      JSON.stringify({
        ...fields,
        uuid,
        parentUuid: parent,
        isSidechain: false,
        sessionId,
        timestamp: previous,
        cwd,
        userType: "external",
        version: VERSION,
      }),
    );
    parent = uuid;
  };
  const user = (content: string | Block[], at: string | null) =>
    line({ type: "user", message: { role: "user", content } }, at);
  const assistant = (item: Received, content: Block[], toolUse: boolean) =>
    line(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content,
          // Each message gets an ID of its own: Claude Code joins the lines
          // of one message ID into one message, and the parser takes the ID
          // as the reply's.
          id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
          type: "message",
          model: item.model ?? item.harness,
          // The parser shows a text in a message that calls a tool as a
          // progress note.
          stop_reason: toolUse ? "tool_use" : "end_turn",
        },
      },
      item.time,
    );
  for (const item of items) {
    switch (item.kind) {
      case "summary":
        user(`${SUMMARY_LEAD}\n\n${item.text}`, item.time);
        break;
      case "prompt": {
        // lessismore: the parser reads a prompt that starts like Claude
        // Code's own text, such as <system-reminder>, as context. Revisit
        // when such a prompt of another harness shows up in a switch.
        const content = [
          ...item.images.map(imageBlock),
          ...textBlock(item.text),
        ];
        // The API refuses a message without content.
        if (content.length > 0) user(content, item.time);
        break;
      }
      case "reply": {
        const content = textBlock(item.text);
        if (content.length > 0) assistant(item, content, !item.final);
        break;
      }
      case "call": {
        // Decision D17: a real call, and its result first in the next user
        // message. The API takes only such IDs and names, and each ID once.
        const fit = fitted(item.id);
        let id = fit;
        for (let n = 2; ids.has(id); n++) id = `${fit}_${n}`;
        ids.add(id);
        const input = isObject(item.arguments)
          ? item.arguments
          : { input: item.arguments };
        assistant(
          item,
          [{ type: "tool_use", id, name: fitted(item.tool), input }],
          true,
        );
        // Claude Code itself writes an empty result so, and the API refuses
        // an error without content. A result of images alone is its images;
        // no run checked an error of that form.
        const content =
          item.images.length > 0
            ? [...textBlock(item.output), ...item.images.map(imageBlock)]
            : item.output.trim()
              ? item.output
              : `(${item.tool} completed with no output)`;
        user(
          [
            {
              type: "tool_result",
              tool_use_id: id,
              content,
              is_error: item.error,
            },
          ],
          item.time,
        );
        break;
      }
      case "note":
        user(item.text, item.time);
        break;
    }
  }
  line(
    { type: "user", message: { role: "user", content: marker }, isMeta: true },
    time,
  );
  return lines;
}

/** The API refuses a text block without text, also one of only whitespace. */
function textBlock(text: string): Block[] {
  return text.trim() ? [{ type: "text", text }] : [];
}

/** An image of the received conversation as Claude's block. Its data is a data URL. */
function imageBlock(image: Image): Block {
  const data = image.data ?? "";
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: image.mime,
      data: data.slice(data.indexOf(",") + 1),
    },
  };
}

/** A call's ID or a tool's name as the API takes it: ^[a-zA-Z0-9_-]+$. */
function fitted(text: string): string {
  return text.replace(/[^a-zA-Z0-9_-]/g, "_") || "_";
}

/** The API takes a tool's input only as a JSON object. */
function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
