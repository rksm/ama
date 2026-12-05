// POST /api/copilot: the suggestions of the prompt box (src/page/copilot.ts).
// A model completes a Markdown document: the newest prompts and replies of the
// conversation, which the page sends, and then the draft up to the cursor.
// config.yaml's completion.copilot-model picks the model: github for GitHub
// Copilot, or the name of a local model that llama-server serves (llama.ts).
//
// For GitHub, the Copilot language server, the program that Emacs's
// copilot-mode runs, answers. The server starts one process of
// completion.copilot-command at the first request and keeps it. The program
// uses the GitHub login in ~/.config/github-copilot, as Emacs does, and sends
// the document to GitHub.
//
// This file is the only one that runs the program. Tests and checks give the
// dashboard a stand-in (`askCopilot` in startDashboard's options), which
// replaces both GitHub and llama-server.

import type { CompletionSettings } from "../page/completion.ts";
import { MAX_BEFORE } from "../page/copilot.ts";
import { errorMessage } from "../shared/errors.ts";
import { errorResponse } from "./checks.ts";
import { askLlama } from "./llama.ts";
import { type LogBuffer, readBoundedLines } from "./log-buffer.ts";
import type { Store } from "./state.ts";

/** What the page asks about: the document before and after the draft, the draft, and the cursor's place in it. */
export interface CopilotInput {
  before: string;
  draft: string;
  after: string;
  cursor: number;
  /** Asks for several suggestions, as copilot-mode does for its next and previous ones. */
  more: boolean;
}

/** Answers the texts to insert at the cursor, the best first, from the model that the completion settings name. Tests pass a stand-in, so no model runs. */
export type CopilotAsker = (
  input: CopilotInput,
  completion: CompletionSettings,
  signal: AbortSignal,
) => Promise<string[]>;

/** completion.copilot-model's value for GitHub Copilot. Any other value names a model of llama-server. */
export const GITHUB = "github";

/** Asks GitHub Copilot or llama-server, as completion.copilot-model says. */
export const askSuggestions: CopilotAsker = (input, completion, signal) =>
  completion.copilotModel === GITHUB
    ? askCopilot(input, completion.copilotCommand, signal)
    : askLlama(input, completion, signal);

/** Handles POST /api/copilot `{before, draft, after, cursor, more}` and answers `{texts}`. The caller has checked the request. */
export async function suggest(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  store: Store,
  ask: CopilotAsker,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const body = await req.json().catch(() => undefined);
  const { before, draft, after, cursor, more } = body ?? {};
  const valid =
    typeof before === "string" &&
    typeof draft === "string" &&
    typeof after === "string" &&
    Number.isInteger(cursor) &&
    cursor >= 0 &&
    cursor <= draft.length &&
    typeof more === "boolean";
  if (!valid)
    return errorResponse(
      400,
      "the body must be {before, draft, after, cursor, more}",
    );
  const completion = store.getConfig().completion;
  if (!completion.copilot)
    return errorResponse(
      409,
      "Copilot is off in config.yaml's completion section",
    );
  // The program's first start can outlast Bun's 10 s limit for a request
  // without traffic.
  server.timeout(req, 0);
  try {
    // The page cuts the document itself. This holds for other clients.
    const input = {
      before: before.slice(-MAX_BEFORE),
      draft,
      after: after.slice(0, MAX_BEFORE),
      cursor,
      more,
    };
    return Response.json({
      texts: await ask(input, completion, req.signal),
    });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** Handles POST /api/copilot/restart, the page's copilot-restart. The caller has checked the request. */
export function restart(req: Request): Response {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  stopCopilot();
  return Response.json({});
}

/** A position in a document, as the language server protocol counts it: in UTF-16 units, as a string's indexes. */
interface Position {
  line: number;
  character: number;
}

/** An item of the answer to textDocument/inlineCompletion: `insertText` takes the place of `range`. */
export interface InlineItem {
  insertText: string;
  range: { start: Position; end: Position };
}

function positionAt(text: string, offset: number): Position {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return {
    line: text.slice(0, start).split("\n").length - 1,
    character: offset - start,
  };
}

function offsetAt(text: string, position: Position): number {
  const lines = text.split("\n").slice(0, position.line);
  return lines.join("\n").length + (position.line ? 1 : 0) + position.character;
}

/**
 * The texts that the items insert at the cursor. Copilot answers the text of
 * a range, most often from the start of the cursor's line. An item counts
 * when it keeps what the range holds before the cursor and after it, so that
 * its text only adds at the cursor.
 */
export function insertedTexts(
  text: string,
  cursor: number,
  items: readonly InlineItem[],
): string[] {
  const texts = items.flatMap((item) => {
    const typed = text.slice(offsetAt(text, item.range.start), cursor);
    const rest = text.slice(cursor, offsetAt(text, item.range.end));
    const fits =
      item.insertText.startsWith(typed) &&
      item.insertText.endsWith(rest) &&
      item.insertText.length > typed.length + rest.length;
    return fits
      ? [item.insertText.slice(typed.length, -rest.length || undefined)]
      : [];
  });
  return [...new Set(texts)];
}

/** Runtime status of the Copilot language server, for /status. */
export interface CopilotStatus {
  running: boolean;
  pid: number | null;
  command: string | null;
  completions: number;
  lastError: string | null;
  lastErrorAt: number | null;
  startedAt: number | null;
}

/** A running language server. */
interface Running {
  command: string;
  pid: number | null;
  startedAt: number;
  /** Sends a request and answers its result. An aborted signal cancels it. */
  request(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  notify(method: string, params: unknown): void;
  /** Settles once the server is set up and signed in. */
  ready: Promise<void>;
  stop(): void;
}

let running: Running | null = null;
/** Numbers the documents, so each request has its own. */
let documents = 0;
let completions = 0;
let lastError: string | null = null;
let lastErrorAt: number | null = null;
const copilotLogs = new Set<LogBuffer>();
let legacyCopilotLog: LogBuffer | null = null;

function logCopilot(level: "info" | "error", text: string): void {
  for (const buf of copilotLogs) {
    if (level === "error") buf.error("copilot", text);
    else buf.info("copilot", text);
  }
}
/**
 * The last start or setup that failed, such as without a login. The page
 * asks after each pause in the typing, so the same command fails at once
 * for a while instead of starting the program each time.
 */
let failure: { command: string; at: number; error: unknown } | null = null;
const RETRY_MS = 60_000;
/** How long the program may take to answer its setup. */
const SETUP_MS = 20_000;

/** Directs Copilot LSP lifecycle and stderr logs into `buffer` (or null to disable). */
export function setCopilotLog(buffer: LogBuffer | null): void {
  if (legacyCopilotLog) {
    copilotLogs.delete(legacyCopilotLog);
    legacyCopilotLog = null;
  }
  if (buffer) {
    legacyCopilotLog = buffer;
    copilotLogs.add(buffer);
  }
}

/** Adds a Copilot log subscriber and returns an idempotent unsubscribe function. */
export function addCopilotLog(buffer: LogBuffer): () => void {
  copilotLogs.add(buffer);
  return () => {
    copilotLogs.delete(buffer);
  };
}

/** Current Copilot language server status for /status. */
export function copilotStatus(): CopilotStatus {
  return {
    running: running !== null,
    pid: running?.pid ?? null,
    command: running?.command ?? null,
    completions,
    lastError,
    lastErrorAt,
    startedAt: running?.startedAt ?? null,
  };
}

/** Asks the Copilot language server, which it starts when none runs with this command. */
export async function askCopilot(
  input: CopilotInput,
  command: string[],
  signal: AbortSignal,
): Promise<string[]> {
  const line = JSON.stringify(command);
  if (failure?.command === line && Date.now() - failure.at < RETRY_MS)
    throw failure.error;
  let server: Running;
  let started = false;
  try {
    if (running?.command !== line) {
      running?.stop();
      running = null;
      running = start(command, line);
    }
    started = true;
    server = running;
    await server.ready;
  } catch (error) {
    if (!started) {
      const msg = errorMessage(error);
      lastError = msg;
      lastErrorAt = Date.now();
      logCopilot("error", `Copilot start failed: ${msg}`);
    }
    failure = { command: line, at: Date.now(), error };
    throw error;
  }
  signal.throwIfAborted();
  const text = input.before + input.draft + input.after;
  const cursor = input.before.length + input.cursor;
  documents += 1;
  const uri = `file:///all-my-agents/prompt-${documents}.md`;
  server.notify("textDocument/didOpen", {
    textDocument: { uri, languageId: "markdown", version: 1, text },
  });
  try {
    const answer = (await server.request(
      "textDocument/inlineCompletion",
      {
        textDocument: { uri, version: 1 },
        position: positionAt(text, cursor),
        // 1 is "invoked", which answers several items, and 2 "automatic".
        context: { triggerKind: input.more ? 1 : 2 },
        formattingOptions: { tabSize: 2, insertSpaces: true },
      },
      signal,
    )) as { items?: InlineItem[] } | null;
    completions += 1;
    return insertedTexts(text, cursor, answer?.items ?? []);
  } finally {
    server.notify("textDocument/didClose", { textDocument: { uri } });
  }
}

/**
 * Stops the language server, when the dashboard stops and for
 * copilot-restart. It forgets a failed setup too, so the next request
 * starts the program again at once.
 */
export function stopCopilot(): void {
  running?.stop();
  failure = null;
}

/** Starts the language server and speaks JSON-RPC with it over its stdin and stdout. */
function start(command: string[], line: string): Running {
  const waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  let requests = 0;
  let stopped = false;
  // A missing program throws here.
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const startedAt = Date.now();
  logCopilot(
    "info",
    `Starting Copilot language server: ${command[0]} (pid ${child.pid})`,
  );

  void (async () => {
    try {
      await readBoundedLines(child.stderr, (text) => {
        const trimmed = text.trimEnd();
        if (trimmed) logCopilot("info", trimmed);
      });
    } catch {
      // Child stderr closed when process exited or was killed.
    }
  })();

  function send(message: object): void {
    if (stopped) return;
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    child.stdin.write(
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    child.stdin.flush();
  }

  /** Ends every waiting request, once the program is gone. */
  function stop(why = "The Copilot language server stopped"): void {
    if (stopped) return;
    stopped = true;
    if (running === server) running = null;
    logCopilot("info", why);
    child.kill();
    for (const { reject } of waiting.values()) reject(new Error(why));
    waiting.clear();
  }

  async function read(): Promise<void> {
    let buffer = Buffer.alloc(0);
    for await (const chunk of child.stdout) {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const head = buffer.indexOf("\r\n\r\n");
        if (head < 0) break;
        const length = Number(
          /Content-Length: (\d+)/i.exec(
            buffer.subarray(0, head).toString(),
          )?.[1],
        );
        if (!Number.isInteger(length))
          return stop("The Copilot language server sent no message");
        const end = head + 4 + length;
        if (buffer.length < end) break;
        const message = JSON.parse(buffer.subarray(head + 4, end).toString());
        buffer = buffer.subarray(end);
        if (message.method !== undefined) {
          // The server's own requests, such as window/showMessageRequest,
          // wait for an answer. Its notifications need none.
          if (message.id !== undefined) send({ id: message.id, result: null });
          continue;
        }
        const request = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error)
          request?.reject(new Error(String(message.error.message)));
        else request?.resolve(message.result);
      }
    }
    stop(`${command[0]} ended`);
  }
  void read().catch((err) => stop(errorMessage(err)));

  const server: Running = {
    command: line,
    pid: child.pid ?? null,
    startedAt,
    stop,
    notify: (method, params) => send({ method, params }),
    request(method, params, signal) {
      if (stopped)
        return Promise.reject(new Error("The Copilot language server stopped"));
      requests += 1;
      const id = requests;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        signal?.addEventListener("abort", () => {
          if (!waiting.delete(id)) return;
          send({ method: "$/cancelRequest", params: { id } });
          reject(signal.reason);
        });
        send({ id, method, params });
      });
    },
    ready: Promise.resolve(),
  };
  const about = { name: "all-my-agents", version: "1" };
  const late = new AbortController();
  const timer = setTimeout(
    () =>
      late.abort(
        new Error(
          `${command[0]} did not answer its setup within ${SETUP_MS / 1000} s`,
        ),
      ),
    SETUP_MS,
  );
  const deadline = late.signal;
  server.ready = (async () => {
    await server.request(
      "initialize",
      {
        processId: process.pid,
        rootUri: null,
        capabilities: {},
        initializationOptions: { editorInfo: about, editorPluginInfo: about },
      },
      deadline,
    );
    server.notify("initialized", {});
    const login = (await server.request("checkStatus", {}, deadline)) as {
      status?: string;
    };
    if (login?.status !== "OK")
      throw new Error(
        `Copilot is not signed in (${login?.status}): sign in with Emacs's copilot-login`,
      );
    lastError = null;
    logCopilot("info", `Copilot language server ready (pid ${child.pid})`);
  })();
  // A failed setup stops the program, so a later request starts it again.
  server.ready
    .catch((err) => {
      const msg = errorMessage(err);
      lastError = msg;
      lastErrorAt = Date.now();
      logCopilot("error", `Copilot setup failed: ${msg}`);
      stop();
    })
    .finally(() => clearTimeout(timer));
  return server;
}
