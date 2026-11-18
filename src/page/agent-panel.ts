// The prompt and answer part of an agent's panel. The overview's agent panel
// and the conversation page both show it, so the two cannot drift.
//
// While the agent lives and is not blocked, it shows the prompt form: a draft
// per agent in localStorage, and a Send button that waits while a prompt is
// on its way. The prompt box is OverType's editor, a textarea over a copy of
// its text with the Markdown styled, so it keeps a textarea's typing, undo,
// and keys. The page's panel keys, such as RET, send through send() (see
// keyboard.ts), and C-g opens the prompt in $EDITOR on the server's machine
// through edit(). On the conversation page, C-c C-r and a button above Send
// insert a recommended reply at the cursor, as a paste does, and select it
// (recommendReply()). M-r lists the prompts sent before in the palette, and
// the picked one takes the place of the box's text (searchPrompts()).
// C-M-s stages the box's text: it goes onto a stack per agent in
// localStorage, and the box empties. C-M-p takes the newest back, and so
// does a send that leaves the box empty. A line under the box counts them.
// A "/" or "$" in the box completes the agent's commands, and an "@" the
// files in its working directory. complete-word lists the words of the
// conversation's newest prompts and replies (completion.ts). After a pause
// in the typing, Copilot's suggestion shows at the cursor in a pale color,
// and the copilot commands put it in (copilot.ts). TAB after a snippet's key expands the snippet, and
// insert-snippet lists the snippets in the palette. TAB and S-TAB then move
// through the snippet's fields (snippets.ts). Else TAB and S-TAB indent and
// unindent the lines, and nest list items (indent.ts). createTextEditor
// holds all that editing, and the conversation page's block editor is a
// second instance of it.
// A file pasted, dropped, or uploaded with the paperclip button goes into
// the text as a placeholder at the cursor: "[Image #1]" for an image, as in
// Claude Code and Codex, and "[File #2]" for any other file. It shows above
// the box, an image as a thumbnail and another file by its name. The file
// itself waits in IndexedDB with the draft, and goes with the prompt in its
// placeholder's place (src/view/attachments.ts).
// While Herdr says the agent works, a Stop button next to Send stops its
// turn, and the text that the server takes out of the program's own prompt
// box comes into this one (sent.ts). See docs/rewind.org.
// While the agent is blocked on a choice question from its transcript, or
// on a dialog that the server reads from its screen, such as a permission
// prompt, it shows the question form (question-form.ts). For any other
// dialog, and on "Show terminal", it shows the answer view: the pane's
// visible text, key buttons, and a field for typed keys. See BRIEF.org,
// "Agent actions".

import OverType, { type OverTypeInstance } from "overtype";
import { type Entry, IMAGE_TYPES } from "../conversation/entries.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { AgentStatus } from "../herdr/client.ts";
import type { QueuedPrompt, RequestView } from "../runner/record.ts";
import type { Answer } from "../server/answer.ts";
import type { OlderPage, PromptHistory } from "../server/conversation.ts";
import type { OtherMessages } from "../server/words.ts";
import {
  type Attachment,
  type Mark,
  numberAttachments,
  placeAttachments,
  placeholder,
  placeholderNumbers,
  type SentFile,
  withoutPlaceholder,
} from "../view/attachments.ts";
import {
  expand,
  keyBefore,
  type Snippet,
  snippetNameProblem,
} from "../view/snippets.ts";
import { age } from "../view/view.ts";
import { renderAnsi } from "./ansi.ts";
import {
  type Completion,
  type CompletionSettings,
  createCompletion,
  recentMessages,
} from "./completion.ts";
import { createCopilot, DOCUMENT_AFTER, documentBefore } from "./copilot.ts";
import { ICONS, iconButton } from "./html.ts";
import { shiftLines } from "./indent.ts";
import { echo, markInsertion, PASS } from "./keyboard.ts";
import { type COPILOT, type IMMEDIATE_SEND, keyName } from "./keys.ts";
import { openPalette, paletteDialog } from "./palette.ts";
import { createQuestionForm } from "./question-form.ts";
import { addText, createTurn, joinPrompts, stopText } from "./sent.ts";
import { createSnippetFields } from "./snippets.ts";
import type { PromptHeight } from "./start.ts";

// OverType calls onRender after each redraw of its copy of the box's text,
// but its types leave the option out.
declare module "overtype" {
  interface Options {
    onRender?: (preview: HTMLElement) => void;
  }
}

/**
 * The prompt box's colors are the page's, so they follow its light and dark
 * theme. OverType puts a theme's colors into CSS variables on its container,
 * and three of its names are the page's own with the same meaning: --text,
 * --border, and --code-bg. The theme leaves them out, so the box inherits
 * the page's. `--text: var(--text)` would refer to itself and be invalid.
 */
const PAGE_THEME = {
  name: "page",
  colors: {
    bgSecondary: "transparent",
    h1: "var(--accent)",
    h2: "var(--accent)",
    h3: "var(--accent)",
    strong: "var(--text)",
    em: "var(--text)",
    del: "var(--muted)",
    link: "var(--accent)",
    code: "var(--text)",
    blockquote: "var(--muted)",
    hr: "var(--muted)",
    syntaxMarker: "var(--muted)",
    listMarker: "var(--muted)",
    cursor: "var(--text)",
    selection: "color-mix(in srgb, var(--accent) 30%, transparent)",
    placeholder: "var(--muted)",
  },
};
const LINE_HEIGHT = 1.45;
// A touch screen gets 16 px text, since iOS Safari zooms into a text field
// with smaller text, and a larger Send button. The text keeps clear of the
// button on the right: style.css sizes it as an icon button, 22 or 44 px.
const touch = matchMedia("(pointer: coarse)").matches;
const fontSize = touch ? 16 : 13;
const padding = touch ? 8 : 6;
const RECOMMEND = "Insert a recommended reply";
/**
 * The localStorage key of immediate-send: "on" or "off", as its commands
 * set it for this browser, so all tabs share it.
 */
const IMMEDIATE_SEND_MODE = "herdr-dashboard-immediate-send";
/**
 * Whether RET in the prompt box sends (immediate-send). It does by default,
 * but not on a touch screen. While the mode is off, RET starts a new line
 * there, as in a phone's messaging apps, and send's other keys and the Send
 * button send.
 */
function immediateSend(): boolean {
  try {
    const saved = localStorage.getItem(IMMEDIATE_SEND_MODE);
    if (saved) return saved === "on";
  } catch {
    // Storage is unavailable: the default holds.
  }
  return !touch;
}
/** The echo area's text while the prompt is open in $EDITOR. A send repeats it. */
const EDITING =
  "The prompt is open in your editor. Close it there to bring it back.";
/**
 * How long after an answer or a stop the panel waits for Herdr's state to
 * change, before it offers the terminal. The server waits 10 s for a stop to
 * take. The dashboard polls Herdr for status changes every 2 s on this
 * machine, but every 10 s on a saved machine.
 */
const WAIT_MS = 12_000;
/** How long the words of the other conversations stay before the next focus loads them again. */
const OTHERS_MS = 60_000;

/**
 * The localStorage key of an agent's unsent prompt. Both pages keep their
 * drafts there, so a draft outlives the page, and the overview and a
 * conversation page show the same one. Typing into the agent's own input in
 * Herdr is no way to keep it: see docs/prompt-sync.org.
 * lessismore: a draft and its images stay until they are sent or removed,
 * also after the agent closed, so a new agent with the same pane ID finds
 * them. Revisit when stale drafts show up in use.
 */
const draftItem = (key: string) => `herdr-dashboard-draft:${key}`;

function loadDraft(key: string): string {
  try {
    return localStorage.getItem(draftItem(key)) ?? "";
  } catch {
    return "";
  }
}

function saveDraft(key: string, text: string): void {
  try {
    if (text) localStorage.setItem(draftItem(key), text);
    else localStorage.removeItem(draftItem(key));
  } catch {
    // Storage is unavailable: the draft lives only in the box.
  }
}

/**
 * The localStorage key of an agent's staged prompts: a stack of draft texts,
 * newest last. stage-prompt pushes the box's text, and pop-staged-prompt and
 * a send take the newest back. A staged prompt's attachments stay with the
 * draft's under their numbers, so its placeholders find them again.
 */
const stagedItem = (key: string) => `herdr-dashboard-staged:${key}`;

function loadStaged(key: string): string[] {
  try {
    const list: unknown = JSON.parse(
      localStorage.getItem(stagedItem(key)) ?? "[]",
    );
    return Array.isArray(list)
      ? list.filter((text) => typeof text === "string")
      : [];
  } catch {
    return [];
  }
}

function saveStaged(key: string, list: string[]): void {
  try {
    if (list.length)
      localStorage.setItem(stagedItem(key), JSON.stringify(list));
    else localStorage.removeItem(stagedItem(key));
  } catch {
    // Storage is unavailable: the staged prompts are lost with the page.
  }
}

/**
 * The draft's attachments live in IndexedDB under the same key as its text:
 * a file can take megabytes, more than localStorage holds. IndexedDB sends
 * other tabs no storage event, so each change tells them through
 * ATTACHMENTS_CHANNEL. The database and the channel keep the names from
 * when only images went, so drafts from then still load.
 */
let attachmentDb: Promise<IDBDatabase> | undefined;
const ATTACHMENTS_CHANNEL = "herdr-dashboard-images";

/**
 * A removed placeholder leaves its attachment in the draft, so undo can
 * bring it back. A sent prompt takes away the attachments that the draft
 * no longer names.
 */
const isAttachment = (value: unknown): value is Attachment => {
  const { n, url, name } = (value ?? {}) as Partial<Attachment>;
  return (
    typeof n === "number" &&
    typeof url === "string" &&
    (name === undefined || typeof name === "string")
  );
};

/**
 * Changes an agent's draft attachments in one transaction, so that changes from
 * two tabs keep each other's. Resolves with the new list once it is stored.
 * A change that returns the same list only reads it. Images stored before
 * the placeholders, as bare data URLs, are left out, since no text names
 * them.
 */
async function changeAttachments(
  key: string,
  change: (list: Attachment[]) => Attachment[],
): Promise<Attachment[]> {
  attachmentDb ??= new Promise((resolve, reject) => {
    const open = indexedDB.open("herdr-dashboard", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("images");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const transaction = (await attachmentDb).transaction("images", "readwrite");
  const store = transaction.objectStore("images");
  let next: Attachment[] = [];
  const get = store.get(key);
  get.onsuccess = () => {
    const stored: unknown[] = Array.isArray(get.result) ? get.result : [];
    const list = stored.filter(isAttachment);
    next = change(list);
    if (next === list && list.length === stored.length) return;
    if (next.length) store.put(next, key);
    else store.delete(key);
  };
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
  return next;
}

export function agentUrl(machine: string, pane: string, action: string) {
  return `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(pane)}/${action}`;
}

/** Sends an action. Returns the error, or undefined when it worked. */
export function act(
  machine: string,
  pane: string,
  action:
    | "prompt"
    | "keys"
    | "answer"
    | "focus"
    | "read"
    | "unread"
    | "close"
    | "cleanup"
    | "cancel-cleanup",
  body: object = {},
): Promise<string | undefined> {
  return post(agentUrl(machine, pane, action), body);
}

/** POSTs a JSON body. Returns the error, or undefined when it worked. */
export async function post(
  url: string,
  body: object,
): Promise<string | undefined> {
  try {
    await postJson(url, body);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** GETs the JSON reply. Throws with the server's error. */
async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  const reply = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  return reply;
}

/** POSTs a JSON body and returns the JSON reply. Throws with the server's error. */
export async function postJson<T>(
  url: string,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const reply = await res.json().catch(() => undefined);
  if (!res.ok)
    throw new AnswerError(
      reply?.error ?? `HTTP ${res.status}`,
      reply,
      res.status,
    );
  return reply;
}

/**
 * A failed request's error, with the server's whole answer. A failed stop
 * or rewind's answer can hold the text that the server took out of the
 * program's prompt box, and the prompt's text after a rewind.
 */
export class AnswerError extends Error {
  constructor(
    message: string,
    readonly reply: Record<string, unknown> | undefined,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The text as a sentence: with a period at its end, unless it has one. */
const sentence = (text: string) => text.replace(/\.?$/, ".");

/** A string field of an answer, which the page checks as it would any input. */
function stringField(
  reply: Record<string, unknown> | undefined,
  name: string,
): string | null {
  const value = reply?.[name];
  return typeof value === "string" ? value : null;
}

/** A file's content as a data URL. */
function dataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** The body of POST prompt. Each image is a data URL. */
export interface Prompt {
  text: string;
  images: string[];
  files: SentFile[];
}

export interface AgentPanel {
  /** The panel's element. The page puts it where it wants it. */
  node: HTMLElement;
  /**
   * Switches to an agent, or to none. Loads the agent's draft and clears the
   * rest. Both pages name the machine by its label, so they share drafts.
   */
  open(agent: { machine: string; pane: string } | null): void;
  /**
   * Shows the agent's Herdr status and the question it waits on: the
   * question form or the answer view while it is blocked, the prompt form
   * while it lives otherwise, and neither when it is gone (null). The
   * program, such as "claude", says what a stop does with queued prompts.
   * `queue` holds the prompts that a runner's agent queued, and is empty for
   * an agent of Herdr. Without a `terminal`, as for a runner's agent, the
   * panel offers no answer view and no keys field.
   */
  update(
    status: AgentStatus | null,
    question: PendingQuestion | RequestView | null,
    program: string | undefined,
    queue: QueuedPrompt[],
    terminal: boolean,
  ): void;
  /** Puts the focus in the question form or the keys field while the agent is blocked, else in the prompt box. */
  focus(): void;
  /**
   * Sends the prompt, as the Send button does. While the agent is blocked,
   * goes on to the next question or submits, or sends the typed keys.
   */
  send(): void;
  /**
   * Sends the prompt into the running turn of a runner's agent, where Send
   * queues it for the turn's end. An agent of Herdr takes it as Send.
   */
  steer(): void;
  /** Goes on to the question form's next question, or submits on the last. */
  answerQuestion(): void;
  /** Starts a new line in the prompt box, if it has the focus. */
  newline(): void;
  /** What the immediate-send commands do (IMMEDIATE_SEND in keys.ts): they turn the mode on, off, or to its other state. */
  immediateSend: Record<(typeof IMMEDIATE_SEND)[number]["name"], () => void>;
  /** Stops the agent's turn, as the Stop button does, or says why not. */
  stop(): void;
  /** Why a rewind must wait now, such as for a prompt on its way, or null. */
  rewindWait(): string | null;
  /**
   * Rewinds the agent to the prompt at byte offset `at` (POST rewind), and
   * for Claude restores the files when `files` is set. Send and Stop wait
   * meanwhile, as Send and Stop wait for each other. On success, the
   * prompt's text goes after the draft in the prompt box, then the text
   * that the program's box held, by the stop's rule, and the box takes the
   * focus. An error answer can hold both, and they go into the box too.
   * `images` are the prompt's images as data URLs, which join the draft's
   * images. Resolves with the error, if any, and whether the rewind
   * happened.
   */
  rewind(
    at: number,
    files: boolean,
    images: string[],
  ): Promise<{ error?: string; rewound: boolean }>;
  /**
   * Opens the prompt in $EDITOR on the server's machine, while the prompt
   * form shows. The box stays read-only until the editor exits, and then
   * takes the edited text. Returns whether the prompt form shows.
   */
  edit(): boolean;
  /**
   * Asks a model for a reply to the agent, from its summary, the end of its
   * conversation, and the prompt box's text, and inserts it at the cursor.
   */
  recommendReply(): void;
  /**
   * Lists the prompts sent before in the agent's folder, in the palette, as
   * a shell's C-r does. The picked one takes the place of the box's text.
   */
  searchPrompts(): void;
  /**
   * Lists the snippets in the palette. The picked one goes in at the cursor
   * of the prompt box, in place of selected text, with its first field
   * selected (snippets.ts).
   */
  insertSnippet(): void;
  /**
   * Asks for a name in the palette, and has the server make a snippet file
   * of that name, with the prompt box's text as its body, and open it in
   * $EDITOR on its machine.
   */
  newSnippet(): void;
  /** Inserts today's date at the cursor of the prompt box, as YYYY-MM-DD, in place of selected text. */
  insertDate(): void;
  /**
   * Moves the lines of the cursor or the selection in the prompt box in or
   * out (indent.ts). Returns PASS outside the box, so that TAB and S-TAB
   * move the focus in the panel's other fields.
   */
  shiftLines(direction: "in" | "out"): typeof PASS | undefined;
  /** Lists the words of the conversation that complete the word at the cursor in the prompt box. */
  completeWord(): void;
  /** Pushes the box's text onto the agent's stack of staged prompts and empties the box. */
  stagePrompt(): void;
  /**
   * Takes the newest staged prompt back into the box. Text in the box takes
   * its place on the stack.
   */
  popStagedPrompt(): void;
  /**
   * What the copilot commands do in the prompt box (COPILOT in keys.ts). A
   * command that needs a suggestion returns PASS when none shows, so its
   * key keeps its meaning in the box.
   */
  copilot: Record<
    (typeof COPILOT)[number]["name"],
    () => typeof PASS | undefined
  >;
  /** Sets the prompt box's height limits. */
  setHeight(height: PromptHeight): void;
}

/** What a stop or a rewind copies at its start, since it ends the turn. */
interface TurnCopy {
  /** The prompts that the panel sent during the turn (createTurn). */
  prompts: Prompt[];
  /** The last prompt that reached the agent: the newest prompt where no transcript says. */
  last: Prompt | null;
}

/**
 * The text editor of the prompt box, and of the conversation page's block
 * editor, so both edit alike: OverType's editor in the page's theme, with a
 * block cursor under emacs-selection (style.css), the completion of the
 * agent's commands, its files, and the conversation's words (completion.ts),
 * Copilot's suggestion (copilot.ts), the snippets and their fields
 * (snippets.ts), and the editing aids that WRITING's keys run (keys.ts).
 */
export interface TextEditor {
  editor: OverTypeInstance;
  box: HTMLTextAreaElement;
  /** The list of completions. The page puts it right above the box. */
  completion: Completion;
  /** Starts over for another text, such as another agent's draft: drops the lists, the suggestion, and the fields. */
  reset(): void;
  /** Sets the box's height to fit its text, within its limits. */
  fit(): void;
  /** Ends the editor: its listeners and OverType's hold on its element. */
  destroy(): void;
  /** Starts a new line, if the box has the focus. In a Markdown list, the next item. */
  newline(): void;
  /** Lists the snippets in the palette. The picked one goes in at the cursor, with its first field selected. */
  insertSnippet(): Promise<void>;
  /** Asks for a name, and has the server make a snippet file with the box's text and open it in $EDITOR. */
  newSnippet(): void;
  /** Inserts today's date at the cursor, as YYYY-MM-DD, in place of selected text. */
  insertDate(): void;
  /** Moves the lines of the cursor or the selection in or out (indent.ts). PASS outside the box. */
  shiftLines(direction: "in" | "out"): typeof PASS | undefined;
  /** Lists the words of the conversation that complete the word at the cursor. */
  completeWord(): void;
  /** What the copilot commands do (COPILOT in keys.ts). Without a suggestion, a command that needs one returns PASS. */
  copilotCommands: Record<
    (typeof COPILOT)[number]["name"],
    () => typeof PASS | undefined
  >;
}

export function createTextEditor(options: {
  /** The element that holds OverType's editor. */
  parent: HTMLElement;
  label: string;
  placeholder: string;
  /** The text's padding, by default the box's on every side. */
  padding?: string;
  /** Learns of each change, also of OverType's own edits, and once while the editor starts. */
  onChange?: (value: string) => void;
  /** The agent whose commands, files, and other conversations the completion offers. */
  agent: () => { machine: string; pane: string } | null;
  /** The entries whose newest prompts and replies supply the words and Copilot's context. */
  entries: () => readonly Entry[];
  /** config.yaml's completion section. */
  completion: () => CompletionSettings;
  /** The box's height limits, in pixels. It grows with its text from the lower to the upper one, and scrolls above it. By default one line high at least. */
  minHeight?: () => number;
  maxHeight: () => number;
  /** The button that accepts Copilot's suggestion on a touch screen. */
  acceptButton: HTMLButtonElement;
  /** Why the text cannot change now, such as while it is open in $EDITOR, or null. */
  refusal: () => string | null;
  /** Names what the box shows, such as the panel's agent: a snippet picked in the palette goes in only while it stays the same. */
  owner: () => string;
}): TextEditor {
  /** Draws Copilot's suggestion and the marks of a snippet's fields again, once they exist. */
  let drawLayers = () => {};
  OverType.setTheme(PAGE_THEME);
  const [editor] = new OverType(options.parent, {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: `${fontSize}px`,
    lineHeight: LINE_HEIGHT,
    padding: options.padding ?? `${padding}px ${padding + 2}px`,
    autoResize: true,
    placeholder: options.placeholder,
    // RET sends in the panel, so it does not continue a list. newline() does.
    smartLists: false,
    // OverType turns these off. The box keeps a plain textarea's.
    spellcheck: true,
    textareaProps: {
      "aria-label": options.label,
      autocorrect: "on",
      autocapitalize: "sentences",
    },
    onChange: (value) => options.onChange?.(value),
    // A redraw drops what the layers drew. The editor calls this while it starts too.
    onRender: () => drawLayers(),
  }) as [OverTypeInstance];
  // OverType binds C-b, C-i, C-k, C-[, C-], C-S-7, and C-S-8 to Markdown
  // edits and has no option to drop them. Without them, a text field's own
  // keys work, such as the GTK Emacs theme's C-b and C-k.
  editor.shortcuts.handleKeydown = () => false;
  // OverType hears keys on the document, and on TAB it indents the lines of
  // selected text. The page's indent and outdent do that (indent.ts), so no
  // TAB reaches it. Its type does not declare the method.
  const keys = editor as unknown as { handleKeydown(e: KeyboardEvent): void };
  const overtypeKeydown = keys.handleKeydown.bind(editor);
  keys.handleKeydown = (e) => {
    if (!e.defaultPrevented && e.key !== "Tab") overtypeKeydown(e);
  };
  const box = editor.textarea;
  /**
   * OverType takes the box's limits in pixels, so they follow the window.
   * Each call measures the text again.
   */
  function fit(): void {
    const min = options.minHeight?.() ?? fontSize * LINE_HEIGHT + 2 * padding;
    editor.reinit({
      minHeight: `${min}px`,
      maxHeight: `${options.maxHeight()}px`,
    });
  }
  const ended = new AbortController();
  addEventListener("resize", fit, { signal: ended.signal });
  // The box measures its text only while it shows, and a page can set a
  // text while it hides, as the conversation page does with a draft before
  // the agent's status arrives, and with the block editor's text before it
  // puts it in its block. So it measures again when it shows, which changes
  // its width from 0, and when a new width wraps the text anew.
  let width = 0;
  const resized = new ResizeObserver(([entry]) => {
    if (!entry || entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    fit();
  });
  resized.observe(editor.container);
  fit();
  /**
   * The texts of the other conversations' newest prompts and replies, as the
   * server orders them for the agent (words.ts), and when their load began.
   * reset() starts over for another agent.
   */
  let others: { at: number; texts: readonly string[] } = { at: 0, texts: [] };
  /**
   * Loads them when the box gets the focus or shows another agent with the
   * focus, unless the last load is newer than OTHERS_MS. The old ones stay
   * until the new ones arrive, which can take a while when the server reads
   * many transcripts.
   */
  function loadOthers(): void {
    const agent = options.agent();
    if (!agent || Date.now() - others.at < OTHERS_MS) return;
    const load = { at: Date.now(), texts: others.texts };
    others = load;
    getJson<OtherMessages>(agentUrl(agent.machine, agent.pane, "words")).then(
      ({ texts }) => {
        // Another agent's load has replaced this one by then, and drops it.
        load.texts = texts;
      },
      // Without them, the words come from the agent's own conversation.
      () => {},
    );
  }
  box.addEventListener("focus", loadOthers);
  // The fields hear of an edit before the completion does, so its list
  // sees a field's new end.
  const fields = createSnippetFields({
    box,
    preview: editor.preview,
    onMove: () => completion.update(),
  });
  const completion = createCompletion({
    box,
    commands: () => {
      const agent = options.agent();
      return agent && getJson(agentUrl(agent.machine, agent.pane, "commands"));
    },
    files: (folder) => {
      const agent = options.agent();
      return (
        agent &&
        getJson(
          agentUrl(agent.machine, agent.pane, "files") +
            (folder ? `?folder=${encodeURIComponent(folder)}` : ""),
        )
      );
    },
    messages: () =>
      recentMessages(options.entries(), options.completion().messages),
    others: () => others.texts,
    fields,
  });
  const copilot = createCopilot({
    box,
    preview: editor.preview,
    ask: async (draft, cursor, more, signal) => {
      const before = documentBefore(
        options.entries(),
        options.completion().messages,
        options.completion().copilotPrompt,
      );
      const body = { before, draft, after: DOCUMENT_AFTER, cursor, more };
      return (await postJson<{ texts: string[] }>("/api/copilot", body, signal))
        .texts;
    },
    on: () => options.completion().copilot,
    delay: () => options.completion().copilotIdleDelay,
    // The completion's list and a snippet's fields have the box's keys.
    busy: () => !completion.node.hidden || fields.active(),
    maxHeight: options.maxHeight,
    echo,
    mark: () => markInsertion(box),
    acceptButton: options.acceptButton,
  });
  const whileShown = (showed: boolean) => (showed ? undefined : PASS);
  drawLayers = () => {
    copilot.draw();
    fields.draw();
  };
  /**
   * The snippets, as the server read them from the folder next to
   * config.yaml. They load each time the box gets the focus, so TAB finds a
   * key at once.
   */
  let snippets: Snippet[] = [];
  const loadSnippets = async () => {
    snippets = (await getJson<{ snippets: Snippet[] }>("/api/snippets"))
      .snippets;
  };
  box.addEventListener("focus", () => void loadSnippets().catch(() => {}));
  // After the completion's list, which keeps TAB while it shows: TAB moves
  // on in a snippet's fields, or expands the snippet whose key is the text
  // before the cursor, back to a space. Else TAB stays with the page's
  // keys. Snippets with the same key show in the list.
  box.addEventListener("keydown", (e) => {
    fields.keydown(e);
    const modified = e.ctrlKey || e.altKey || e.metaKey || e.shiftKey;
    const cursor = box.selectionStart;
    const typing = cursor === box.selectionEnd && !box.readOnly;
    if (e.defaultPrevented || e.key !== "Tab" || modified || !typing) return;
    const key = keyBefore(box.value, cursor);
    const found = key ? snippets.filter((snippet) => snippet.key === key) : [];
    const [first] = found;
    if (!first) return;
    e.preventDefault();
    if (found.length === 1) fields.insert(first, cursor - key.length, cursor);
    else listSnippets(found, cursor - key.length, cursor);
  });

  /**
   * Lists snippets in the palette. The picked one takes the place of the
   * box's text from `start` to `end`. Resumed, the list shows all snippets
   * for the cursor then, since the text may have changed.
   */
  function listSnippets(list: Snippet[], start: number, end: number): void {
    const owner = options.owner();
    openPalette(
      list.map((snippet) => ({
        label: snippet.name,
        keys: snippet.key ?? undefined,
        detail: expand(snippet, 0).text.trim().split("\n")[0],
        match: `${snippet.name} ${snippet.key ?? ""}`,
        run: () => {
          if (options.owner() === owner && !options.refusal())
            fields.insert(snippet, start, end);
        },
      })),
      "Insert a snippet",
      { resume: () => void insertSnippet() },
    );
  }

  async function insertSnippet(): Promise<void> {
    const refusal = options.refusal();
    if (refusal) return echo(refusal, true);
    const owner = options.owner();
    try {
      await loadSnippets();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return echo(`Reading the snippets failed: ${why}`);
    }
    if (options.owner() !== owner) return;
    if (!snippets.length)
      return echo(
        "No snippets yet. They are files in the folder snippets next to config.yaml",
      );
    listSnippets(snippets, box.selectionStart, box.selectionEnd);
  }

  return {
    editor,
    box,
    completion,
    fit,
    destroy() {
      ended.abort();
      resized.disconnect();
      editor.destroy();
    },
    reset() {
      completion.reset();
      copilot.dismiss();
      fields.end();
      others = { at: 0, texts: [] };
      if (document.activeElement === box) loadOthers();
    },
    newline() {
      if (document.activeElement !== box) return;
      // In a Markdown list, OverType starts the next item, or ends the list
      // on an empty one. Its type does not declare the method.
      const lists = editor as unknown as {
        handleSmartListContinuation(): boolean;
      };
      if (lists.handleSmartListContinuation()) return;
      // insertText keeps the box's undo history, which setting the value
      // would lose. It also sends the input event that OverType redraws on.
      document.execCommand("insertText", false, "\n");
    },
    insertSnippet,
    newSnippet() {
      const text = box.value;
      openPalette([], "Name of the new snippet", {
        forTyped: (typed) => {
          const name = typed.trim();
          if (!name) return undefined;
          const problem = snippetNameProblem(name);
          return {
            label: `Make the snippet ${name}`,
            detail: problem ?? undefined,
            run: async () => {
              if (problem) return echo(problem);
              try {
                const { file, created } = await postJson<{
                  file: string;
                  created: boolean;
                }>("/api/snippets", { name, text });
                echo(
                  `${created ? "Made" : "The snippet exists:"} ${file}. It is open in the editor`,
                );
              } catch (err) {
                const why = err instanceof Error ? err.message : String(err);
                echo(`Making the snippet failed: ${why}`);
              }
            },
          };
        },
      });
    },
    insertDate() {
      const refusal = options.refusal();
      if (refusal) return echo(refusal, true);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      // insertText keeps the undo history and sends the input event that
      // OverType redraws on.
      box.focus();
      document.execCommand("insertText", false, date);
    },
    shiftLines(direction) {
      if (document.activeElement !== box || box.readOnly) return PASS;
      const { value, selectionStart, selectionEnd } = box;
      const shift = shiftLines(value, selectionStart, selectionEnd, direction);
      // insertText keeps the undo history and sends the input event that
      // OverType redraws on.
      box.setSelectionRange(shift.from, shift.to);
      document.execCommand("insertText", false, shift.text);
      box.setSelectionRange(shift.start, shift.end);
      return undefined;
    },
    completeWord() {
      if (!options.completion().list)
        echo("The word list is off in config.yaml's completion section");
      else completion.listWords();
      // The list takes the place of a suggestion.
      copilot.draw();
    },
    copilotCommands: {
      "copilot-accept-completion": () => whileShown(copilot.accept("all")),
      "copilot-accept-completion-by-word": () =>
        whileShown(copilot.accept("word")),
      "copilot-accept-completion-by-line": () =>
        whileShown(copilot.accept("line")),
      "copilot-next-completion": () => whileShown(copilot.cycle(1)),
      "copilot-previous-completion": () => whileShown(copilot.cycle(-1)),
      "copilot-complete": () => void copilot.complete(),
      "copilot-mode": () => void copilot.toggle(),
      "copilot-restart": () => {
        copilot.dismiss();
        void post("/api/copilot/restart", {}).then((error) =>
          echo(
            error
              ? `Copilot: ${error}`
              : "Stopped Copilot's language server. The next suggestion starts it again",
          ),
        );
      },
    },
  };
}

export function createAgentPanel(options: {
  /** Shows a failed send whose agent the panel no longer shows. */
  notice: (text: string) => void;
  /**
   * Learns of each prompt as it sets off, with its text trimmed, and the
   * promise of its error. The prompt is the object that a stop's or a
   * rewind's copy of the turn holds (fromTranscript).
   */
  onPrompt?: (prompt: Prompt, error: Promise<string | undefined>) => void;
  /**
   * Learns of the prompts of onPrompt that left a runner's queue for the
   * box, by a take-out or a stop, so that no transcript will record them.
   */
  onTakenBack?: (prompts: Prompt[]) => void;
  /**
   * What the transcript says after a stop or a rewind (stopText): which of
   * the turn's prompts it has not recorded, and the newest prompt, given the
   * last prompt that the panel sent. The conversation page reads them from
   * its transcript. Without it, the panel takes the turn's prompts as they
   * are, and its last sent prompt as the newest.
   */
  fromTranscript?: (
    turn: Prompt[],
    last: Prompt | null,
  ) => { unrecorded: Prompt[]; newest: Prompt | null };
  /** The prompt box's height limits: config.yaml's prompt-min-height and prompt-max-height. */
  height: PromptHeight;
  /** config.yaml's completion section. */
  completion: () => CompletionSettings;
  /**
   * The entries of the agent's conversation that the page loaded, whose
   * newest prompts and replies supply the words of the completion. Without
   * it, the panel loads the newest page of the conversation each time the
   * prompt box gets the focus.
   */
  entries?: () => readonly Entry[];
  /** Shows the button for recommendReply() above Send. */
  recommendButton?: boolean;
  /**
   * Opens the dashboard's list of the agent's conversations in place of
   * sending /resume alone (openResume in resume.ts). Returns false for a
   * program without one, which then gets /resume as typed.
   */
  resume: (
    machine: string,
    pane: string,
    program: string | undefined,
  ) => boolean;
}): AgentPanel {
  const node = document.createElement("div");
  node.className = "agent-panel";
  // Static markup only: nothing from an agent goes in here.
  node.innerHTML = `
    <div class="answer" hidden>
      <div class="panel-row">
        <span class="muted answer-note"></span>
        <button type="button" class="reload">Reload screen</button>
        <button type="button" class="show-question">Show question</button>
      </div>
      <pre class="answer-screen"></pre>
      <div class="panel-row key-buttons">
        <button type="button" data-key="enter">Enter</button>
        <button type="button" data-key="esc">Esc</button>
        <button type="button" data-key="y">y</button>
        <button type="button" data-key="n">n</button>
        <button type="button" data-key="1">1</button>
        <button type="button" data-key="2">2</button>
        <button type="button" data-key="3">3</button>
        <button type="button" data-key="4">4</button>
        <button type="button" data-key="up">Up</button>
        <button type="button" data-key="down">Down</button>
      </div>
      <form class="panel-row keys-form">
        <input autocomplete="off" aria-label="Keys" placeholder="Other keys, such as tab or ctrl+c" />
        <button type="submit">Send keys</button>
      </form>
    </div>
    <form class="prompt-form" hidden>
      <div class="prompt-images"></div>
      <div class="prompt-box">
        <div class="prompt-editor"></div>
        ${options.recommendButton ? `<button type="button" class="icon recommend" title="${RECOMMEND}" aria-label="${RECOMMEND}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.spark}</svg></button>` : ""}
        <div class="prompt-buttons">
          <button type="button" class="icon accept" title="Accept the suggestion" aria-label="Accept the suggestion" hidden><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.accept}</svg></button>
          <button type="button" class="icon attach" title="Attach files" aria-label="Attach files"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.paperclip}</svg></button>
          <input type="file" class="attach-input" multiple hidden />
          <button type="button" class="icon stop" title="Stop the agent's turn" aria-label="Stop the agent's turn" hidden><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.stop}</svg></button>
          <button type="submit" class="icon send" title="Send" aria-label="Send"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.send}</svg></button>
        </div>
      </div>
      <ul class="queue" aria-label="Queued prompts" hidden></ul>
      <p class="staged muted" hidden></p>
    </form>
    <p class="result" role="status"></p>
    <p class="toast sent-notice" role="status"></p>`;
  const part = <T extends HTMLElement>(selector: string) =>
    node.querySelector(selector) as T;
  const answer = part("div.answer");
  const screen = part("pre.answer-screen");
  const keysForm = part<HTMLFormElement>("form.keys-form");
  const keysInput = part<HTMLInputElement>("form.keys-form input");
  const promptForm = part<HTMLFormElement>("form.prompt-form");
  const sendButton = part<HTMLButtonElement>("button.send");
  const recommendButton =
    node.querySelector<HTMLButtonElement>("button.recommend");
  const attachmentRow = part("div.prompt-images");
  const attachButton = part<HTMLButtonElement>("button.attach");
  const fileInput = part<HTMLInputElement>("input.attach-input");
  const stopButton = part<HTMLButtonElement>("button.stop");
  const stagedNote = part("p.staged");
  const queueList = part("ul.queue");
  const result = part("p.result");
  const sentNotice = part("p.sent-notice");
  let sentNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  function showSent(text: string, clearAfter = false): void {
    clearTimeout(sentNoticeTimer);
    sentNotice.textContent = text;
    if (clearAfter)
      sentNoticeTimer = setTimeout(() => {
        sentNotice.textContent = "";
      }, 2500);
  }
  const showQuestion = part<HTMLButtonElement>("button.show-question");
  const answerNote = part("span.answer-note");
  const questionForm = createQuestionForm({
    submit: (answers) => void sendAnswer({ answers }),
    chat: () => void sendAnswer({ chat: true }),
    showTerminal: () => {
      terminal = true;
      openTerminal();
    },
    say: (text) => {
      result.textContent = text;
    },
  });
  answer.before(questionForm.node);

  /** The agent the panel shows, with its last Herdr state and program. */
  let agent: {
    machine: string;
    pane: string;
    status: AgentStatus | null;
    program: string | undefined;
    /** The agent has a terminal to show (AgentView.terminal). */
    terminal: boolean;
  } | null = null;
  /** The question that the blocked agent waits on. */
  let asked: PendingQuestion | RequestView | null = null;
  /** Robert chose the terminal over the question form, or the answer did not take. */
  let terminal = false;
  /** Robert took the terminal that a slow or failed stop offered. It shows while the agent works. */
  let stopTerminal = false;
  /** The call ID of the question whose form hid while it had the focus. */
  let refocus: string | null = null;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The box shows a draft that open() loaded. Its next focus selects it, so typing replaces it. */
  let selectDraft = false;
  /** The draft attachments of the agent that the panel shows, as stored. */
  let attachments: Attachment[] = [];
  /** The attachments that show above the box, in the order of their placeholders. */
  let shown: Attachment[] = [];
  /** Files that a paste, a drop, or an upload is still reading or storing. A send waits for them. */
  let reading: Promise<unknown> = Promise.resolve();
  /**
   * The highest number that a paste gave out since open(). The file of a
   * paste still on its way is in no list yet, and its placeholder may be
   * gone, as after an undo.
   */
  let given = 0;
  /** Agents with a prompt on its way. A prompt runs code, so their Send button waits until it arrives. */
  const sending = new Set<string>();
  /**
   * Agents whose stop waits for Herdr's state to change, with the timer that
   * gives up. Their Stop button spins and sends no second Esc meanwhile.
   */
  const stopping = new Map<string, ReturnType<typeof setTimeout>>();
  /** Agents whose rewind runs. Send and Stop wait meanwhile. */
  const rewinding = new Set<string>();
  /**
   * By agent: the ID and time of a prompt whose send got no answer, and its
   * text. It may have reached the runner, so a send of the same text goes
   * under them again, and the runner runs it once. A refusal ran nothing,
   * and any change of the box makes the next send a new prompt: both drop it.
   * lessismore: kept in the page alone, so a reload sends anew. Revisit when
   * a reload after a lost answer sends a prompt twice.
   */
  const retries = new Map<string, { typed: string; id: string; at: number }>();
  /**
   * The newest prompts that the panel sent to runners, by their IDs, with
   * their images and files, which a runner's queue holds only as paths on
   * its machine. A stop or a take-out puts such a prompt back into the box.
   * lessismore: a queued prompt older than the newest SENT_KEPT sends comes
   * back without its images. Revisit when a queue holds that many prompts.
   */
  const sentById = new Map<string, Prompt>();
  const SENT_KEPT = 20;
  /** The send that runs now steers (steer). */
  let steering = false;
  /** The prompts that the runner's agent queued, as the last update named them. */
  let queue: QueuedPrompt[] = [];
  /** The prompts the panel sent to its agent during its turn (see createTurn). */
  const turn = createTurn();
  /** The last prompt that reached the agent, the newest prompt where no transcript says. */
  let lastSent: Prompt | null = null;
  /** Text that a stop or a rewind moved while the prompt was open in the editor. It goes after the editor's text. */
  let movedWhileEditing = "";
  /** Counts screen reads. Over SSH their replies can arrive out of order. */
  let screenReads = 0;
  let height = options.height;
  /** The agent whose prompt is open in the editor. Its box is read-only meanwhile. */
  let editing: string | null = null;
  /** A recommended reply is on its way. */
  let recommending = false;

  const agentKey = () => (agent ? `${agent.machine}/${agent.pane}` : "");

  /** The prompt box's padding on the right, clear of the buttons: Send and the paperclip, and Stop between them while it shows. */
  const paddingFor = (stop: boolean) =>
    `${padding}px ${(touch ? 56 : 34) + (touch ? 48 : 26) * (stop ? 2 : 1)}px ${padding}px ${padding + 2}px`;
  /** The newest page of the agent's conversation, on the overview, which loads none of its own. */
  let pageEntries: readonly Entry[] = [];
  /** The load of that page. Another agent's ends it, so stepping with M-n leaves no reads behind. */
  let pageLoad = new AbortController();
  const text = createTextEditor({
    parent: part("div.prompt-editor"),
    label: "Prompt",
    placeholder: "Prompt for this agent.",
    padding: paddingFor(false),
    // Also learns of OverType's own edits, such as a continued list.
    onChange: (value) => {
      if (agent) saveDraft(agentKey(), value);
      // Only a Send of the unchanged box tries the lost send again.
      if (agent && retries.get(agentKey())?.typed !== value)
        retries.delete(agentKey());
      // The editor calls this once while it starts, before promptBox is set.
      showAttachments(value);
    },
    agent: () => agent,
    entries: () => options.entries?.() ?? pageEntries,
    completion: options.completion,
    // The lines of prompt-min-height, or the two buttons on top of each
    // other, 6 px from the box's edges and 4 px apart (style.css).
    minHeight: () =>
      Math.max(
        height.min * fontSize * LINE_HEIGHT + 2 * padding,
        recommendButton ? 2 * (touch ? 44 : 22) + 4 + 2 * 6 : 0,
      ),
    maxHeight: () => (innerHeight * height.max) / 100,
    acceptButton: part<HTMLButtonElement>("button.accept"),
    refusal: () =>
      promptForm.hidden
        ? "The agent takes no prompt now"
        : editing === agentKey()
          ? EDITING
          : null,
    owner: agentKey,
  });
  const { editor, box: promptBox } = text;
  part("div.prompt-box").before(text.completion.node);
  // A click places the caret after this, so only a focus by key or by the
  // page selects the draft.
  promptBox.addEventListener("focus", () => {
    if (selectDraft) promptBox.select();
    selectDraft = false;
  });
  // A page in another tab changed a draft. The box follows its agent's, so a
  // prompt sent in the other tab leaves no copy here to send again. The
  // event never reaches the tab that wrote the draft. The images follow
  // likewise.
  window.addEventListener("storage", (e) => {
    if (agent && e.key === draftItem(agentKey()))
      editor.setValue(e.newValue ?? "");
    if (agent && e.key === stagedItem(agentKey())) showStaged();
    if (e.key === IMMEDIATE_SEND_MODE) showImmediateSend();
  });
  const attachmentsChannel = new BroadcastChannel(ATTACHMENTS_CHANNEL);
  attachmentsChannel.addEventListener("message", (e) => {
    if (agent && e.data === agentKey()) void updateAttachments(agentKey());
  });
  /**
   * Loads that page, each time the prompt box gets the focus or shows
   * another agent with the focus, as on M-n.
   */
  function loadPage(): void {
    pageLoad.abort();
    if (options.entries || !agent) return;
    const load = new AbortController();
    pageLoad = load;
    getJson<OlderPage>(
      agentUrl(agent.machine, agent.pane, "conversation"),
      load.signal,
    ).then(
      (page) => {
        if (!load.signal.aborted) pageEntries = page.entries;
      },
      // Without a transcript, the words come from the draft alone.
      () => {},
    );
  }
  promptBox.addEventListener("focus", loadPage);
  // The page's keys send on RET. With immediate-send off, RET types a new
  // line instead: the box keeps the key from the page's keys.
  promptBox.addEventListener("keydown", (e) => {
    if (keyName(e, true) === "RET" && !immediateSend()) e.stopPropagation();
  });
  const sendTitle = () =>
    immediateSend() ? "Send (RET)" : "Send (RET starts a new line)";
  /**
   * The Send button is filled while RET presses it, and only an outline
   * while immediate-send is off (style.css). Its title says what RET does.
   */
  function showImmediateSend(): void {
    sendButton.classList.toggle("outline", !immediateSend());
    if (!sendButton.classList.contains("sent")) sendButton.title = sendTitle();
  }
  showImmediateSend();
  function setImmediateSend(on: boolean): void {
    try {
      localStorage.setItem(IMMEDIATE_SEND_MODE, on ? "on" : "off");
    } catch {
      echo("immediate-send needs the browser's storage");
      return;
    }
    showImmediateSend();
    echo(
      on
        ? "immediate-send is on: RET sends the prompt"
        : "immediate-send is off: RET starts a new line",
    );
  }

  // A file pasted, dropped, or uploaded goes in as a placeholder at the
  // cursor, and waits in the draft's attachments under the placeholder's
  // number. Text pastes and drops as before. OverType's own fileUpload
  // option would put Markdown links in.
  function takeFiles(files: File[]): void {
    const key = agentKey();
    // A number that no stored attachment and no placeholder has yet.
    const first =
      Math.max(
        given,
        ...attachments.map((a) => a.n),
        ...placeholderNumbers(promptBox.value),
      ) + 1;
    const marks = files.map(
      (file, i): Mark => ({
        kind: IMAGE_TYPES.has(file.type) ? "Image" : "File",
        n: first + i,
      }),
    );
    given = first + files.length - 1;
    insertPlaceholders(marks);
    // A failed read or store takes the placeholders out again, so that no
    // later send posts them as text. Neither step rejects, so a send can
    // always wait for them.
    const read = Promise.all(files.map(dataUrl))
      .then(
        (urls) =>
          updateAttachments(key, (list) => [
            ...list,
            ...marks.map(({ kind, n }, i) => ({
              n,
              url: urls[i] ?? "",
              ...(kind === "File" && { name: files[i]?.name ?? "file" }),
            })),
          ]),
        (err) => {
          if (agentKey() === key)
            result.textContent = `Could not read the file: ${err}`;
          return false;
        },
      )
      .then((stored) => {
        if (stored) return;
        const drop = (text: string) =>
          marks.reduce((done, { n }) => withoutPlaceholder(done, n), text);
        if (agentKey() === key) editor.setValue(drop(promptBox.value));
        else saveDraft(key, drop(loadDraft(key)));
      });
    reading = Promise.all([reading, read]);
  }
  const take = (e: Event, data: DataTransfer | null) => {
    const files = [...(data?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    takeFiles(files);
  };
  promptBox.addEventListener("paste", (e) => take(e, e.clipboardData));
  promptBox.addEventListener("drop", (e) => take(e, e.dataTransfer));
  // By the HTML spec, a text field takes only dragged text by itself, though
  // Chrome takes files too. A browser may hide the type of a dragged file
  // until the drop, so the box takes any file.
  promptBox.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
  // The paperclip button picks files, as on a phone, where nothing pastes
  // or drops a file.
  attachButton.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    takeFiles([...(fileInput.files ?? [])]);
    // So that the same file can come again.
    fileInput.value = "";
  });

  /**
   * Types the placeholders at the cursor, apart from the words around them,
   * and a space after them to go on typing, as Claude Code and Codex do. On
   * a touch screen the box takes no focus, which would bring up the
   * keyboard, so undo cannot take the placeholders back there.
   */
  function insertPlaceholders(marks: Mark[]): void {
    const { value, selectionStart: start, selectionEnd: end } = promptBox;
    const before = start > 0 && /\S/.test(value[start - 1] ?? "") ? " " : "";
    const after = /\s/.test(value[end] ?? "") ? "" : " ";
    const text = `${before}${marks.map(placeholder).join(" ")}${after}`;
    if (touch) {
      editor.setValue(value.slice(0, start) + text + value.slice(end));
      return;
    }
    // A drop or the button can come while the box has no focus, and its
    // first focus would select a loaded draft, which the text would replace.
    selectDraft = false;
    promptBox.focus();
    promptBox.setSelectionRange(start, end);
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on.
    document.execCommand("insertText", false, text);
  }

  /**
   * Changes the stored attachments of an agent's prompt and tells the other tabs.
   * Without a change, it only loads them. Shows them while the panel shows
   * the agent. Resolves with whether it worked.
   */
  async function updateAttachments(
    key: string,
    change?: (list: Attachment[]) => Attachment[],
  ): Promise<boolean> {
    try {
      const list = await changeAttachments(key, change ?? ((list) => list));
      if (change) attachmentsChannel.postMessage(key);
      if (agentKey() === key) {
        attachments = list;
        showAttachments(promptBox.value);
      }
      return true;
    } catch (err) {
      if (agentKey() === key)
        result.textContent = `Could not read or store the files: ${err}`;
      return false;
    }
  }

  /**
   * Shows the stored attachments that the box's text names in its
   * placeholders, in their order: an image as a thumbnail, another file by
   * its name. It redraws only when they change, so typing does not decode
   * the images again.
   */
  function showAttachments(text: string): void {
    const byNumber = new Map(attachments.map((a) => [a.n, a]));
    const next = [...new Set(placeholderNumbers(text))].flatMap(
      (n) => byNumber.get(n) ?? [],
    );
    if (next.length === shown.length && next.every((x, i) => x === shown[i]))
      return;
    shown = next;
    attachmentRow.replaceChildren(
      ...next.map(({ n, url, name }) => {
        const item = document.createElement("span");
        item.className = "prompt-image";
        item.innerHTML = iconButton("close", `Remove #${n}`, `data-n="${n}"`);
        const label = document.createElement("span");
        label.className = "number";
        label.textContent = `#${n}`;
        if (name === undefined) {
          const img = document.createElement("img");
          img.src = url;
          img.alt = img.title = placeholder({ kind: "Image", n });
          item.prepend(img, label);
        } else {
          // Text only: a file's name comes from the file.
          const file = document.createElement("span");
          file.className = "file";
          file.textContent = name;
          file.title = name;
          item.prepend(file, label);
        }
        return item;
      }),
    );
  }
  // A thumbnail's button takes its placeholders out of the text. It edits
  // as the keys do, so undo brings them back, and typing goes on in the
  // box. On a touch screen, the box's focus would bring up the keyboard.
  attachmentRow.addEventListener("click", (e) => {
    const button = (e.target as Element).closest<HTMLElement>("button");
    if (!button) return;
    const text = withoutPlaceholder(promptBox.value, Number(button.dataset.n));
    if (touch) return editor.setValue(text);
    selectDraft = false;
    promptBox.focus();
    promptBox.select();
    // As in insertPlaceholders. An empty text inserts nothing, so it deletes.
    if (text) document.execCommand("insertText", false, text);
    else document.execCommand("delete");
  });

  async function loadScreen(): Promise<void> {
    if (!agent?.terminal) return;
    const read = ++screenReads;
    const key = agentKey();
    const { machine, pane } = agent;
    let text: string;
    try {
      const res = await fetch(agentUrl(machine, pane, "screen?source=visible"));
      const reply = await res.json();
      text = res.ok ? reply.text : `Could not read the screen: ${reply.error}`;
    } catch (err) {
      text = `Could not read the screen: ${err}`;
    }
    // The screen comes with colors. renderAnsi puts in text, never HTML.
    if (read === screenReads && agentKey() === key) renderAnsi(screen, text);
  }

  /** Shows a send's result, if the panel still shows its agent. Else a failure goes to the page's notice. */
  function showResult(
    key: string,
    pane: string,
    error: string | undefined,
    sent: string,
  ): void {
    if (agentKey() === key) {
      result.textContent = error ?? "";
      showSent(error ? "" : sent, !!sent && !error);
    } else if (error) options.notice(`Sending to ${pane} failed: ${error}`);
  }

  async function sendKeys(keys: string[]): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    const { machine, pane } = agent;
    const error = await act(machine, pane, "keys", { keys });
    showResult(key, pane, error, `Sent ${keys.join(" ")}.`);
    // Give the agent a moment to redraw before reading its screen again.
    if (agentKey() === key) setTimeout(loadScreen, 500);
  }

  part("button.reload").addEventListener("click", loadScreen);
  showQuestion.addEventListener("click", () => {
    terminal = false;
    showViews();
    questionForm.focus();
  });

  /**
   * Shows the question form, or the answer view, while the agent is
   * blocked. The answer view shows the terminal also while the agent works,
   * once Robert took the terminal that a slow or failed stop offered.
   */
  function showViews(): void {
    const form = asked !== null && !terminal;
    const blocked = agent?.status === "blocked";
    const working = agent?.status === "working";
    questionForm.node.hidden = !form;
    answer.hidden =
      form || !agent?.terminal || !(blocked || (stopTerminal && working));
    answerNote.textContent = blocked
      ? "The agent waits for an answer."
      : "The agent works.";
    showQuestion.hidden = asked === null;
  }

  function openTerminal(): void {
    showViews();
    keysInput.focus();
    void loadScreen();
  }

  /**
   * Shows the Stop button while the agent works. It spins while its stop
   * waits. Stop, Send, and a rewind wait for each other, so the copy of the
   * turn that a stop or a rewind takes holds every prompt that reached the
   * agent, and no prompt lands in the program's rewind menu.
   */
  function showStop(): void {
    const shows = agent?.status === "working";
    const waits = stopping.has(agentKey());
    const sends = sending.has(agentKey());
    const rewinds = rewinding.has(agentKey());
    // The text keeps clear of the button.
    if (stopButton.hidden === shows)
      editor.reinit({ padding: paddingFor(shows) });
    // The browser takes the focus off a button that hides or is disabled,
    // and the keys would go to the list, where letters are commands. Not on
    // a touch screen, where the focus brings up the keyboard.
    const leaves = !shows || waits || sends || rewinds;
    if (leaves && document.activeElement === stopButton && !touch)
      promptBox.focus();
    stopButton.hidden = !shows;
    sendButton.disabled = sends || waits || rewinds;
    stopButton.disabled = waits || sends || rewinds;
    stopButton.classList.toggle("waiting", waits);
    const label = waits ? "Stopping…" : "Stop the agent's turn";
    stopButton.title = label;
    stopButton.setAttribute("aria-label", label);
    part("button.stop svg").innerHTML = waits ? ICONS.refresh : ICONS.stop;
  }

  function endStop(key: string): void {
    clearTimeout(stopping.get(key));
    stopping.delete(key);
    showStop();
  }

  /**
   * Puts text after an agent's draft, also when the panel shows another
   * agent. While the prompt is open in the editor, the text waits for it.
   */
  function putText(key: string, text: string): void {
    if (editing === key) {
      movedWhileEditing = addText(movedWhileEditing, text);
      return;
    }
    const next = addText(loadDraft(key), text);
    saveDraft(key, next);
    if (agentKey() === key) editor.setValue(next);
  }

  /**
   * Stops the agent's turn: the server sends one Esc and waits for the
   * agent to stop working. It then answers the text of the program's prompt
   * box, which it emptied, and that text comes into this box. The button
   * spins until Herdr's state changes, or for WAIT_MS at most, and then the
   * result line offers the terminal.
   */
  async function stopTurn(): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    if (stopping.has(key)) return;
    if (sending.has(key)) {
      result.textContent = "A prompt is on its way. Stop once it arrives.";
      return;
    }
    if (rewinding.has(key)) {
      result.textContent = "A rewind runs. It stops the agent itself.";
      return;
    }
    if (agent.status !== "working") {
      result.textContent =
        "The agent does not work, so there is no turn to stop.";
      return;
    }
    const { machine, pane, program } = agent;
    // The stop ends the turn, and the turn's prompts with it.
    const copy = copyTurn();
    // Claude starts the prompts queued during the turn right after a stop,
    // so it may work on although the stop took.
    const queued =
      program === "claude" && copy.prompts.length
        ? " It may be running the prompts that you sent during the turn."
        : "";
    let late = false;
    const timer = setTimeout(() => {
      endStop(key);
      late = true;
      if (agentKey() !== key || agent?.status !== "working") return;
      result.replaceChildren(
        `The agent still works ${WAIT_MS / 1000} s after Stop.${queued} `,
        terminalButton(),
      );
    }, WAIT_MS);
    stopping.set(key, timer);
    showStop();
    result.textContent = "Stopping…";
    let reply: Record<string, unknown> | undefined;
    let error: string | undefined;
    try {
      reply = await postJson(agentUrl(machine, pane, "stop"), {
        id: crypto.randomUUID(),
        at: Date.now(),
      });
    } catch (err) {
      if (stopping.get(key) === timer) endStop(key);
      error = err instanceof Error ? err.message : String(err);
      if (err instanceof AnswerError) reply = err.reply;
    }
    // A runner's agent answers the prompts that its queue held. Of an agent
    // of Herdr, also an error answer holds the text that the server took
    // out of the program's box.
    const runner = Array.isArray(reply?.prompts);
    const moved = runner
      ? queuedPrompt(reply?.prompts as unknown[])
      : boxText(stringField(reply, "box"), copy);
    if (moved) await putPrompt(key, moved);
    const kept = moved ? " The text of its prompt box is in this box now." : "";
    if (error === undefined) {
      if (!late && agentKey() === key)
        result.textContent = runner
          ? `Stopped.${moved ? " The queued prompts are in this box now." : ""}`
          : stopMessage(program, copy.prompts, moved !== null);
    } else if (agentKey() !== key) {
      options.notice(`Stopping ${pane} failed: ${sentence(error)}${kept}`);
    } else {
      // Such as the agent that still works 10 s after the Esc. For Claude,
      // the server's message says that it may run the turn's prompts.
      result.replaceChildren(
        `Stop failed: ${sentence(error)}${kept} `,
        terminalButton(),
      );
    }
  }

  /**
   * The prompts that a runner's queue held, as one prompt for the box, or
   * null for none. A prompt that this panel sent keeps its images and files.
   */
  function queuedPrompt(list: unknown[]): Prompt | null {
    const own: Prompt[] = [];
    const prompts = list.flatMap((item): Prompt[] => {
      const { id, text } = (item ?? {}) as Partial<QueuedPrompt>;
      if (typeof text !== "string") return [];
      const sent = typeof id === "string" ? sentById.get(id) : undefined;
      if (sent) own.push(sent);
      return [sent ?? { text, images: [], files: [] }];
    });
    if (own.length) options.onTakenBack?.(own);
    return prompts.length ? joinPrompts(prompts) : null;
  }

  /** Takes a prompt out of the runner's queue, into the box. */
  async function takeOut(queued: QueuedPrompt): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    const { machine, pane } = agent;
    const error = await post(agentUrl(machine, pane, "dequeue"), {
      prompt: queued.id,
    });
    if (error) {
      result.textContent = `Taking the prompt out failed: ${sentence(error)}`;
      return;
    }
    const back = queuedPrompt([queued]);
    if (back) await putPrompt(key, back);
    if (agentKey() === key)
      result.textContent = "The prompt left the queue. It is in this box now.";
  }

  /** Shows the runner's queue below the box, each prompt with its take-out button. */
  function showQueue(next: QueuedPrompt[]): void {
    const same = (a: QueuedPrompt, b: QueuedPrompt | undefined) =>
      a.id === b?.id && a.held === b.held;
    if (next.length === queue.length && next.every((p, i) => same(p, queue[i])))
      return;
    queue = next;
    queueList.hidden = queue.length === 0;
    queueList.replaceChildren(
      ...queue.map((queued) => {
        const item = document.createElement("li");
        const text = document.createElement("span");
        text.className = "queued-text";
        // A held prompt waits for no turn: an earlier runner queued it.
        text.textContent = `${queued.held ? "Held: " : "Queued: "}${queued.text || "(images)"}`;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Take out";
        button.title = "Take the prompt out of the queue, into the prompt box";
        button.addEventListener("click", () => void takeOut(queued));
        item.append(text, button);
        return item;
      }),
    );
  }

  function rewindWait(): string | null {
    const key = agentKey();
    if (sending.has(key))
      return "A prompt is on its way. Rewind once it arrives.";
    if (stopping.has(key)) return "A stop runs. Rewind once it ends.";
    if (rewinding.has(key)) return "A rewind runs already.";
    return null;
  }

  async function rewind(
    at: number,
    files: boolean,
    images: string[],
  ): Promise<{ error?: string; rewound: boolean }> {
    if (!agent) return { error: "The agent is gone", rewound: false };
    const wait = rewindWait();
    if (wait) return { error: wait, rewound: false };
    const key = agentKey();
    const { machine, pane } = agent;
    // A rewind of a working agent stops it first, which ends the turn.
    const copy = copyTurn();
    rewinding.add(key);
    showStop();
    let reply: Record<string, unknown> | undefined;
    let error: string | undefined;
    try {
      reply = await postJson(agentUrl(machine, pane, "rewind"), { at, files });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      if (err instanceof AnswerError) reply = err.reply;
    } finally {
      rewinding.delete(key);
      showStop();
    }
    // An error answer holds the prompt's text once the rewind happened, and
    // the box's text once the server took it out of the program's box.
    const text = stringField(reply, "text");
    // Claude Code and Codex record each image as a mark in the text, in the
    // images' order, so the marks become the draft's placeholders.
    if (text !== null) await putPrompt(key, { text, images, files: [] });
    const left = boxText(stringField(reply, "box"), copy);
    if (left) await putPrompt(key, left);
    if ((text !== null || left) && agentKey() === key) {
      selectDraft = false;
      promptBox.focus();
      promptBox.setSelectionRange(
        promptBox.value.length,
        promptBox.value.length,
      );
    }
    return { error, rewound: text !== null };
  }

  const copyTurn = (): TurnCopy => ({
    prompts: turn.prompts(),
    last: lastSent,
  });

  /** The full content of the program's box after a stop or a rewind (stopText), or null when it was empty. */
  function boxText(box: string | null, copy: TurnCopy): Prompt | null {
    const found = options.fromTranscript?.(copy.prompts, copy.last) ?? {
      unrecorded: copy.prompts,
      newest: copy.last,
    };
    return stopText(box, found.unrecorded, found.newest);
  }

  /**
   * Puts a prompt after an agent's draft: its text, with its images under
   * numbers above the draft's, in one change of the stored images
   * (numberImages).
   */
  async function putPrompt(key: string, prompt: Prompt): Promise<void> {
    const { text, images, files } = prompt;
    let back = numberAttachments(text, images, files, 1);
    if (back.attachments.length)
      await updateAttachments(key, (list) => {
        const first =
          Math.max(
            agentKey() === key ? given : 0,
            ...list.map((a) => a.n),
            ...placeholderNumbers(loadDraft(key)),
          ) + 1;
        back = numberAttachments(text, images, files, first);
        return [...list, ...back.attachments];
      });
    if (agentKey() === key)
      given = Math.max(given, ...back.attachments.map((a) => a.n));
    if (back.text.trim()) putText(key, back.text);
  }

  /** The "Show terminal" button, or nothing for an agent without a terminal. */
  function terminalButton(): HTMLButtonElement | string {
    if (!agent?.terminal) return "";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Show terminal";
    button.addEventListener("click", () => {
      stopTerminal = true;
      openTerminal();
    });
    return button;
  }

  stopButton.addEventListener("click", () => void stopTurn());

  /**
   * Sends the answers, or the pick of "Chat about this". When the agent
   * still waits on the same question a while later, its dialog did not take
   * the keys, so the panel shows the terminal and says why.
   */
  async function sendAnswer(
    body: { answers: Answer[] } | { chat: true },
  ): Promise<void> {
    if (!agent || !asked) return;
    const key = agentKey();
    const { machine, pane } = agent;
    const { callId } = asked;
    // A runner takes the answer, or refuses it, and has no terminal.
    const fallback = !("kind" in asked);
    questionForm.setSent(true);
    result.textContent = "";
    showSent("Sending the answer…");
    const error = await act(machine, pane, "answer", { callId, ...body });
    if (error && agentKey() === key) questionForm.setSent(false);
    showResult(key, pane, error, "Sent the answer.");
    if (error || !fallback) return;
    clearTimeout(answerTimer);
    answerTimer = setTimeout(() => {
      if (agentKey() !== key || asked?.callId !== callId) return;
      terminal = true;
      showViews();
      void loadScreen();
      result.textContent = `The agent still waits on this question ${WAIT_MS / 1000} s after the answer, so its dialog may not have taken the keys. Answer it here in the terminal.`;
    }, WAIT_MS);
  }
  part("div.key-buttons").addEventListener("click", (e) => {
    const key = (e.target as HTMLElement).closest<HTMLElement>("button")
      ?.dataset.key;
    if (key) sendKeys([key]);
  });
  keysForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const keys = keysInput.value.trim().split(/\s+/).filter(Boolean);
    if (!keys.length) return;
    keysInput.value = "";
    sendKeys(keys);
  });

  async function editPrompt(pane: string): Promise<void> {
    const key = agentKey();
    editing = key;
    promptBox.readOnly = true;
    echo(EDITING, true);
    let reply: { text?: string; error?: string };
    try {
      reply = await postJson("/api/edit", { text: promptBox.value });
    } catch (err) {
      reply = { error: err instanceof Error ? err.message : String(err) };
    }
    editing = null;
    echo("");
    if (reply.text !== undefined) {
      saveDraft(key, reply.text);
      if (agentKey() === key) editor.setValue(reply.text);
    }
    if (movedWhileEditing) putText(key, movedWhileEditing);
    movedWhileEditing = "";
    // Another agent's box is not read-only (see open).
    promptBox.readOnly = false;
    if (agentKey() === key) promptBox.focus();
    showResult(key, pane, reply.error, "");
  }

  async function recommendReply(): Promise<void> {
    const key = agentKey();
    if (editing === key) return echo(EDITING, true);
    if (!agent || recommending) return;
    const { machine, pane } = agent;
    recommending = true;
    if (recommendButton) recommendButton.disabled = true;
    result.textContent = "Writing a reply…";
    let reply: { text?: string; error?: string };
    try {
      reply = await postJson(agentUrl(machine, pane, "reply"), {
        draft: promptBox.value,
      });
    } catch (err) {
      reply = { error: err instanceof Error ? err.message : String(err) };
    }
    recommending = false;
    if (recommendButton) recommendButton.disabled = false;
    if (agentKey() !== key) return;
    if (reply.text === undefined) {
      result.textContent = `No reply: ${reply.error}`;
    } else if (promptForm.hidden || editing === key) {
      result.textContent = `The prompt box closed before the reply came: ${reply.text}`;
    } else {
      result.textContent = "";
      // The box keeps its cursor over the focus, and a draft that open()
      // loaded stays unselected, so the reply replaces only text that Robert
      // selected. insertText keeps the undo history and sends the input
      // event that OverType redraws and saves the draft on. The reply ends
      // up selected, so typing or a new reply replaces it.
      selectDraft = false;
      promptBox.focus();
      const start = promptBox.selectionStart;
      document.execCommand("insertText", false, reply.text);
      promptBox.setSelectionRange(start, promptBox.selectionEnd);
    }
  }
  recommendButton?.addEventListener("click", () => void recommendReply());

  /**
   * The prompts sent in the agent's folder and below it, or with `all` in
   * every folder, on the agent's machine and in every harness, newest first
   * (src/conversation/history.ts). In the palette, M-r switches between the
   * two lists and keeps the typed words.
   */
  async function searchPrompts(all: boolean): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    // A switch whose list comes after the palette closed opens nothing.
    const switching = paletteDialog.open;
    echo(
      all ? "Reading the prompts of all folders…" : "Reading the prompts…",
      true,
    );
    let history: PromptHistory;
    try {
      const url = agentUrl(
        agent.machine,
        agent.pane,
        all ? "prompts?all" : "prompts",
      );
      const res = await fetch(url);
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
      history = reply;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return echo(`Reading the prompts failed: ${why}`);
    }
    echo("");
    if (agentKey() !== key || (switching && !paletteDialog.open)) return;
    const { folder, prompts } = history;
    const now = Date.now();
    openPalette(
      prompts.map((p) => ({
        label: p.text,
        detail: [
          age(p.time, now),
          p.harness,
          p.folder === folder ? null : (p.folder ?? "folder unknown"),
        ]
          .filter(Boolean)
          .join(" · "),
        run: () => replaceText(p.text),
      })),
      folder ? `Prompts sent in ${folder}` : "Prompts sent in all folders",
      {
        toggle: () => void searchPrompts(folder !== null),
        // Resumed, it reads the prompts again, for the panel's agent then.
        resume: () => void searchPrompts(all),
      },
    );
  }

  /** Puts `text` in place of the box's text, as an edit, so undo brings the old text back. */
  function replaceText(text: string): void {
    if (promptForm.hidden || editing === agentKey()) return;
    if (touch) {
      editor.setValue(text);
      return;
    }
    selectDraft = false;
    promptBox.focus();
    promptBox.select();
    // As in the attachment row's click: insertText keeps the undo history.
    document.execCommand("insertText", false, text);
  }

  function showStaged(): void {
    const count = agent ? loadStaged(agentKey()).length : 0;
    stagedNote.hidden = count === 0;
    stagedNote.textContent = `${count} staged`;
  }

  /**
   * Puts an agent's newest staged prompt into its box, also when the panel
   * shows another agent. Text in the box takes its place on the stack.
   * Returns the text that the box held, or null without a staged prompt.
   */
  function popStaged(key: string): string | null {
    const list = loadStaged(key);
    const newest = list.pop();
    if (newest === undefined) return null;
    const held = loadDraft(key);
    if (held.trim()) list.push(held);
    saveStaged(key, list);
    saveDraft(key, newest);
    if (agentKey() === key) {
      editor.setValue(newest);
      showStaged();
    }
    return held;
  }

  /** Why the box takes no staging now, or null. */
  function stagingWait(): string | null {
    if (promptForm.hidden) return "The agent takes no prompt now";
    if (editing === agentKey()) return EDITING;
    return null;
  }

  let sentTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Shows a sent prompt as a check on the Send button for two seconds, so
   * the panel keeps its layout. An error shows in the result line below.
   */
  function markSent(sent: boolean): void {
    const label = sent ? "Sent" : "Send";
    sendButton.classList.toggle("sent", sent);
    sendButton.title = sent ? label : sendTitle();
    sendButton.setAttribute("aria-label", label);
    part("button.send svg").innerHTML = sent ? ICONS.check : ICONS.send;
    clearTimeout(sentTimer);
    if (sent) sentTimer = setTimeout(() => markSent(false), 2000);
  }

  promptForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const mode = steering ? "steer" : "queue";
    const key = agentKey();
    if (editing === key) return echo(EDITING, true);
    if (!agent || sending.has(key) || stopping.has(key) || rewinding.has(key))
      return;
    const { machine, pane } = agent;
    const typed = promptBox.value;
    if (!typed.trim()) return;
    // The program's own picker would show only in its terminal.
    if (
      typed.trim() === "/resume" &&
      options.resume(machine, pane, agent.program)
    ) {
      saveDraft(key, "");
      editor.setValue("");
      return;
    }
    sending.add(key);
    showStop();
    // The prompt is the text as it is now, with the images that its
    // placeholders name as stored. A paste on its way stores its image
    // first, and the panel's own list may still be loading.
    // lessismore: two pastes can still leave a placeholder that a send posts
    // as text: one in another tab, whose placeholder shows here before that
    // tab stores the image, and one that fails while this send waits for
    // it. Revisit when a send races such a paste in use.
    let prompt: Prompt;
    try {
      await reading;
      const stored = placeholderNumbers(typed).length
        ? await changeAttachments(key, (list) => list)
        : [];
      prompt = placeAttachments(typed, new Map(stored.map((a) => [a.n, a])));
    } catch (err) {
      sending.delete(key);
      showStop();
      return showResult(key, pane, `Could not read the files: ${err}`, "");
    }
    // What a stop may find in the program's box, trimmed as the reader
    // trims prompts. A failed send takes this one away.
    const mark = { ...prompt, text: prompt.text.trim() };
    turn.sent(mark);
    const retry = retries.get(key);
    const made =
      retry?.typed === typed
        ? retry
        : { typed, id: crypto.randomUUID(), at: Date.now() };
    retries.set(key, made);
    sentById.set(made.id, mark);
    for (const id of [...sentById.keys()].slice(0, -SENT_KEPT))
      sentById.delete(id);
    const { id, at } = made;
    const sent = postJson(agentUrl(machine, pane, "prompt"), {
      ...prompt,
      id,
      at,
      mode,
    }).then(
      () => {
        retries.delete(key);
        return undefined;
      },
      (err) => {
        if (err instanceof AnswerError && err.status < 500) retries.delete(key);
        return err instanceof Error ? err.message : String(err);
      },
    );
    options.onPrompt?.(mark, sent);
    const error = await sent;
    sending.delete(key);
    showStop();
    if (error) turn.failed(mark);
    else if (agentKey() === key) lastSent = mark;
    // Keep anything typed or added while the prompt was on its way, and the
    // attachments that it and the staged prompts name.
    if (!error && loadDraft(key) === typed) saveDraft(key, "");
    if (!error && agentKey() === key) {
      if (promptBox.value === typed) editor.setValue("");
      markSent(true);
    }
    // The newest staged prompt comes next, unless Robert typed meanwhile.
    if (!error && !loadDraft(key)) popStaged(key);
    if (!error)
      void updateAttachments(key, (list) => {
        const texts = [loadDraft(key), ...loadStaged(key)];
        const named = new Set(texts.flatMap(placeholderNumbers));
        const kept = list.filter((image) => named.has(image.n));
        return kept.length === list.length ? list : kept;
      });
    showResult(key, pane, error, "");
  });

  function send(): void {
    // The terminal can show above the prompt form while the agent works.
    if (!answer.hidden && answer.contains(document.activeElement))
      keysForm.requestSubmit();
    else if (!promptForm.hidden) promptForm.requestSubmit();
    else if (!questionForm.node.hidden) questionForm.node.requestSubmit();
    else if (!answer.hidden) keysForm.requestSubmit();
  }

  return {
    node,
    open(next) {
      agent = next && {
        ...next,
        status: null,
        program: undefined,
        terminal: true,
      };
      turn.status(null);
      lastSent = null;
      asked = null;
      showQueue([]);
      terminal = false;
      stopTerminal = false;
      refocus = null;
      clearTimeout(answerTimer);
      questionForm.clear();
      const draft = agent ? loadDraft(agentKey()) : "";
      editor.setValue(draft);
      selectDraft = draft !== "";
      attachments = [];
      given = 0;
      showAttachments(promptBox.value);
      if (agent) void updateAttachments(agentKey());
      showStaged();
      pageEntries = [];
      pageLoad.abort();
      text.reset();
      if (document.activeElement === promptBox) loadPage();
      promptBox.readOnly = editing === agentKey();
      keysInput.value = "";
      screen.textContent = "";
      result.textContent = "";
      showSent("");
      markSent(false);
      showStop();
    },
    update(status, question, program, queued, hasTerminal) {
      if (!agent) return;
      agent.terminal = hasTerminal;
      showQueue(queued);
      const blocked = status === "blocked";
      const next = blocked ? question : null;
      // A new question gets a fresh form. The same one keeps its picks.
      const focused = questionForm.node.contains(document.activeElement);
      // A new question takes the focus from the prompt box, which hides
      // for it, so the form's keys apply at once, as after a page load.
      let typing = false;
      if (next && next.callId !== questionForm.callId()) {
        typing = document.activeElement === promptBox;
        questionForm.show(next);
        terminal = false;
      }
      asked = next;
      if (blocked && agent.status !== "blocked" && hasTerminal)
        void loadScreen();
      agent.status = status;
      agent.program = program;
      turn.status(status);
      if (status !== "working") stopTerminal = false;
      // The stop took, or the agent stopped by itself.
      if (status !== "working" && stopping.has(agentKey())) endStop(agentKey());
      showViews();
      showStop();
      promptForm.hidden = status === null || blocked;
      // Two changes take the focus out of the form while Robert works in
      // it. A new question replaces its content: the agent can ask again
      // before the dashboard sees it stop waiting. And a flicker of Herdr's
      // status hides the form until the same question comes back, since the
      // store drops the question at each status change and reads it again.
      // The form takes the focus back, unless Robert moved it elsewhere.
      const form = questionForm.node;
      if (form.hidden) {
        if (focused) refocus = questionForm.callId();
      } else {
        const away = !form.contains(document.activeElement);
        const onPage = document.activeElement === document.body;
        const back = refocus === questionForm.callId() && onPage;
        if (away && (focused || back || typing)) questionForm.focus();
        refocus = null;
      }
    },
    focus() {
      if (agent?.status !== "blocked") promptBox.focus();
      else if (!questionForm.node.hidden) questionForm.focus();
      else keysInput.focus();
    },
    send,
    steer() {
      // The submit's handler reads the mode before its first await.
      steering = true;
      try {
        send();
      } finally {
        steering = false;
      }
    },
    answerQuestion: () => questionForm.node.requestSubmit(),
    newline: text.newline,
    immediateSend: {
      "immediate-send": () => setImmediateSend(!immediateSend()),
      "immediate-send-on": () => setImmediateSend(true),
      "immediate-send-off": () => setImmediateSend(false),
    },
    stop() {
      void stopTurn();
    },
    rewindWait,
    rewind,
    edit() {
      if (promptForm.hidden) return false;
      if (agent && !editing) void editPrompt(agent.pane);
      return true;
    },
    recommendReply() {
      if (promptForm.hidden) echo("The agent takes no prompt now");
      else void recommendReply();
    },
    searchPrompts() {
      if (promptForm.hidden) echo("The agent takes no prompt now");
      else if (editing === agentKey()) echo(EDITING, true);
      else void searchPrompts(false);
    },
    insertSnippet: () => void text.insertSnippet(),
    insertDate() {
      // A draft that open() loaded stays unselected, as in recommendReply.
      selectDraft = false;
      text.insertDate();
    },
    shiftLines: text.shiftLines,
    newSnippet: text.newSnippet,
    completeWord: text.completeWord,
    stagePrompt() {
      const wait = stagingWait();
      if (wait) return echo(wait, wait === EDITING);
      const key = agentKey();
      const text = promptBox.value;
      if (!text.trim()) return echo("The prompt box is empty");
      const list = [...loadStaged(key), text];
      saveStaged(key, list);
      editor.setValue("");
      showStaged();
      echo(`Staged the prompt. ${list.length} staged`);
    },
    popStagedPrompt() {
      const wait = stagingWait();
      if (wait) return echo(wait, wait === EDITING);
      const key = agentKey();
      const held = popStaged(key);
      const left = loadStaged(key).length;
      if (held === null) echo("No staged prompts");
      else if (held.trim())
        echo("Staged the box's text in place of the newest one");
      else echo(`Took back the newest staged prompt. ${left} staged`);
    },
    copilot: text.copilotCommands,
    setHeight(next) {
      height = next;
      text.fit();
    },
  };
}

/**
 * What a stop did, and what the program did with the prompts sent during
 * the turn (docs/rewind.org, "Stop"): Claude sends them, while Codex and Pi
 * put them back into their own box, which the server empties.
 */
function stopMessage(
  program: string | undefined,
  sentDuring: Prompt[],
  moved: boolean,
): string {
  const name = program === "codex" ? "Codex" : program === "pi" ? "Pi" : null;
  const queued = !sentDuring.length
    ? ""
    : program === "claude"
      ? " Claude sends the prompts that you sent during the turn now."
      : name && moved
        ? ` ${name} put the prompts that you sent during the turn back into its prompt box.`
        : "";
  const box = moved ? " The text of its prompt box is in this box now." : "";
  return `Stopped.${queued}${box}`;
}
