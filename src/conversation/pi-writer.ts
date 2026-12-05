// The Pi writer of a harness switch (BRIEF.org, "The harness switch"): the received conversation as the lines of a Pi session file of
// version 3, which Pi opens with --session. The form is the one that Pi
// 1.6.0 loaded (fixtures/pi/e1-full-written.jsonl), with the fields that
// Pi's docs name
// (docs/session-format.md and docs/message-types.md of its package). The
// adapter writes the file.
//
// Pi checks no entry when it loads a session, so the rules that it needs
// live here:
// - Every assistant message has a usage, or Pi's first request fails. A
//   usage of zeros lets Pi estimate the size itself (E-pi.org, E2 and E4).
// - An assistant message names the stint's harness and model as its
//   provider and model, with an API that is none of Pi's. So Pi treats it
//   as another model's message, and fits each call ID to the next model.
// - Each message has a time of its own, in ms, since the page takes a
//   reply's ID from it (piMessageId in pi.ts).

import { fitToolName, objectOf } from "./codex-writer.ts";
import type { Image } from "./entries.ts";
import { PI_MARKER_TYPE, PI_MERGE_TYPE } from "./marker.ts";
import { type Received, SUMMARY_LEAD } from "./received.ts";

type Call = Extract<Received, { kind: "call" }>;

/** The API of the written assistant messages: none of Pi's own. */
const API = "harness-switch";

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Block =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "toolCall"; id: string; name: string; arguments: object };

/**
 * The received conversation as Pi's messages, each with its item's time.
 * An assistant message holds one reply, or one call, or a reply and the
 * call after it, as in the form that Pi loaded in H0.4. A call's result
 * follows its message, so calls that ran one after another stay apart.
 * Two replies in a row are two messages, since Pi joins the texts of one
 * message without a space for some models.
 */
function piMessages(
  received: readonly Received[],
): { time: string | null; message: object; ms: number }[] {
  // Each message with its item's time, and the time that it gets, in ms.
  const messages: { time: string | null; message: object; ms: number }[] = [];
  const add = (time: string | null, message: object) =>
    messages.push({ time, message, ms: 0 });
  const assistant = (first: Received, content: Block[], call: Call | null) => {
    add(first.time, {
      role: "assistant",
      content,
      api: API,
      provider: first.harness,
      model: first.model ?? "unknown",
      usage: ZERO_USAGE,
      stopReason: call ? "toolUse" : "stop",
    });
    if (call) {
      add(call.time, {
        role: "toolResult",
        toolCallId: call.id,
        toolName: fitToolName(call.tool),
        content: [...texts(call.output), ...images(call.images)],
        isError: call.error,
      });
    }
  };

  const queue = [...received];
  for (let item = queue.shift(); item; item = queue.shift()) {
    switch (item.kind) {
      case "summary":
      case "prompt":
      case "note": {
        const text =
          item.kind === "summary"
            ? `${SUMMARY_LEAD}\n\n${item.text}`
            : item.text;
        const content = [
          ...texts(text),
          ...(item.kind === "prompt" ? images(item.images) : []),
        ];
        // A user message without content, which no run sent.
        if (content.length > 0) add(item.time, { role: "user", content });
        break;
      }
      case "reply": {
        // A reply takes the call after it into its message, when the call
        // is of its stint.
        const next = queue[0];
        if (
          next?.kind === "call" &&
          next.harness === item.harness &&
          next.model === item.model
        ) {
          queue.shift();
          assistant(item, [...texts(item.text), toolCall(next)], next);
        } else if (item.text) {
          assistant(item, texts(item.text), null);
        }
        break;
      }
      case "call":
        assistant(item, [toolCall(item)], item);
        break;
    }
  }

  return messages;
}

/**
 * The lines of a Pi session file: the header, one message entry per
 * message, chained by `id` and `parentId`, and the marker last, as a
 * custom_message that Pi's view hides. `marker` is the marker's text
 * (markerText in marker.ts). `session.time` is the time of the switch, in
 * ms: the header's and the marker's. `session.model` is the model that Pi
 * runs now, as provider/ID: a model_change before the marker names it.
 */
export function piSessionLines(
  received: readonly Received[],
  marker: string,
  session: { id: string; cwd: string; time: number; model: string | null },
): string[] {
  const messages = piMessages(received);
  // Each message takes its item's time, but at least 1 ms before the entry
  // after it, since a reply's ID is its time, and the marker takes the
  // switch's time. So a message without a time, or one out of order, such
  // as a compaction's summary before the entries that the compaction kept,
  // moves back, and the others keep their times.
  let after = session.time;
  for (const m of messages.toReversed()) {
    const ms = msOf(m.time);
    after = Number.isNaN(ms) ? after - 1 : Math.min(ms, after - 1);
    m.ms = after;
  }
  const entry = (i: number, type: string, ms: number, fields: object) => ({
    type,
    id: entryId(i),
    parentId: i === 0 ? null : entryId(i - 1),
    timestamp: new Date(ms).toISOString(),
    ...fields,
  });
  const header = {
    type: "session",
    version: 3,
    id: session.id,
    timestamp: new Date(session.time).toISOString(),
    cwd: session.cwd,
  };
  // Pi takes its model from the newest model_change when it opens the
  // file without --model, and else from the last assistant message, which
  // names the earlier stint's model (session-format.md).
  const slash = session.model?.indexOf("/") ?? -1;
  const changes =
    session.model && slash > 0
      ? [
          {
            provider: session.model.slice(0, slash),
            modelId: session.model.slice(slash + 1),
          },
        ]
      : [];
  return [
    header,
    ...messages.map(({ message, ms }, i) =>
      entry(i, "message", ms, { message: { ...message, timestamp: ms } }),
    ),
    ...changes.map((change, i) =>
      entry(messages.length + i, "model_change", session.time, change),
    ),
    entry(messages.length + changes.length, "custom_message", session.time, {
      customType: PI_MARKER_TYPE,
      content: marker,
      display: false,
    }),
  ].map((line) => JSON.stringify(line));
}

/**
 * The entries that a merge of turns appends to a live Pi session file
 * (BRANCHES.org, "Merges"), as JSON texts: the opening marker, the merged
 * messages, the end marker, and a model_change to the model that Pi runs,
 * `model` as provider/ID, since Pi takes its model from the newest
 * assistant message otherwise, which names the source's. The entries hang
 * off the entry `parent`, Pi's leaf, with random IDs, since Pi's own are
 * random too, and with times from `time` on, 1 ms apart, since a reply's ID
 * is its time.
 */
export function piMergeLines(
  merge: { items: readonly Received[]; marker: string; end: string },
  at: { parent: string | null; time: number; model: string | null },
): string[] {
  const marker = (content: string) => ({
    type: "custom_message",
    customType: PI_MERGE_TYPE,
    content,
    display: false,
  });
  const slash = at.model?.indexOf("/") ?? -1;
  const fields = [
    marker(merge.marker),
    ...piMessages(merge.items).map(({ message }) => ({
      type: "message",
      message,
    })),
    marker(merge.end),
    ...(at.model && slash > 0
      ? [
          {
            type: "model_change",
            provider: at.model.slice(0, slash),
            modelId: at.model.slice(slash + 1),
          },
        ]
      : []),
  ];
  let parent = at.parent;
  return fields.map((entry, i) => {
    const id = crypto.randomUUID().slice(0, 8);
    const ms = at.time + i;
    const line = {
      ...entry,
      id,
      parentId: parent,
      timestamp: new Date(ms).toISOString(),
      ...("message" in entry && {
        message: { ...entry.message, timestamp: ms },
      }),
    };
    parent = id;
    return JSON.stringify(line);
  });
}

/** Entry IDs as Pi's, eight hex digits. Pi makes its own IDs unique. */
function entryId(i: number): string {
  return (i + 1).toString(16).padStart(8, "0");
}

function toolCall(call: Call): Block {
  return {
    type: "toolCall",
    id: call.id,
    name: fitToolName(call.tool),
    arguments: objectOf(call.arguments),
  };
}

/** An item's time in ms, or NaN. */
function msOf(time: string | null): number {
  return time === null ? Number.NaN : Date.parse(time);
}

function texts(text: string): Block[] {
  return text ? [{ type: "text", text }] : [];
}

/** Pi's image blocks: the base64 data of each data URL, and its type. */
function images(list: readonly Image[]): Block[] {
  return list.flatMap((image) =>
    image.data
      ? [
          {
            type: "image" as const,
            data: image.data.slice(image.data.indexOf(",") + 1),
            mimeType: image.mime,
          },
        ]
      : [],
  );
}
