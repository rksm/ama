// The Codex writer of a harness switch (HARNESS-SWITCH.org, "The door of
// each harness"): the received conversation as the raw Responses API items
// that Codex's thread/inject_items takes. The shapes are those that Codex
// 0.171.0 took in H0.3 (docs/harness-switch/E-codex.org, with the protocol
// lines in docs/harness-switch/E-codex/inject-and-turn.jsonl and
// tools-as-calls.jsonl). The adapter speaks the protocol.
//
// Codex drops an item of an unknown type without a word, and refuses a
// remote image address, so each item here is one of the kinds that H0.3
// showed to work, and each image is a data URL.

import { createHash } from "node:crypto";
import type { Image } from "./entries.ts";
import { type Received, SUMMARY_LEAD } from "./received.ts";

type Content =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string }
  | { type: "input_image"; image_url: string };

export type CodexItem =
  | {
      type: "message";
      role: "user" | "assistant" | "developer";
      content: Content[];
    }
  | { type: "function_call"; name: string; call_id: string; arguments: string }
  | {
      type: "function_call_output";
      call_id: string;
      output: string | Content[];
    };

/**
 * The items of the received conversation, with the marker as the last one:
 * a developer message with the marker's text (markerText in marker.ts).
 */
export function codexItems(
  received: readonly Received[],
  marker: string,
): CodexItem[] {
  const items = received.flatMap((item): CodexItem[] => {
    switch (item.kind) {
      case "summary":
        return [user(`${SUMMARY_LEAD}\n\n${item.text}`)];
      case "prompt":
        return [message("user", [...texts(item.text), ...images(item.images)])];
      case "note":
        return [user(item.text)];
      case "reply":
        return [
          message("assistant", [{ type: "output_text", text: item.text }]),
        ];
      // The last kind left, a call. Biome wants a default here.
      default: {
        const callId = fitCallId(item.id);
        // An output has no field for an error, so a failed call's output
        // says so in its first word.
        const text = item.error ? `Error: ${item.output}` : item.output;
        // lessismore: no run put an image into a function_call_output. The
        // form is the one that Codex's FunctionCallOutputBody takes, a list
        // of input_text and input_image items, as Codex's own rollouts hold
        // for a tool's images. Revisit when the first live check with an
        // image in a tool result refuses it.
        const output =
          item.images.length === 0
            ? text
            : [...texts(text), ...images(item.images)];
        return [
          {
            type: "function_call",
            name: fitToolName(item.tool),
            call_id: callId,
            arguments: JSON.stringify(objectOf(item.arguments)),
          },
          { type: "function_call_output", call_id: callId, output },
        ];
      }
    }
  });
  // A prompt or a note without text and images would be a message without
  // content, which no run sent.
  return [
    ...items.filter((i) => i.type !== "message" || i.content.length > 0),
    message("developer", texts(marker)),
  ];
}

function message(
  role: "user" | "assistant" | "developer",
  content: Content[],
): CodexItem {
  return { type: "message", role, content };
}

function user(text: string): CodexItem {
  return message("user", texts(text));
}

function texts(text: string): Content[] {
  return text ? [{ type: "input_text", text }] : [];
}

function images(list: readonly Image[]): Content[] {
  return list.flatMap((image) =>
    image.data ? [{ type: "input_image" as const, image_url: image.data }] : [],
  );
}

/**
 * Every call of H0.3 had a JSON object as its arguments. So arguments that
 * are not a JSON object, such as the text of Claude Code's shell command or
 * of Codex's patch, go as an object with the field "input", such as
 * {"input":"ls -la"}.
 */
export function objectOf(args: unknown): object {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? args
    : { input: args };
}

/**
 * A call ID that the Responses API takes: 1 to 64 characters. Another one
 * becomes "call_" and a hash of the ID. The calls' IDs count as unique, as
 * the received conversation takes them.
 */
function fitCallId(id: string): string {
  if (id.length >= 1 && id.length <= 64) return id;
  const hash = createHash("sha256").update(id).digest("hex");
  return `call_${hash.slice(0, 40)}`;
}

/**
 * A function name that the Responses API takes: 1 to 64 letters, digits,
 * underscores, and dashes. Codex's MCP tools read as "server.tool", and
 * Claude Code's shell command as "!".
 */
export function fitToolName(tool: string): string {
  return tool.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "tool";
}
