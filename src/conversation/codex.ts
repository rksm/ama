// The entries of a Codex rollout line. See entries.ts for the model.
//
// Codex writes a rollout in one of two shapes. Since 0.147 it writes
// "paginated" rollouts: item_completed events hold the conversation, one
// complete item each, such as a prompt, a reply, or a command with its
// output. The response items next to them repeat it for the model, with code
// mode's JavaScript, so the parser skips most of them. A script and its
// output come as items marked as repeated: a script that has no output yet
// is the only trace of a command that runs, or that a death cut off (E4).
// Three kinds hold what no item does: the images that a script returns,
// messages from other agents, and questions to the user
// (request_user_input) with their answers. The
// questions that do not wait (request_user_input_async) are items. Older
// "legacy" rollouts have no such items. Their user_message and agent_message
// events hold the messages, and their response items are the only record of
// tool calls.
//
// A parser sees one line, so the line must tell the shapes apart: each line
// of a paginated rollout carries an `ordinal`, and no legacy line does. That
// held for all 1.7 million lines on storm, from Codex 0.34 to 0.166.
//
// Both shapes mark a compaction with a compacted line, and then with a
// ContextCompaction item or a context_compacted event. Only the compacted
// line makes a divider, as it holds the message.

import { codexLife } from "./cache.ts";
import {
  type Entry,
  type Image,
  type Item,
  image,
  imageFromUrl,
} from "./entries.ts";
import { markerDivider } from "./marker.ts";

/**
 * Text in every line that can make a prompt or a reply: a legacy
 * user_message or agent_message event, or a UserMessage, AgentMessage, or
 * Plan item. Tool output fills most of a long rollout, so a read that needs
 * only the messages keeps the lines that hold one of these, and the
 * usage records and counts, which say how full the context is.
 */
export const MESSAGE_LINES = [
  '"type":"user_message"',
  '"type":"agent_message"',
  '"type":"UserMessage"',
  '"type":"AgentMessage"',
  '"type":"Plan"',
  '"type":"token_usage_record"',
  '"type":"token_count"',
  '"turn_id":"auto-compact-', // the prompts and replies of a merge
];

type Line = {
  timestamp?: string;
  ordinal?: number;
  type?: string;
  payload?: Payload;
};

type TokenUsage = {
  total_tokens?: number;
  /** Includes both cache reads and cache writes. */
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
};

/** The payload fields that the parser reads, of all line types. */
type Payload = {
  type?: string;
  /** The turn of an item_completed line. */
  turn_id?: string;
  /** A user_message, agent_message, or compacted line's text. */
  message?: string;
  /** A user_message's images, as data URLs. */
  images?: string[];
  phase?: string;
  /** An agent_reasoning event's text. */
  text?: string;
  num_turns?: number;
  /** A token_usage_record names the response and its own and the thread's counts. */
  response_id?: string;
  usage?: TokenUsage;
  thread_token_usage?: { total_tokens?: number };
  /** A token_count event's counts. Null before the first model call. */
  info?: {
    /** The thread's counts so far: a line that repeats a call's count repeats them. */
    total_token_usage?: { total_tokens?: number };
    last_token_usage?: TokenUsage;
    model_context_window?: number | null;
  } | null;
  item?: TurnItem;
  /** The model of a response or turn, and the turn's reasoning effort. */
  model?: string;
  effort?: string;
  // Response items:
  role?: string;
  /** An agent_message's sender and receiver, agent paths such as "/root/reviewer". */
  author?: string;
  recipient?: string;
  content?: Block[];
  name?: string;
  namespace?: string;
  call_id?: string;
  /** A function call's arguments, as JSON. */
  arguments?: string;
  /** A custom tool call's input, such as a patch or JavaScript. */
  input?: string;
  output?: string | Block[];
  /** A response item's turn, which names an injected item (injectedItems). */
  internal_chat_message_metadata_passthrough?: { turn_id?: string };
};

/** An item_completed item, a TurnItem in Codex. Its type names its fields. */
type TurnItem = {
  type?: string;
  id?: string;
  /** UserMessage and AgentMessage */
  content?: Block[];
  phase?: string;
  /**
   * AgentMessage: "async" for request_user_input_async, with `questions`,
   * and for send_message_to_user_async, without
   */
  delivery?: string;
  questions?: unknown[];
  /** Reasoning */
  summary_text?: string[];
  /** CommandExecution */
  command?: string[];
  cwd?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  /** FileChange, by path */
  changes?: Record<string, FileChange>;
  stdout?: string;
  stderr?: string;
  /** McpToolCall, and CollabAgentToolCall's tool */
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: Block[] } | null;
  error?: { message?: string } | null;
  /** ImageView */
  path?: string;
  /** Extension and SubAgentActivity */
  kind?: string;
  query?: string;
  action?: unknown;
  results?: { title?: string; url?: string }[];
  durationMs?: number;
  agent_path?: string;
  agent_thread_id?: string;
  /** Plan */
  text?: string;
};

type Block = {
  type?: string;
  text?: string;
  /** An input_image's data URL. */
  image_url?: string;
  /** An MCP image's base64 data. */
  data?: string;
  mimeType?: string;
};

type FileChange =
  | { type: "add" | "delete"; content: string }
  | { type: "update"; unified_diff: string; move_path: string | null };

type Time = string | null;

/**
 * The items of one parsed transcript line. `previous` is the line before it
 * in the file, the large entry of a line that the reader cut, or undefined.
 */
export function codexItems(line: unknown, previous: unknown): Item[] {
  const { timestamp, ordinal, type, payload: p } = (line ?? {}) as Line;
  if (!p) return [];
  const time = timestamp ?? null;
  if (type === "compacted") {
    return [
      { kind: "divider", label: "Compacted", text: p.message ?? "", time },
    ];
  }
  if (type === "event_msg") {
    return eventItems(p, previous as Line | undefined, time);
  }
  if (type === "token_usage_record") return usageItems(p, time);
  // Some rollouts name the model only at the start of a turn.
  if (type === "turn_context") {
    if (!p.model) return [];
    return [
      {
        kind: "model",
        model: p.model,
        effort: p.effort ?? null,
        life: codexLife(p.model),
        time,
      },
    ];
  }
  if (type !== "response_item") return [];
  // A message from another agent, such as a subagent's report. No other line
  // holds it. Codex encrypts what an agent sends to its subagents: only a
  // header such as "Message Type: NEW_TASK" is text.
  if (p.type === "agent_message") {
    const text = textOf(
      p.content?.map((b) =>
        b.type === "encrypted_content" ? { text: "(encrypted)" } : b,
      ),
    );
    // A message to a subagent from an agent above it, such as its task,
    // starts a turn of the subagent.
    if (p.author && p.recipient?.startsWith(`${p.author}/`)) {
      return [{ kind: "prompt", text, absorbed: false, images: [], time }];
    }
    const label = `Message from ${p.author ?? "an agent"}`;
    return [{ kind: "context", label, text, time }];
  }
  // The marker of a harness switch, which the app injects (marker.ts).
  // Codex's other developer messages hold its instructions: no entries.
  if (p.type === "message" && p.role === "developer") {
    const marker = markerDivider(textOf(p.content), time);
    return marker ? [marker] : [];
  }
  if (ordinal === undefined) return legacyToolItems(p, time); // see the top
  if (
    p.internal_chat_message_metadata_passthrough?.turn_id?.startsWith(
      "auto-compact-",
    )
  ) {
    return injectedItems(p, time);
  }
  // A question to the user runs outside code mode, and no item records it:
  // only its function call and the function's output, the answers as JSON.
  // lessismore: an error output, as for a question without options, names no
  // tool and makes no result, so the question stays open until a reply.
  // Revisit when a blocked Codex agent shows a question that it gave up.
  if (p.type === "function_call" && p.name === "request_user_input") {
    return legacyToolItems(p, time);
  }
  if (
    p.type === "function_call_output" &&
    typeof p.output === "string" &&
    p.output.startsWith('{"answers":{')
  ) {
    return [outputResult(p, time)];
  }
  // Code mode's script, and its output. The items above repeat what the
  // script did, so the page shows a script only until its output comes:
  // while it runs, or when a death cut it off. An output with images shows
  // too, since only the output holds them.
  if (p.type === "custom_tool_call" || p.type === "custom_tool_call_output") {
    return legacyToolItems(p, time).map((item) => ({
      ...item,
      repeated: true,
    }));
  }
  if (p.type !== "function_call_output") return [];
  const result = outputResult(p, time);
  const count = result.images.length;
  if (count === 0) return [];
  const title = count === 1 ? "1 image" : `${count} images`;
  return [
    { kind: "call", id: result.id, tool: "exec", title, input: "", time },
    result,
  ];
}

/**
 * An item that `thread/inject_items` wrote between turns, as the turns of a
 * merge (BRIEF.org, "Merges"): no item_completed line repeats it, so its
 * own line is its only record. Codex 0.172 names the turn of such an item
 * "auto-compact-<n>", and no item of a turn had such a turn in Robert's
 * rollouts. A harness switch's injected history lies before its marker,
 * which the chain leaves out (chain.ts).
 * lessismore: the turn's name is no contract of Codex. Revisit when
 * `just live-harnesses` shows no merged turns on Codex's page.
 */
function injectedItems(p: Payload, time: Time): Item[] {
  if (p.type !== "message") return legacyToolItems(p, time);
  const text = textOf(p.content);
  if (p.role === "assistant") return reply(text, p.phase, time);
  if (p.role !== "user") return [];
  const images = imagesOf(p.content);
  return text || images.length
    ? [{ kind: "prompt", text, absorbed: false, images, time }]
    : [];
}

function eventItems(
  p: Payload,
  previous: Line | undefined,
  time: Time,
): Item[] {
  switch (p.type) {
    case "item_completed": {
      const items = p.item ? turnItems(p.item, previous, time) : [];
      // A runner's rewind names a prompt by its turn (src/runner/codex.ts).
      for (const item of items) {
        if (item.kind === "prompt" && p.turn_id) item.id = p.turn_id;
      }
      return items;
    }
    // The legacy events of prompts, replies, and reasoning. The response
    // items next to them carry injected context too.
    case "user_message": {
      const text = p.message ?? "";
      // OmniSession materializes the harness-switch marker through Codex's
      // externalAgentConfig/import, which records it as a user_message event.
      const marker = markerDivider(text, time);
      if (marker) return [marker];
      const images = (p.images ?? []).flatMap((url) => imageFromUrl(url) ?? []);
      return text || images.length > 0
        ? [{ kind: "prompt", text, absorbed: false, images, time }]
        : [];
    }
    case "agent_message":
      // Codex's externalAgentConfig/import appends this sentinel after imported turns.
      if (p.message === "<EXTERNAL SESSION IMPORTED>") return [];
      return reply(p.message ?? "", p.phase, time);
    case "agent_reasoning":
      return p.text ? [{ kind: "thinking", text: p.text, time }] : [];
    case "turn_aborted":
      return [{ kind: "divider", label: "Interrupted", text: "", time }];
    case "token_count":
      return usageItems(p, time);
    // The turns before it stay in the file, though Codex dropped them.
    case "thread_rolled_back": {
      const n = p.num_turns ?? 1;
      const turns = n === 1 ? "1 turn" : `${n} turns`;
      return [{ kind: "divider", label: "Rolled back", text: turns, time }];
    }
  }
  return [];
}

/**
 * A response's token_usage_record and the token_count events that repeat
 * it share a thread total. Use that as the call ID so it counts once.
 */
function usageItems(p: Payload, time: Time): Item[] {
  const u = p.usage ?? p.info?.last_token_usage;
  const tokens = u?.total_tokens ?? 0;
  if (!u || tokens <= 0) return [];
  const window = p.info?.model_context_window ?? null;
  const model = p.model || null;
  const billed = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) > 0;
  // After compaction a token_count updates the context size without a call.
  if (!billed) {
    return p.usage ? [] : [{ kind: "usage", tokens, window, model, time }];
  }
  const total =
    p.thread_token_usage?.total_tokens ??
    p.info?.total_token_usage?.total_tokens;
  const id =
    total !== undefined
      ? `total ${total}`
      : p.response_id
        ? `resp ${p.response_id}`
        : undefined;
  const cacheRead = u.cached_input_tokens ?? 0;
  const cacheWrite = u.cache_write_input_tokens ?? 0;
  const spent = {
    ...(id && { id }),
    ...(model !== null && { model, life: codexLife(model) }),
    input: Math.max(0, (u.input_tokens ?? 0) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: u.output_tokens ?? 0,
  };
  return [{ kind: "usage", tokens, window, model, spent, time }];
}

function turnItems(
  item: TurnItem,
  previous: Line | undefined,
  time: Time,
): Item[] {
  const id = item.id ?? "";
  switch (item.type) {
    case "UserMessage": {
      const text = textOf(item.content);
      const answers = asyncAnswers(text, time);
      if (answers) return answers;
      // The item names a pasted image by its path only. The line before it
      // is the prompt as the model got it, with the image data. That line
      // is often above 1 MB, and then the reader cut it, so the prompt
      // names it, and the page loads the two lines on a click.
      // lessismore: a prompt on a follower's first line, so without the
      // line before it, shows no images. Revisit when that shows up in use.
      const pasted =
        item.content?.filter((b) => b.type === "local_image").length ?? 0;
      const before = previous?.payload;
      const images =
        pasted && before?.role === "user" ? imagesOf(before.content) : [];
      const prompt: Item = {
        kind: "prompt",
        text,
        absorbed: false,
        images,
        time,
      };
      const cut = previous as Entry | undefined;
      if (pasted && cut?.kind === "large") {
        prompt.imageLine = { at: cut.at, bytes: cut.bytes, count: pasted };
      }
      return [prompt];
    }
    case "AgentMessage":
      return item.delivery === "async" &&
        Array.isArray(item.questions) &&
        item.questions.length
        ? asyncQuestions(id, item.questions, time)
        : reply(textOf(item.content), item.phase, time, item.id);
    // A plan that the agent proposes in plan mode.
    case "Plan":
      return item.text
        ? [{ kind: "reply", text: item.text, final: true, time }]
        : [];
    case "Reasoning": {
      // Codex encrypts its reasoning. A few items hold a summary.
      const text = (item.summary_text ?? []).join("\n\n");
      return text ? [{ kind: "thinking", text, time }] : [];
    }
    case "CommandExecution": {
      // Codex runs each command as [shell, "-lc", script].
      const [, flag, script] = item.command ?? [];
      const command =
        (flag === "-lc" || flag === "-c") && script !== undefined
          ? script
          : (item.command ?? []).join(" ");
      const error = item.exit_code !== 0 || item.status === "failed";
      const output = item.aggregated_output ?? "";
      return [
        shellCall(id, command, item.cwd, time, {
          command: item.command,
          cwd: item.cwd,
        }),
        { kind: "result", id, output, error, diff: null, images: [], time },
      ];
    }
    case "FileChange": {
      const changes = Object.entries(item.changes ?? {});
      const paths = changes.map(([path, c]) =>
        c.type === "update" && c.move_path ? `${path} → ${c.move_path}` : path,
      );
      const output = [item.stdout, item.stderr].filter(Boolean).join("\n");
      const diff = changes.map(([path, c]) => fileDiff(path, c)).join("");
      return [
        {
          kind: "call",
          id,
          tool: "patch",
          title: titleOf(paths.join(", ")),
          input: paths.join("\n"),
          arguments: { changes: item.changes },
          time,
        },
        {
          kind: "result",
          id,
          output,
          error: item.status === "failed",
          diff,
          images: [],
          time,
        },
      ];
    }
    case "McpToolCall": {
      const content = item.result?.content;
      return [
        jsonCall(id, `${item.server}.${item.tool}`, item.arguments, time),
        {
          kind: "result",
          id,
          output: item.error?.message ?? textOf(content),
          error: item.status === "failed",
          diff: null,
          images: imagesOf(content),
          time,
        },
      ];
    }
    // The page does not show files from disk. The script's output that
    // follows holds the image.
    case "ImageView": {
      const path = item.path ?? "";
      return [
        {
          kind: "call",
          id,
          tool: "view_image",
          title: titleOf(path),
          input: path,
          arguments: { path },
          time,
        },
      ];
    }
    case "Extension":
      if (item.kind === "web.search") {
        const output = (item.results ?? [])
          .map((r) => `${r.title ?? ""}\n${r.url ?? ""}`)
          .join("\n\n");
        return [
          {
            kind: "call",
            id,
            tool: "web_search",
            title: titleOf(item.query ?? ""),
            input: JSON.stringify(item.action ?? {}, null, 2),
            arguments: { query: item.query, action: item.action },
            time,
          },
          {
            kind: "result",
            id,
            output,
            error: false,
            diff: null,
            images: [],
            time,
          },
        ];
      }
      if (item.kind === "clock.sleep") {
        const title = `${(item.durationMs ?? 0) / 1000} s`;
        const args = { durationMs: item.durationMs };
        return [
          {
            kind: "call",
            id,
            tool: "sleep",
            title,
            input: "",
            arguments: args,
            time,
          },
        ];
      }
      break;
    case "SubAgentActivity":
      // A spawn_agent call is a response item, which the parser skips. The
      // subagent's start has the call's ID, so it stands in for the call:
      // the agent path as its input, the subagent's thread as its result.
      if (item.kind === "started") {
        const path = item.agent_path ?? "";
        return [
          {
            kind: "call",
            id,
            tool: "spawn_agent",
            title: path,
            input: path,
            arguments: { agent_path: path },
            time,
          },
          {
            kind: "result",
            id,
            output: `thread ${item.agent_thread_id ?? ""}`,
            error: false,
            diff: null,
            images: [],
            time,
          },
        ];
      }
      return [
        {
          kind: "context",
          label: `Subagent ${item.kind}`,
          text: item.agent_path ?? "",
          time,
        },
      ];
    case "CollabAgentToolCall":
      return [
        {
          kind: "context",
          label: `Subagent ${item.tool}`,
          text: item.status ?? "",
          time,
        },
      ];
    case "ContextCompaction":
      return [];
  }
  // A new kind of item shows as a note, so a change of the format shows up.
  const label = item.type ?? "item";
  return [
    { kind: "context", label, text: JSON.stringify(item, null, 2), time },
  ];
}

/**
 * A reply. Codex marks progress notes as commentary. Only an item has an ID,
 * which the app-server's deltas name too: a legacy agent_message has none.
 */
function reply(
  text: string,
  phase: string | undefined,
  time: Time,
  id?: string,
): Item[] {
  if (!text) return [];
  const final = phase !== "commentary";
  return [{ kind: "reply", text, final, time, ...(id && { id }) }];
}

// Codex's request_user_input_async asks without waiting: the agent goes on
// working, and Codex lists the questions under its prompt box until each
// gets an answer. An AgentMessage item holds the questions, and Codex sends
// each answer as a prompt. They become a call per question and its result,
// as the other question tools are. An answer names its question
// ["request_user_input_async", <item ID>, <index>], so the call takes that
// as its ID.

function asyncQuestions(id: string, questions: unknown[], time: Time): Item[] {
  return questions.map((question, i) => {
    const { title } = (question ?? {}) as { title?: unknown };
    return {
      kind: "call",
      id: JSON.stringify(["request_user_input_async", id, i]),
      tool: "request_user_input_async",
      title: titleOf(typeof title === "string" ? title : ""),
      input: JSON.stringify({ questions: [question] }, null, 2),
      arguments: { questions: [question] },
      time,
    };
  });
}

const ANSWER_START = "<send_user_message_question_reply>";
const ANSWER_END = "</send_user_message_question_reply>";

/**
 * The results of a prompt that answers async questions: one reply, or a
 * list of them, each {questionItemId, question, answer}, in Codex's tags.
 * Null for any other prompt.
 */
function asyncAnswers(text: string, time: Time): Item[] | null {
  const body = text.trim();
  if (!body.startsWith(ANSWER_START) || !body.endsWith(ANSWER_END)) {
    return null;
  }
  let replies: unknown;
  try {
    replies = JSON.parse(body.slice(ANSWER_START.length, -ANSWER_END.length));
  } catch {
    return null;
  }
  const results: Item[] = [];
  for (const reply of Array.isArray(replies) ? replies : [replies]) {
    const { questionItemId: id, answer } = (reply ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof id !== "string" || typeof answer !== "string") return null;
    results.push({
      kind: "result",
      id,
      output: answer,
      error: false,
      diff: null,
      images: [],
      time,
    });
  }
  return results.length ? results : null;
}

// The tool calls of a legacy rollout: a function call with JSON arguments,
// or a custom tool call with text input, and the output in a line of its own.
//
// lessismore: the patch_apply_end, mcp_tool_call_end, and web_search_end
// events do not show, though the script is the only other record of the
// edits, MCP calls, and web searches that code mode made. Revisit when the
// page shows legacy sessions often.
function legacyToolItems(p: Payload, time: Time): Item[] {
  const id = p.call_id ?? "";
  const name = p.name ?? "";
  switch (p.type) {
    case "function_call": {
      let args: unknown = p.arguments;
      try {
        args = JSON.parse(p.arguments ?? "");
      } catch {} // keep the text
      const shell = args as {
        cmd?: unknown;
        command?: unknown;
        workdir?: string;
      } | null;
      const command =
        name === "exec_command"
          ? shell?.cmd
          : name === "shell_command"
            ? shell?.command
            : undefined;
      if (typeof command === "string") {
        return [shellCall(id, command, shell?.workdir, time, args)];
      }
      // Such as "mcp__linear" for an MCP server, or "collaboration".
      const tool = p.namespace
        ? `${p.namespace.replace(/^mcp__|__$/g, "")}.${name}`
        : name;
      return [jsonCall(id, tool, args, time)];
    }
    case "custom_tool_call": {
      const input = p.input ?? "";
      if (name === "apply_patch") {
        // The patch names each file in a line such as "*** Update File: <path>".
        const paths = [
          ...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm),
        ].map((m) => m[1]);
        const title = titleOf(paths.join(", "));
        return [
          {
            kind: "call",
            id,
            tool: "patch",
            title,
            input,
            arguments: input,
            time,
          },
        ];
      }
      // Such as code mode's JavaScript, in a call named "exec".
      const title = titleOf(input);
      return [
        { kind: "call", id, tool: name, title, input, arguments: input, time },
      ];
    }
    case "function_call_output":
    case "custom_tool_call_output":
      return [outputResult(p, time)];
  }
  return [];
}

/** A tool's output in a response item: text, or blocks of text and images. */
function outputResult(
  p: Payload,
  time: Time,
): Extract<Item, { kind: "result" }> {
  const blocks = typeof p.output === "string" ? [{ text: p.output }] : p.output;
  const output = textOf(blocks);
  // The output starts with a header that ends at "Output:", such as
  // "Script failed" or "Process exited with code 1".
  const header = output.split("\nOutput:\n", 1)[0] ?? "";
  return {
    kind: "result",
    id: p.call_id ?? "",
    output,
    error: FAILED.test(header),
    diff: null,
    images: imagesOf(blocks),
    time,
  };
}

const FAILED =
  /^(Script failed|Process exited with code [^0]|apply_patch verification failed)/m;

/** A shell command and the folder it ran in. */
function shellCall(
  id: string,
  command: string,
  cwd: string | undefined,
  time: Time,
  args: unknown,
): Item {
  return {
    kind: "call",
    id,
    tool: "shell",
    title: titleOf(command),
    input: cwd ? `# in ${cwd}\n${command}` : command,
    arguments: args,
    time,
  };
}

/** A call whose input is JSON, or text that does not parse. */
function jsonCall(id: string, tool: string, args: unknown, time: Time): Item {
  const text = typeof args === "string";
  return {
    kind: "call",
    id,
    tool,
    title: titleOf(text ? args : JSON.stringify(args ?? {})),
    input: text ? args : JSON.stringify(args ?? {}, null, 2),
    arguments: args,
    time,
  };
}

/**
 * One file's change as a unified diff with file headers. Codex keeps an
 * update as its hunks, and a new or deleted file as its content.
 */
function fileDiff(path: string, change: FileChange): string {
  if (change.type === "update") {
    const to = change.move_path ?? path;
    return `--- ${path}\n+++ ${to}\n${change.unified_diff}`;
  }
  const lines = change.content.split("\n");
  if (lines.at(-1) === "") lines.pop(); // after the last newline
  const n = lines.length;
  if (change.type === "add") {
    const header = `--- /dev/null\n+++ ${path}\n@@ -0,0 +1,${n} @@\n`;
    return header + lines.map((l) => `+${l}\n`).join("");
  }
  const header = `--- ${path}\n+++ /dev/null\n@@ -1,${n} +0,0 @@\n`;
  return header + lines.map((l) => `-${l}\n`).join("");
}

/** The text of the blocks that hold text, one block per line. */
function textOf(blocks: Block[] | undefined): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .flatMap((b) => (typeof b.text === "string" ? [b.text] : []))
    .join("\n");
}

/** Data URLs in prompts and tool output, and base64 data in MCP results. */
function imagesOf(blocks: Block[] | undefined): Image[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((b) => {
    if (b.type === "input_image" && b.image_url) {
      return imageFromUrl(b.image_url) ?? [];
    }
    if (b.type === "image" && b.data) return [image(b.mimeType ?? "", b.data)];
    return [];
  });
}

/** A call's title: the first line of a text, cut to fit a collapsed call. */
function titleOf(text: string): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS)}…` : line;
}

// Long one-line commands are common: a fifth of all titles on storm.
const TITLE_CHARS = 200;
