// The prompt and answer part of an agent's panel. The overview's agent panel
// and the conversation page both show it, so the two cannot drift.
//
// While the agent lives and is not blocked, it shows the prompt form: a draft
// per agent in localStorage, and a Send button that waits while a prompt is
// on its way. The prompt box is OverType's editor, a textarea over a copy of
// its text with the Markdown styled, so it keeps a textarea's typing, undo,
// and keys. The page's panel keys, such as RET, send through send() (see
// keyboard.ts), and C-c ' opens the prompt in $EDITOR on the server's machine
// through edit(). On the conversation page, C-c C-r and a button above Send
// insert a recommended reply at the cursor, as a paste does, and select it
// (recommendReply()). M-r lists the prompts sent before in the palette, and
// the picked one takes the place of the box's text (searchPrompts()).
// C-M-s stages the box's text: it goes onto a stack per agent in
// localStorage, and the box empties. C-M-S takes the newest back, and so
// does a send that leaves the box empty. A line under the box counts them.
// A "/" or "$" in the box completes the agent's commands, and complete-file
// the path at the cursor from the files in its working directory.
// complete-word lists the words of the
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
// While the agent works, a Stop button next to Send stops its turn, and the
// prompts that its queue held come into the box.
// While the agent is blocked on a request, such as a choice question or a
// permission, it shows the question form (question-form.ts). See BRIEF.org,
// "Agent actions".

import OverType, { type OverTypeInstance } from "overtype";
import { type Entry, IMAGE_TYPES } from "../conversation/entries.ts";
import type { Answer, PendingQuestion } from "../conversation/question.ts";
import { NO_WORDS, type WordSet, wordSetOf } from "../conversation/words.ts";
import type { QueuedPrompt, RequestView } from "../runner/record.ts";
import type { OlderPage, PromptHistory } from "../server/conversation.ts";
import type { AgentStatus, RunnerFields } from "../server/records.ts";
import { errorMessage } from "../shared/errors.ts";
import type { TodoWords } from "../shared/org.ts";
import type { StatusSnapshot } from "../shared/status.ts";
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
import { age, findMachine } from "../view/view.ts";
import { blockLink, logOfLink, markdownLink } from "./agent-links.ts";
import { pointLine } from "./avy-ui.ts";
import {
  type AgentEntry,
  closedAgentEntries,
  openAgentEntries,
} from "./buffer-menu.ts";
import type { FieldSelection } from "./buffers.ts";
import {
  type Completion,
  type CompletionSettings,
  createCompletion,
  recentMessages,
} from "./completion.ts";
import {
  createCopilot,
  DOCUMENT_AFTER,
  documentBefore,
  draftWindow,
} from "./copilot.ts";
import { ACCEPT_BUTTON, ICONS, iconButton } from "./html.ts";
import { shiftLines } from "./indent.ts";
import {
  checkedNonNegative,
  copyToClipboard,
  drawCursors,
  markInsertion,
  PASS,
  sequencePending,
  echo as showEcho,
  wrapToggles,
} from "./keyboard.ts";
import {
  type COPILOT,
  hasPrefixArg,
  type IMMEDIATE_SEND,
  keyName,
  type PrefixArg,
} from "./keys.ts";
import { insertNoteLink } from "./note-commands.ts";
import { createOrgCopy, type OrgCopy } from "./org-editor.ts";
import {
  openActions,
  openPalette,
  paletteDialog,
  updatePalette,
} from "./palette.ts";
import { createQuestionForm } from "./question-form.ts";
import { type Field, saveOnReload, takePart, withoutReload } from "./reload.ts";
import { addText, joinPrompts } from "./sent.ts";
import {
  askSide,
  closeSide,
  createSideBox,
  type SideAt,
  sideAsking,
  sideForkPrompt,
  sideOpen,
  sideQuestion,
  toggleSide,
} from "./side.ts";
import { createSnippetFields } from "./snippets.ts";
import type { PromptHeight } from "./start.ts";
import { store } from "./store.ts";
import { timerMs } from "./timers.ts";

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
 * and one of its names is the page's own with the same meaning: --text.
 * The theme leaves it out, so the box inherits the page's: `--text:
 * var(--text)` would refer to itself and be invalid. OverType's --code is
 * the color of inline code's text, not the page's code background.
 */
const PAGE_THEME = {
  name: "page",
  colors: {
    bgSecondary: "transparent",
    h1: "var(--text)",
    h2: "var(--text)",
    h3: "var(--text)",
    strong: "var(--text)",
    em: "var(--text)",
    del: "var(--dim)",
    link: "var(--text)",
    code: "var(--text)",
    codeBg: "var(--inline)",
    blockquote: "var(--dim)",
    hr: "var(--dim)",
    syntaxMarker: "var(--dim)",
    listMarker: "var(--dim)",
    cursor: "var(--text)",
    selection: "color-mix(in srgb, var(--working) 30%, transparent)",
    placeholder: "var(--dim)",
  },
};
// The box sets its text in Iosevka 16/25, or 16/24 on a touch screen (the
// block editor in the block's prose, conversation.css). At
// 16 px, iOS Safari does not zoom in when the box takes the focus. Iosevka's
// letters keep their widths in every weight and in italic, so OverType's
// bold and italic copy of the text stays in line with the textarea. A touch screen
// gets a larger Send button. The text keeps clear of the button on the
// right: style.css sizes it as an icon button, 22 or 44 px.
const touch = matchMedia("(pointer: coarse)").matches;
const fontSize = 16;
const LINE_HEIGHT = touch ? 1.5 : 25 / 16;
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
 * How long after a stop the panel waits for the agent's state to change,
 * before it says that the agent still works.
 */
const WAIT_MS = 12_000;
/** How long the words of the other conversations stay before the next focus loads them again. */
const OTHERS_MS = 60_000;
/** How many queued prompts the panel lists before its "more…" button; a long queue would fill the panel. */
const QUEUE_SHOWN = 3;

/**
 * The localStorage key of an agent's unsent prompt. Both pages keep their
 * drafts there, so a draft outlives the page, and the overview and a
 * conversation page show the same one. A runner's agent has no input box
 * of its own that could keep it.
 * lessismore: a draft and its images stay until they are sent or removed,
 * also after the agent closed, so a resume, which keeps the agent's ID,
 * finds them. Revisit when stale drafts show up in use.
 */
const draftItem = (key: string) => `herdr-dashboard-draft:${key}`;

function loadDraft(key: string): string {
  try {
    return localStorage.getItem(draftItem(key)) ?? "";
  } catch {
    return "";
  }
}

/** Stores an agent's draft. Returns whether it worked. */
function saveDraft(key: string, text: string): boolean {
  try {
    if (text) localStorage.setItem(draftItem(key), text);
    else localStorage.removeItem(draftItem(key));
    return true;
  } catch {
    // Storage is unavailable: the draft lives only in the box.
    return false;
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
 * a file can take megabytes, more than localStorage holds. The database
 * keeps its name from when only images went, so drafts from then still
 * load.
 */
let attachmentDb: Promise<IDBDatabase> | undefined;

/**
 * The panels of one agent show the same draft, staged prompts,
 * attachments, and sending state, also two panels in one document and
 * panels in other tabs. Two panels in one document also show the same open
 * edit and question form answers. A panel that changes one of them tells
 * the others through CHANGES_CHANNEL, and a panel that shows the agent then
 * reads it again from where it lives: localStorage, IndexedDB, or the state
 * of the document below. A storage event would reach only other tabs. The
 * channel keeps its name from when only images went.
 */
const CHANGES_CHANNEL = "herdr-dashboard-images";

/**
 * A change that panel `from` made to agent `key`, or to the immediate-send
 * mode. A panel listens on a channel of its own, which it closes when it
 * ends, and skips its own changes.
 */
type Change = { from: string } & (
  | {
      part:
        | "draft"
        | "staged"
        | "attachments"
        | "sending"
        | "editing"
        | "answers";
      key: string;
    }
  | { part: "immediate-send" }
);
/**
 * The channel that the panels of this document tell their changes on. It
 * outlives each panel, so a send that a panel began before it ended still
 * tells.
 */
let changes: BroadcastChannel | undefined;
function tell(change: Change): void {
  changes ??= new BroadcastChannel(CHANGES_CHANNEL);
  changes.postMessage(change);
}

/*
 * The sending state of the agents, by agent key. All panels of the document
 * share it, so that two panels of one agent send a prompt once, wait for
 * each other's stop and rewind, and try a lost send again under its first
 * ID, and so does the rest of this section. The panels of other tabs keep
 * their own.
 */
/** Agents with a prompt on its way. A prompt runs code, so their Send button waits until it arrives. */
const sending = new Set<string>();
/**
 * Agents whose stop waits for their state to change, with the timer that
 * gives up. Their Stop button spins and sends no second stop meanwhile.
 */
const stopping = new Map<string, ReturnType<typeof setTimeout>>();
/** Agents whose rewind runs. Send and Stop wait meanwhile. */
const rewinding = new Set<string>();
/**
 * Agents whose stop request is still in flight (for example waiting for an
 * automatic rewind after the turn ended). Send and Rewind wait meanwhile.
 */
const stopPending = new Set<string>();
/** Agents whose queued prompts are being steered into their running turn. */
const steeringQueue = new Set<string>();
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
 * The prompts that the panels sent and a runner queued, by their IDs in
 * the queue, with their agent, their images and files, which the queue
 * holds only as paths on its machine, the record's write from which on
 * the queue holds them, the panel that sent them, and the end of
 * onPrompt's `reached`. A stop, a rewind, or a take-out puts such a
 * prompt back into the box.
 */
const queuedSent = new Map<
  string,
  {
    agent: string;
    prompt: Prompt;
    rev: number;
    reached: (yes: boolean) => void;
  }
>();
/**
 * By agent: how many stops, rewinds, and take-outs wait for their answer. The runner
 * saves its emptied queue before it answers, so the queue lets no prompt of
 * queuedSent go meanwhile: the answer names the prompts that left it.
 */
const takingOut = new Map<string, number>();
/**
 * By agent: the prompt that is open in $EDITOR (edit), with the text that a
 * stop or a rewind moved meanwhile, which goes after the editor's text.
 * Every panel of the agent keeps its box read-only meanwhile, also one that
 * opens later, so the editor's text replaces no newer draft.
 * lessismore: a box in another tab stays editable, and the editor's text
 * replaces what it typed meanwhile. Revisit when that loses a draft in use.
 */
const editing = new Map<string, string>();
/** By agent: the files that a paste, a drop, or an upload is still reading or storing. A send waits for them. */
const reading = new Map<string, Promise<unknown>>();

/** The answers that Robert began in the question form of question `callId`, as its fields, and whether they went. */
interface Answers {
  callId: string;
  fields: Field[];
  sent: boolean;
}
type SavedAnswers = { agent: string } & Omit<Answers, "sent">;
/** The answers that the last reload kept. Older code kept one agent's alone, or null. */
const kept = takePart<SavedAnswers[] | SavedAnswers | null>("answers");
/**
 * By agent: the answers begun in the question form. Every panel of the
 * agent shows them, so two panels answer once. A reload keeps those of the
 * questions that their agents still wait on, but not whether they went
 * (reload.ts).
 */
const answers = new Map<string, Answers>(
  (Array.isArray(kept) ? kept : kept ? [kept] : []).map(
    ({ agent, callId, fields }) => [agent, { callId, fields, sent: false }],
  ),
);
saveOnReload("answers", (): SavedAnswers[] =>
  [...answers]
    .filter(([agent, { callId }]) => waitsOn(agent) === callId)
    .map(([agent, { callId, fields }]) => ({ agent, callId, fields })),
);

/** The call ID of the question that the agent `key` (agentKey) waits on, by the tab's store. */
function waitsOn(key: string): string | undefined {
  const at = key.lastIndexOf("/");
  const infos = [...store.targets.values()].map((target) => target.info);
  const machine = findMachine(infos, key.slice(0, at));
  const agent =
    machine && store.targets.get(machine.id)?.agents.get(key.slice(at + 1));
  return agent?.question?.callId;
}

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
  const target =
    store.targets.get(machine) ??
    [...store.targets.values()].find((t) => t.info.label === machine);
  const worker = target?.workers.has(pane) && !target.agents.has(pane);
  const sep = action.includes("?") ? "&" : "?";
  return `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(pane)}/${action}${worker ? `${sep}worker=1` : ""}`;
}

/** Sends an action. Returns the error, or undefined when it worked. */
export function act(
  machine: string,
  pane: string,
  action:
    | "prompt"
    | "answer"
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
    return errorMessage(err);
  }
}

/** GETs the JSON reply. Throws with the server's error. */
export async function getJson<T>(
  url: string,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(url, { signal });
  const reply = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  return reply;
}

/** How long a POST that did not reach the server goes out again, as during the server's restart. */
const RESEND_MS = 5_000;
const RESEND_EVERY_MS = 250;

/**
 * POSTs a JSON body and returns the JSON reply. Throws with the server's
 * error. The body carries an ID, unless it has one, and the server hands it
 * to the runner, which runs a request once per ID. So a
 * POST that may not have reached the server goes out again with the same
 * body for RESEND_MS: after a network error, and after a 502 or a 503 that
 * is not the server's own answer, as `tailscale serve` gives while the
 * server restarts. The page does not reload meanwhile.
 */
export function postJson<T>(
  url: string,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  const sent = JSON.stringify({ id: crypto.randomUUID(), ...body });
  const until = Date.now() + timerMs("resend", RESEND_MS);
  const again = () =>
    Date.now() < until && !signal?.aborted
      ? new Promise((resolve) => setTimeout(resolve, RESEND_EVERY_MS))
      : null;
  return withoutReload(async () => {
    for (;;) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: sent,
          signal,
        });
      } catch (err) {
        const wait = again();
        if (!wait) throw err;
        await wait;
        continue;
      }
      // The server answers each error with JSON.
      const reply = await res.json().catch(() => undefined);
      const wait =
        (res.status === 502 || res.status === 503) && reply === undefined
          ? again()
          : null;
      if (wait) {
        await wait;
        continue;
      }
      if (!res.ok)
        throw new AnswerError(
          reply?.error ?? `HTTP ${res.status}`,
          reply,
          res.status,
        );
      return reply;
    }
  });
}

/**
 * A failed request's error, with the server's whole answer. A failed stop
 * or rewind's answer can hold the prompts that the stop took out of the
 * queue, and the prompt's text after a rewind.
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

interface StopRewind {
  at: number;
  text: string;
  images: string[];
  missingImages: number;
}

function stopRewind(value: unknown): StopRewind | null {
  if (!value || typeof value !== "object") return null;
  const { at, text, images, missingImages } = value as Partial<StopRewind>;
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    typeof text !== "string"
  ) {
    return null;
  }
  return {
    at,
    text,
    images: Array.isArray(images)
      ? images.filter((u): u is string => typeof u === "string")
      : [],
    missingImages:
      typeof missingImages === "number" && Number.isFinite(missingImages)
        ? missingImages
        : 0,
  };
}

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
   * Restores `selection`, or the selection this panel last had for the agent.
   */
  open(
    agent: { machine: string; pane: string } | null,
    selection?: FieldSelection,
  ): void;
  /**
   * Switches the panel into broadcast mode for multiple marked agents, or
   * exits broadcast mode when passed null or an empty list. Calling again
   * while already in broadcast mode updates the targets without losing the
   * current draft.
   */
  openBroadcast(
    targets: { machine: string; pane: string; name?: string }[] | null,
  ): void;
  /** The prompt box's cursor and selection, or undefined when the box is empty. */
  selection(): FieldSelection | undefined;
  /**
   * Shows the agent's status and the question it waits on: the question
   * form while it is blocked, the prompt form while it lives otherwise, and
   * neither when it is gone (null). The program, such as "claude", says
   * whether /resume opens the dashboard's list (resume). `runner` holds the
   * prompts that the agent queued, and the write of the record that they
   * come from.
   */
  update(
    status: AgentStatus | null,
    question: PendingQuestion | RequestView | null,
    program: string | undefined,
    runner: Pick<RunnerFields, "queue" | "rev" | "turns"> | undefined,
  ): void;
  /**
   * Puts the focus in the question form while the agent is blocked, else in
   * the prompt box. With `at` in an option's text, the form's focus goes to
   * that option's row (QuestionForm.focus).
   */
  focus(at?: Node | null): void;
  /**
   * Sends the prompt, as the Send button does. While the agent is blocked,
   * goes on to the next question or submits.
   */
  send(): void;
  /**
   * Sends the prompt into the agent's running turn, where Send queues it
   * for the turn's end.
   */
  steer(): void;
  /** Goes on to the question form's next question, or submits on the last. */
  answerQuestion(): void;
  /** Starts a new line in the prompt box, if it has the focus. */
  newline(arg?: PrefixArg): void;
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
   * prompt's text goes after the draft in the prompt box, then the prompts
   * that the stop took out of the queue, and the box takes the focus. An
   * error answer can hold both, and they go into the box too.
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
  /** Inserts the names and machine-qualified IDs of the conversations picked in the palette. */
  insertConversation(): void;
  /**
   * Puts a quote (quote.ts) after the draft, with a blank line between, and
   * says so in the echo area. The focus stays where it is, so the page keeps
   * its selection and the next quote can follow. Sends nothing.
   */
  quote(text: string): void;
  /**
   * Steps through the prompts of the agent's conversation that the page
   * loaded, as a shell's history: 1 to the one sent before, and -1 to the
   * one sent after, and from the newest to the box's text before the first
   * step. Returns PASS outside the prompt box and without a walk to go
   * forward in.
   */
  stepSentPrompts(step: 1 | -1): typeof PASS | undefined;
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
  /** Inserts note links, picked in the palette, at the cursor of the prompt box. */
  insertNoteLinks(): void;
  /**
   * Moves the lines of the cursor or the selection in the prompt box in or
   * out (indent.ts). Returns PASS outside the box, so that TAB and S-TAB
   * move the focus in the panel's other fields.
   */
  shiftLines(direction: "in" | "out"): typeof PASS | undefined;
  /** Lists the words of the conversation that complete the word at the cursor in the prompt box. */
  completeWord(): void;
  /** Lists the agent's files that complete the path at the cursor in the prompt box. */
  completeFile(): void;
  /** Pushes the box's text onto the agent's stack of staged prompts and empties the box. */
  stagePrompt(): void;
  /**
   * Takes the newest staged prompt back into the box. Text in the box takes
   * its place on the stack.
   */
  popStagedPrompt(): void;
  /** Takes the newest prompt of the runner's queue back into the box, as its Take out button does. */
  takeOutQueued(): void;
  /** Sends all non-held queued prompts into the agent's running turn as steering messages. */
  steerQueued(): void;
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
  /** The prompt box's configured height limits, in pixels, for the current window. */
  promptLimits(): { min: number; max: number; floor: number };
  /**
   * Sets the conversation page's dock height limits on the prompt box:
   * - `{ max }`: tighten the upper limit while keeping auto-resize
   * - `{ fixed }`: hold the box at an exact dragged height
   * - `null`: use config's prompt-min-height and prompt-max-height alone
   */
  setDockHeight(limit: { max: number } | { fixed: number } | null): void;
  /**
   * Opens the agent's side chat, a new one when it has none, or sets it
   * aside (side.ts). Only a panel with `side` has one.
   */
  toggleSide(): void;
  /** Ends the agent's side chat. */
  closeSide(): void;
  /**
   * The first prompt of a branch that keeps the agent's open side chat, the
   * block where the chat was asked, and the end of the chat once the branch
   * took it, or null when the side chat is not open or holds no answer.
   */
  sideFork(): {
    prompt: string;
    close: () => void;
    at: SideAt | null;
  } | null;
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
  /** Sets the text's padding, in CSS's shorthand, as the option `padding` does. */
  setPadding(padding: string): void;
  /** Ends the editor: its listeners, its observer, a wait for Copilot, and OverType's hold on its element. */
  destroy(): void;
  /** The copy of an editor of org source, or null in a Markdown editor. */
  org: OrgCopy | null;
  /**
   * The scroll of the box's text. A new one scrolls the copy at once, where
   * OverType's copy follows only at the field's scroll event, so the page
   * can measure the copy right after it.
   */
  scrollTop: number;
  /** Starts a new line, if the box has the focus. In a Markdown list, the next item. */
  newline(arg?: PrefixArg): void;
  /** Lists the snippets in the palette. The picked one goes in at the cursor, with its first field selected. */
  insertSnippet(): Promise<void>;
  /** Asks for a name, and has the server make a snippet file with the box's text and open it in $EDITOR. */
  newSnippet(): void;
  /** Lists the notes in the palette, and inserts the note links of the picked or marked ones at the cursor. */
  insertNoteLinks(): void;
  /** Moves the lines of the cursor or the selection in or out (indent.ts). PASS outside the box. */
  shiftLines(direction: "in" | "out"): typeof PASS | undefined;
  /** Lists the words of the conversation that complete the word at the cursor. */
  completeWord(): void;
  /** Lists the agent's files that complete the path at the cursor. */
  completeFile(): void;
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
  /** The box's height limits, in pixels. It grows with its text from the lower to the upper one, and scrolls above it. By default one line high at least. An org editor is always as high as the upper one. */
  minHeight?: () => number;
  maxHeight: () => number;
  /** The button that accepts Copilot's suggestion on a touch screen. */
  acceptButton: HTMLButtonElement;
  /** Why the text cannot change now, such as while it is open in $EDITOR, or null. */
  refusal: () => string | null;
  /** Names what the box shows, such as the panel's agent: a snippet picked in the palette goes in only while it stays the same. */
  owner: () => string;
  /**
   * Makes it an editor of org source, with these TODO words of the file
   * (org-editor.ts). Its box has the height of maxHeight and scrolls its
   * text, since a box that grows with its text makes OverType measure the
   * whole text at each key.
   */
  org?: TodoWords;
}): TextEditor {
  /** Draws Copilot's suggestion and the marks of a snippet's fields again, once they exist. */
  let drawLayers = () => {};
  // setTheme puts OverType's styles into the document again on each call,
  // so the document gets them once.
  if (OverType.currentTheme !== PAGE_THEME) OverType.setTheme(PAGE_THEME);
  const firstPadding = options.padding ?? `${padding}px ${padding + 2}px`;
  const [editor] = new OverType(options.parent, {
    fontFamily: "var(--mono)",
    fontSize: `${fontSize}px`,
    lineHeight: LINE_HEIGHT,
    padding: firstPadding,
    autoResize: !options.org,
    placeholder: options.placeholder,
    // RET sends in the panel, so it does not continue a list. newline() does,
    // but not in org source: org's own RET starts a plain line, and "* " is
    // a heading there, which OverType would continue as a Markdown item.
    smartLists: false,
    disable: options.org ? ["lists"] : [],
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
   * Keeps the right side of the padding in --text-end too. A field without
   * wrap takes it as a border in place of the padding (style.css): Chrome
   * leaves a field's right padding out of its scroll range, so the end of a
   * long line would scroll into the padding, under the prompt box's buttons.
   */
  function setPadding(padding: string): void {
    const [top, right = top] = padding.trim().split(/\s+/);
    editor.container.style.setProperty("--text-end", right ?? "0");
    if (padding !== editor.options.padding) editor.reinit({ padding });
  }
  setPadding(firstPadding);
  /**
   * OverType takes the box's limits in pixels, so they follow the window.
   * Each call measures the text again.
   */
  function fit(): void {
    if (options.org) {
      options.parent.style.height = `${options.maxHeight()}px`;
      return;
    }
    const min = options.minHeight?.() ?? fontSize * LINE_HEIGHT + 2 * padding;
    editor.reinit({
      minHeight: `${min}px`,
      maxHeight: `${options.maxHeight()}px`,
    });
  }
  const ended = new AbortController();
  addEventListener("resize", fit, { signal: ended.signal });
  // The echo area while the editor lives (see keyboard.ts's echo).
  const echo = (text: string, stay = false) =>
    showEcho(text, stay, ended.signal);
  // The box measures its text only while it shows, and a page can set a
  // text while it hides, as the conversation page does with a draft before
  // the agent's status arrives, and with the block editor's text before it
  // puts it in its block. So it measures again when it shows, which changes
  // its width from 0, and when a new width wraps the text anew.
  let width = 0;
  // The box fits at the next frame: a new height inside the observer's
  // callback resizes the box and the panel around it in the same frame, which
  // Firefox reports as a ResizeObserver loop, as when the web font loads after
  // the first layout and widens the text column.
  let fitting = 0;
  const resized = new ResizeObserver(([entry]) => {
    if (!entry || entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    cancelAnimationFrame(fitting);
    fitting = requestAnimationFrame(fit);
  });
  resized.observe(editor.container);
  fit();
  // Chrome scrolls a text field to its cursor only when the browser itself
  // moves it, as when it types. So after each move of the cursor, also a
  // command's, the box scrolls its cursor into view: up or down, and
  // sideways while its long lines do not wrap.
  function followPoint(): void {
    const scrolls = box.scrollHeight > box.clientHeight;
    const truncates = box.scrollWidth > box.clientWidth;
    if (!scrolls && !truncates) return;
    const point = pointLine(box);
    if (!point) return;
    const style = getComputedStyle(box);
    const margin = Number.parseFloat(style.paddingTop);
    if (point.top < box.scrollTop + margin) box.scrollTop = point.top - margin;
    else if (point.bottom > box.scrollTop + box.clientHeight - margin)
      box.scrollTop = point.bottom - box.clientHeight + margin;
    if (!truncates) return;
    // Without wrap, the field has no right padding (style.css).
    const left = Number.parseFloat(style.paddingLeft);
    if (point.x < box.scrollLeft + left) box.scrollLeft = point.x - left;
    else if (point.x > box.scrollLeft + box.clientWidth)
      box.scrollLeft = point.x - box.clientWidth;
  }
  box.addEventListener(
    "selectionchange",
    () => {
      if (document.activeElement === box) followPoint();
    },
    { signal: ended.signal },
  );
  // toggle-truncate-lines (keyboard.ts) turns the wrap of long lines off
  // and on in this editor alone, as Emacs's truncate-lines in a buffer.
  // Without it, each line keeps to one row, and the text scrolls sideways
  // only with the cursor (style.css).
  wrapToggles.set(box, () => {
    const truncates = editor.container.classList.toggle("truncate-lines");
    box.scrollLeft = 0;
    editor.preview.scrollLeft = 0;
    // The text's height changes with its rows.
    fit();
    followPoint();
    echo(`Truncate long lines ${truncates ? "enabled" : "disabled"}`);
  });
  /**
   * The distinct words and symbols of the other conversations' newest prompts
   * and replies, as the server orders them for the agent (words.ts), and when
   * their load began. reset() starts over for another agent.
   */
  let others: { at: number; words: WordSet } = { at: 0, words: NO_WORDS };
  /**
   * Loads them when the box gets the focus or shows another agent with the
   * focus, unless the last load is newer than OTHERS_MS. The old ones stay
   * until the new ones arrive, which can take a while when the server reads
   * many transcripts.
   */
  function loadOthers(): void {
    const agent = options.agent();
    if (!agent || Date.now() - others.at < OTHERS_MS) return;
    const load = { at: Date.now(), words: others.words };
    others = load;
    getJson<unknown>(agentUrl(agent.machine, agent.pane, "words")).then(
      (body) => {
        // Another agent's load has replaced this one by then, and drops it.
        load.words = wordSetOf(body);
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
    mark: () => markInsertion(box),
  });
  const completion = createCompletion({
    box,
    commands: () => {
      const agent = options.agent();
      return agent && getJson(agentUrl(agent.machine, agent.pane, "commands"));
    },
    files: (folder) => {
      const agent = options.agent();
      if (!agent) return null;
      const list = (dir?: string) =>
        getJson<string[]>(
          agentUrl(agent.machine, agent.pane, "files") +
            (dir ? `?folder=${encodeURIComponent(dir)}` : ""),
        );
      // A path from the home folder also matches the folders under it, as
      // the Start dialog's folder field does, so "~/skillsh" finds
      // "~/projects/ai/skillshare/".
      const withHome = (dir: string) =>
        Promise.all([
          list(dir),
          getJson<{ folders: string[] }>(
            `/api/folders/${encodeURIComponent(agent.machine)}`,
          ),
        ]).then(([own, { folders }]) => [...new Set([...own, ...folders])]);
      if (folder?.startsWith("~/")) return withHome(folder);
      if (folder) return list(folder);
      // An empty working directory, such as a scratch agent's, holds no
      // files of its own, so complete from the home folder instead.
      return list().then((own) => (own.length ? own : withHome("~/")));
    },
    messages: () =>
      recentMessages(options.entries(), options.completion().messages),
    others: () => others.words,
    fields,
    mark: () => markInsertion(box),
  });
  const copilot = createCopilot({
    box,
    preview: editor.preview,
    ask: async (draft, cursor, more, signal) => {
      // An org editor holds a file, which can be large, and no prompt: the
      // model gets the file's text around the cursor, and nothing else.
      const body = options.org
        ? { before: "", after: "", ...draftWindow(draft, cursor), more }
        : {
            before: documentBefore(
              options.entries(),
              options.completion().messages,
              options.completion().copilotPrompt,
            ),
            draft,
            after: DOCUMENT_AFTER,
            cursor,
            more,
          };
      return (await postJson<{ texts: string[] }>("/api/copilot", body, signal))
        .texts;
    },
    on: () => options.completion().copilot,
    delay: () => options.completion().copilotIdleDelay,
    insideText: () => options.completion().copilotInsideText,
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
    drawCursors(box);
  };
  // An org editor's copy changes only the rows of the lines that changed,
  // in place of OverType's redraw, which builds the whole copy again.
  const org = options.org
    ? createOrgCopy({
        box,
        preview: editor.preview,
        placeholder: (
          editor as unknown as { placeholderEl: HTMLElement | null }
        ).placeholderEl,
        todo: options.org,
        drawn: () => drawLayers(),
      })
    : null;
  if (org) {
    const overtype = editor as unknown as {
      updatePreview(): void;
      linkTooltip: { destroy(): void } | null;
    };
    overtype.updatePreview = org.redraw;
    // OverType's tooltip of a Markdown link reads the whole text's links
    // after each edit. Org's links take no tooltip.
    overtype.linkTooltip?.destroy();
    overtype.linkTooltip = null;
    org.redraw();
  }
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
      { resume: () => void insertSnippet(), signal: ended.signal },
    );
  }

  /** C-c n i: the link of a note that Robert picks goes in at the cursor (note-commands.ts). */
  function insertNoteLinks(): void {
    const refusal = options.refusal();
    if (refusal) {
      echo(refusal, true);
      return;
    }
    const owner = options.owner();
    insertNoteLink(
      box,
      options.org !== undefined,
      () => options.owner() === owner && !options.refusal(),
      ended.signal,
    );
  }

  async function insertSnippet(): Promise<void> {
    const refusal = options.refusal();
    if (refusal) return echo(refusal, true);
    const owner = options.owner();
    try {
      await loadSnippets();
    } catch (err) {
      const why = errorMessage(err);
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
    setPadding,
    org,
    get scrollTop() {
      return box.scrollTop;
    },
    set scrollTop(top) {
      box.scrollTop = top;
      editor.preview.scrollTop = box.scrollTop;
    },
    destroy() {
      ended.abort();
      resized.disconnect();
      cancelAnimationFrame(fitting);
      copilot.dismiss();
      editor.destroy();
    },
    reset() {
      completion.reset();
      copilot.dismiss();
      fields.end();
      others = { at: 0, words: NO_WORDS };
      if (document.activeElement === box) loadOthers();
    },
    newline(arg?: PrefixArg) {
      if (document.activeElement !== box) return;
      if (hasPrefixArg(arg)) {
        const n = checkedNonNegative(arg, "newline");
        if (n === undefined || n === 0) return;
        document.execCommand("insertText", false, "\n".repeat(n));
        return;
      }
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
    insertNoteLinks,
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
                const why = errorMessage(err);
                echo(`Making the snippet failed: ${why}`);
              }
            },
          };
        },
      });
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
    completeFile() {
      completion.listFiles();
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

/** The empty prompt box's text, unless the panel names another. */
const PLACEHOLDER = "Prompt for this agent.";

export function createAgentPanel(options: {
  /** Shows a failed send whose agent the panel no longer shows. */
  notice: (text: string) => void;
  /**
   * Learns of each prompt as it sets off, with its text trimmed. `reached`
   * turns true once the agent's harness took the prompt: at the send's
   * answer, or for a prompt that the runner queued, once the queue lets it
   * go. It turns false for a failed send and for a prompt
   * that a take-out, a stop, or a rewind moved into the box.
   */
  onPrompt?: (prompt: Prompt, reached: Promise<boolean>) => void;
  /**
   * Learns when stopping an unanswered turn automatically rewound the
   * agent's last prompt back into the box, so the conversation page can
   * fold the prompt and clear any pending "sent" mark.
   */
  onStopRewind?: (rewound: { at: number; text: string }) => void;
  /**
   * Learns whether RET sends (immediate-send), at the start and at each
   * change, so a page can name RET's job next to the box.
   */
  onImmediateSend?: (on: boolean) => void;
  /** The prompt box's height limits: config.yaml's conversation.prompt-min-height and conversation.prompt-max-height. */
  height: PromptHeight;
  /** The root of the panel's buffer, which scrolls: prompt-max-height is a part of its height. */
  root: HTMLElement;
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
  /** The empty prompt box's text, by default "Prompt for this agent." */
  placeholder?: string;
  /**
   * Text that goes before each prompt that the panel sends, but not before
   * a command or a skill, which must start the prompt. Clippy's box sends
   * the tab's view block this way (CLIPPY.org).
   */
  prefix?: () => string;
  /**
   * Asks side questions: /btw in the prompt box, and the side chat's box
   * above it, whose open chat the box asks (side.ts).
   */
  side?: boolean;
  /** Starts a branch, as the page's F does, for the side chat's Keep as a branch. */
  forkSide?: () => void;
  /**
   * Learns of each change of the panel's blocks, which the page selects: a
   * render of the side chat's box, and the question form's question as it
   * shows, hides, or changes.
   */
  blocksChanged?: () => void;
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
  /**
   * Ends the panel: its editor, its listeners outside its element, its
   * timers, and its part of the reload's snapshot, and takes its element
   * off the page. A prompt, a stop, or a rewind on its way still ends.
   */
  signal?: AbortSignal;
}): AgentPanel {
  // The echo area while the panel lives (see keyboard.ts's echo).
  const echo = (text: string, stay = false) =>
    showEcho(text, stay, options.signal);
  const node = document.createElement("div");
  node.className = "agent-panel";
  // Static markup only: nothing from an agent goes in here.
  node.innerHTML = `
    <form class="prompt-form" hidden>
      <div class="prompt-images"></div>
      <div class="prompt-box">
        <div class="prompt-editor"></div>
        ${options.recommendButton ? `<button type="button" class="icon recommend" title="${RECOMMEND}" aria-label="${RECOMMEND}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.spark}</svg></button>` : ""}
        <div class="prompt-buttons">
          ${ACCEPT_BUTTON}
          <button type="button" class="icon attach" title="Attach files" aria-label="Attach files"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.paperclip}</svg></button>
          <input type="file" class="attach-input" multiple hidden />
          <button type="button" class="icon stop" title="Stop the agent's turn" aria-label="Stop the agent's turn" hidden><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.stop}</svg></button>
          <button type="submit" class="icon send" title="Send" aria-label="Send"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.send}</svg></button>
        </div>
      </div>
      <div class="queue-actions" hidden>
        <span class="queue-count muted"></span>
        <button type="button" class="steer-queue" title="Send all queued prompts into the running turn as steering messages (C-c s)">Steer all</button>
      </div>
      <ul class="queue" aria-label="Queued prompts" hidden></ul>
      <button type="button" class="queue-more" hidden></button>
      <p class="staged muted" hidden></p>
    </form>
    <p class="result" role="status"></p>
    <p class="toast sent-notice" role="status"></p>`;
  const part = <T extends HTMLElement>(selector: string) =>
    node.querySelector(selector) as T;
  const promptForm = part<HTMLFormElement>("form.prompt-form");
  const sendButton = part<HTMLButtonElement>("button.send");
  const recommendButton =
    node.querySelector<HTMLButtonElement>("button.recommend");
  const attachmentRow = part("div.prompt-images");
  const attachButton = part<HTMLButtonElement>("button.attach");
  const fileInput = part<HTMLInputElement>("input.attach-input");
  const stopButton = part<HTMLButtonElement>("button.stop");
  const stagedNote = part("p.staged");
  const queueActions = part("div.queue-actions");
  const queueCount = part("span.queue-count");
  const steerQueueButton = part<HTMLButtonElement>("button.steer-queue");
  const queueList = part("ul.queue");
  const queueMore = part<HTMLButtonElement>("button.queue-more");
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
  const questionForm = createQuestionForm({
    submit: (answers) => void sendAnswer({ answers }),
    chat: () => void sendAnswer({ chat: true }),
    say: (text) => {
      result.textContent = text;
    },
    changed: () => {
      const callId = questionForm.callId();
      if (!agent || callId === null) return;
      const was = answers.get(agentKey());
      storeAnswers(agentKey(), {
        callId,
        fields: questionForm.fields(),
        sent: was?.callId === callId && was.sent,
      });
    },
    machine: () => agent?.machine,
    shown: () => options.blocksChanged?.(),
  });
  promptForm.before(questionForm.node);
  const sideBox = options.side
    ? createSideBox({
        changed: () => {
          showSideMode();
          options.blocksChanged?.();
        },
        fork: options.forkSide,
        copy: (text) =>
          copyToClipboard(text).then(
            () =>
              echo(`Copied ${text.length.toLocaleString("en-US")} characters`),
            (err) =>
              echo(`Could not copy the side questions: ${errorMessage(err)}`),
          ),
        machine: () => agent?.machine,
        signal: options.signal,
      })
    : null;
  if (sideBox) promptForm.before(sideBox.node);
  /** The agent's turn count, as the last update named it, for the side chat. */
  let turns = 0;

  /** The agent the panel shows, with its last state and program. */
  let agent: {
    machine: string;
    pane: string;
    status: AgentStatus | null;
    program: string | undefined;
  } | null = null;
  /** When broadcasting from the overview, the marked agents that receive the prompt. */
  let broadcast: { machine: string; pane: string; name?: string }[] | null =
    null;
  const BROADCAST_KEY = "ama:broadcast";
  /** The question that the blocked agent waits on. */
  let asked: PendingQuestion | RequestView | null = null;
  /** The call ID of the question whose form hid while it had the focus. */
  let refocus: string | null = null;
  /** Each agent's last prompt box cursor and selection in this panel. */
  const selections = new Map<string, FieldSelection>();
  /** The draft attachments of the agent that the panel shows, as stored. */
  let attachments: Attachment[] = [];
  /** The attachments that show above the box, in the order of their placeholders. */
  let shown: Attachment[] = [];
  /**
   * The highest number that a paste gave out since open(). The file of a
   * paste still on its way is in no list yet, and its placeholder may be
   * gone, as after an undo.
   */
  let given = 0;
  /** The send that runs now steers (steer). */
  let steering = false;
  /** The prompts that the runner's agent queued, as the last update named them. */
  let queue: QueuedPrompt[] = [];
  /** Whether the queue list shows all its prompts, not only the first QUEUE_SHOWN. */
  let queueOpen = false;
  /** The record's write that `queue` comes from, or 0 before the first update. */
  let queueRev = 0;
  let height = options.height;
  /** Dock height override from the conversation page, or null for config alone. */
  let dockHeight: { max: number } | { fixed: number } | null = null;
  /** A recommended reply is on its way. */
  let recommending = false;

  // The two buttons on top of each other, 6 px from the box's edges and 4 px
  // apart (style.css), or one line without the recommend button.
  const floorPromptHeight = () =>
    Math.max(
      fontSize * LINE_HEIGHT + 2 * padding,
      recommendButton ? 2 * (touch ? 44 : 22) + 4 + 2 * 6 : 0,
    );
  // The lines of prompt-min-height, or the buttons' minimum.
  const minPromptHeight = () =>
    Math.max(
      height.min * fontSize * LINE_HEIGHT + 2 * padding,
      floorPromptHeight(),
    );
  const configuredMaxHeight = () =>
    (options.root.clientHeight * height.max) / 100;

  const agentKey = () =>
    agent
      ? `${agent.machine}/${agent.pane}`
      : broadcast?.length
        ? BROADCAST_KEY
        : "";

  /** The prompt box's padding on the right, clear of the buttons: Send and the paperclip, and Stop between them while it shows. */
  const paddingFor = (stop: boolean) =>
    `${padding}px ${(touch ? 56 : 34) + (touch ? 48 : 26) * (stop ? 2 : 1)}px ${padding}px ${padding + 2}px`;
  /** The newest page of the agent's conversation, on the overview, which loads none of its own. */
  let pageEntries: readonly Entry[] = [];
  /** The entries of the agent's conversation that the panel knows. */
  const conversationEntries = () => options.entries?.() ?? pageEntries;
  /** The load of that page. Another agent's ends it, so stepping with M-n leaves no reads behind. */
  let pageLoad = new AbortController();
  /** While the box takes a draft that another panel stored, which it does not store again. */
  let fromOtherPanel = false;
  /** The panel's name in its changes (Change). */
  const self = crypto.randomUUID();
  const text = createTextEditor({
    parent: part("div.prompt-editor"),
    label: "Prompt",
    placeholder: options.placeholder ?? PLACEHOLDER,
    padding: paddingFor(false),
    // Also learns of OverType's own edits, such as a continued list.
    onChange: (value) => {
      if ((agent || broadcast) && !fromOtherPanel)
        storeDraft(agentKey(), value);
      // Only a Send of the unchanged box tries the lost send again.
      if (agent && retries.get(agentKey())?.typed !== value)
        retries.delete(agentKey());
      // The editor calls this once while it starts, before promptBox is set.
      showAttachments(value);
    },
    agent: () => agent,
    entries: conversationEntries,
    completion: options.completion,
    minHeight: () =>
      dockHeight && "fixed" in dockHeight
        ? dockHeight.fixed
        : minPromptHeight(),
    maxHeight: () => {
      if (dockHeight && "fixed" in dockHeight) return dockHeight.fixed;
      const configured = configuredMaxHeight();
      return dockHeight ? Math.min(configured, dockHeight.max) : configured;
    },
    acceptButton: part<HTMLButtonElement>("button.accept"),
    refusal: () =>
      promptForm.hidden
        ? "The agent takes no prompt now"
        : editing.has(agentKey())
          ? EDITING
          : null,
    owner: agentKey,
  });
  const { editor, box: promptBox } = text;

  /** Says in the prompt box whether it asks the open side chat or broadcasts. */
  function showSideMode(): void {
    const side = agent !== null && sideOpen(agentKey());
    const placeholder = broadcast?.length
      ? `Prompt for ${broadcast.length} marked ${broadcast.length === 1 ? "agent" : "agents"}.`
      : side
        ? "Side question about the conversation, not kept in it. C-c b sets it aside."
        : (options.placeholder ?? PLACEHOLDER);
    promptBox.placeholder = placeholder;
    const shown = node.querySelector(".overtype-placeholder");
    if (shown) shown.textContent = placeholder;
    promptForm.classList.toggle("side-mode", side);
    showPromptForm();
  }

  /**
   * Shows the prompt form while the agent lives, while broadcasting, and while
   * it is blocked only for the open side chat, which the box then asks. A box
   * that hides with the focus gives it to the question form.
   */
  function showPromptForm(): void {
    if (broadcast?.length) {
      promptForm.hidden = false;
      return;
    }
    const status = agent?.status ?? null;
    const side = sideBox !== null && agent !== null && sideOpen(agentKey());
    promptForm.hidden = status === null || (status === "blocked" && !side);
    if (promptForm.hidden && promptForm.contains(document.activeElement))
      questionForm.focus();
  }
  part("div.prompt-box").before(text.completion.node);
  const readSelection = (): FieldSelection | undefined => {
    if (!promptBox.value) return undefined;
    const direction = promptBox.selectionDirection;
    return {
      start: promptBox.selectionStart,
      end: promptBox.selectionEnd,
      ...(direction && direction !== "none" ? { direction } : {}),
    };
  };
  // Another panel of this document or of another tab changed what this one
  // shows (CHANGES_CHANNEL). The box follows its agent's draft, so a prompt
  // sent in the other panel leaves no copy here to send again.
  const channel = new BroadcastChannel(CHANGES_CHANNEL);
  channel.addEventListener("message", ({ data }: MessageEvent<Change>) => {
    if (data.from === self) return;
    if (data.part === "immediate-send") return showImmediateSend();
    if ((!agent && !broadcast) || data.key !== agentKey()) return;
    if (data.part === "draft") followDraft();
    else if (data.part === "staged") showStaged();
    else if (data.part === "attachments") void updateAttachments(data.key);
    else if (data.part === "editing") showEditing();
    else if (data.part === "answers") showAnswers();
    else showStop();
  });
  /**
   * Takes the draft that another panel stored. It stores nothing and tells
   * nothing: storing it again would put back an older text while typing
   * goes on there, since its changes come one by one.
   */
  function followDraft(): void {
    const draft = loadDraft(agentKey());
    if (draft === promptBox.value) return;
    fromOtherPanel = true;
    editor.setValue(draft);
    fromOtherPanel = false;
  }
  /** Stores an agent's draft and tells the other panels. */
  function storeDraft(key: string, text: string): void {
    if (saveDraft(key, text)) tell({ from: self, part: "draft", key });
  }
  /** Stores an agent's staged prompts and tells the other panels. */
  function storeStaged(key: string, list: string[]): void {
    saveStaged(key, list);
    tell({ from: self, part: "staged", key });
  }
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
  // line instead: the box keeps the key from the page's keys, unless it
  // ends a key sequence such as C-c RET.
  promptBox.addEventListener("keydown", (e) => {
    if (keyName(e) === "RET" && !immediateSend() && !sequencePending())
      e.stopPropagation();
  });
  const sendTitle = () =>
    broadcast?.length
      ? `Send to ${broadcast.length} marked ${broadcast.length === 1 ? "agent" : "agents"} (${immediateSend() ? "RET" : "C-c C-c"})`
      : immediateSend()
        ? "Send (RET)"
        : "Send (RET starts a new line)";
  /**
   * The Send button is filled while RET presses it, and only an outline
   * while immediate-send is off (style.css). Its title says what RET does,
   * and so does the page (onImmediateSend).
   */
  function showImmediateSend(): void {
    sendButton.classList.toggle("outline", !immediateSend());
    if (!sendButton.classList.contains("sent")) sendButton.title = sendTitle();
    options.onImmediateSend?.(immediateSend());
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
    tell({ from: self, part: "immediate-send" });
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
        else storeDraft(key, drop(loadDraft(key)));
      });
    reading.set(key, Promise.all([reading.get(key), read]));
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
    promptBox.focus();
    promptBox.setSelectionRange(start, end);
    markInsertion(promptBox);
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
      if (change) tell({ from: self, part: "attachments", key });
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
    promptBox.focus();
    promptBox.select();
    // As in insertPlaceholders. An empty text inserts nothing, so it deletes.
    if (text) document.execCommand("insertText", false, text);
    else document.execCommand("delete");
  });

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

  /**
   * Shows the Stop button while the agent works. It spins while its stop
   * waits. Stop, Send, and a rewind wait for each other, so a prompt on its
   * way cannot reach the queue after a stop emptied it.
   */
  function showStop(): void {
    const shows = agent?.status === "working";
    const waits = stopping.has(agentKey());
    const stopWait = stopPending.has(agentKey());
    const sends = sending.has(agentKey());
    const rewinds = rewinding.has(agentKey());
    // The text keeps clear of the button.
    if (stopButton.hidden === shows) text.setPadding(paddingFor(shows));
    // The browser takes the focus off a button that hides or is disabled,
    // and the keys would go to the list, where letters are commands. Not on
    // a touch screen, where the focus brings up the keyboard.
    const leaves = !shows || waits || stopWait || sends || rewinds;
    if (leaves && document.activeElement === stopButton && !touch)
      promptBox.focus();
    stopButton.hidden = !shows;
    sendButton.disabled = sends || waits || stopWait || rewinds;
    stopButton.disabled = waits || stopWait || sends || rewinds;
    stopButton.classList.toggle("waiting", waits);
    const label = waits ? "Stopping…" : "Stop the agent's turn";
    stopButton.title = label;
    stopButton.setAttribute("aria-label", label);
    part("button.stop svg").innerHTML = waits ? ICONS.refresh : ICONS.stop;
  }

  /** Shows a change of the agent's sending state, here and in the other panels. */
  function sendingChanged(key: string): void {
    showStop();
    tell({ from: self, part: "sending", key });
  }

  function endStop(key: string): void {
    clearTimeout(stopping.get(key));
    stopping.delete(key);
    sendingChanged(key);
  }

  /**
   * Puts text after an agent's draft, also when the panel shows another
   * agent. While the prompt is open in the editor, the text waits for it.
   */
  function putText(key: string, text: string): void {
    const moved = editing.get(key);
    if (moved !== undefined) {
      editing.set(key, addText(moved, text));
      return;
    }
    const next = addText(loadDraft(key), text);
    storeDraft(key, next);
    if (agentKey() === key) {
      editor.setValue(next);
      markInsertion(promptBox, next.length - text.length);
    }
  }

  /**
   * Stops the agent's turn through its runner. The answer holds the prompts
   * that the agent's queue held, and they come into this box. The button
   * spins until the agent's state changes, or for WAIT_MS at most.
   */
  async function stopTurn(): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    if (stopping.has(key) || stopPending.has(key)) return;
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
    const { machine, pane } = agent;
    let late = false;
    const timer = setTimeout(() => {
      endStop(key);
      late = true;
      if (agentKey() !== key || agent?.status !== "working") return;
      result.textContent = `The agent still works ${WAIT_MS / 1000} s after Stop.`;
    }, WAIT_MS);
    stopping.set(key, timer);
    stopPending.add(key);
    sendingChanged(key);
    result.textContent = "Stopping…";
    let reply: Record<string, unknown> | undefined;
    let error: string | undefined;
    takeOutStarts(key);
    try {
      reply = await postJson(agentUrl(machine, pane, "stop"), {
        id: crypto.randomUUID(),
        at: Date.now(),
      });
    } catch (err) {
      if (stopping.get(key) === timer) endStop(key);
      error = errorMessage(err);
      if (err instanceof AnswerError) reply = err.reply;
    } finally {
      stopPending.delete(key);
      sendingChanged(key);
    }
    const rewound = stopRewind(reply?.rewound);
    const rewindErr = stringField(reply, "rewindError");
    const moved = Array.isArray(reply?.prompts)
      ? queuedPrompt(reply.prompts)
      : null;
    takeOutEnds(key);
    if (rewound) {
      options.onStopRewind?.({ at: rewound.at, text: rewound.text });
      await putPrompt(key, {
        text: rewound.text,
        images: rewound.images,
        files: [],
      });
    }
    if (moved) await putPrompt(key, moved);
    if ((rewound || moved) && agentKey() === key && !touch) {
      promptBox.focus();
      promptBox.setSelectionRange(
        promptBox.value.length,
        promptBox.value.length,
      );
    }
    if (error === undefined) {
      if (!late && agentKey() === key) {
        const missing = rewound?.missingImages
          ? ` ${rewound.missingImages} of its images did not load, so they are not in the box.`
          : "";
        const back =
          rewound && moved
            ? " The prompt and queued prompts are in this box now."
            : rewound
              ? " The prompt is in this box now."
              : moved
                ? " The queued prompts are in this box now."
                : "";
        const failed =
          !rewound && rewindErr
            ? ` Could not rewind the prompt: ${sentence(rewindErr)}`
            : "";
        result.textContent = `Stopped.${back}${missing}${failed}`;
      }
    } else if (agentKey() !== key) {
      options.notice(`Stopping ${pane} failed: ${sentence(error)}`);
    } else {
      result.textContent = `Stop failed: ${sentence(error)}`;
    }
  }

  /**
   * The prompts that a runner's queue held, as one prompt for the box, or
   * null for none. A prompt that this panel sent keeps its images and files.
   */
  function queuedPrompt(list: unknown[]): Prompt | null {
    const prompts = list.flatMap((item): Prompt[] => {
      const { id, text } = (item ?? {}) as Partial<QueuedPrompt>;
      if (typeof text !== "string") return [];
      const sent = typeof id === "string" ? queuedSent.get(id) : undefined;
      if (!sent) return [{ text, images: [], files: [] }];
      queuedSent.delete(id as string);
      sent.reached(false);
      return [sent.prompt];
    });
    return prompts.length ? joinPrompts(prompts) : null;
  }

  /**
   * Lets each prompt of queuedSent go once the shown agent's queue no
   * longer holds it, in a record from the write that queued it on: the
   * runner handed it to the harness. An older record may not hold it yet.
   */
  function followQueue(): void {
    for (const [id, sent] of queuedSent) {
      if (sent.agent !== agentKey() || queueRev < sent.rev) continue;
      if (takingOut.has(sent.agent) || queue.some((p) => p.id === id)) continue;
      queuedSent.delete(id);
      sent.reached(true);
    }
  }

  /** Holds the agent's queued prompts until the answer of a stop, a rewind, or a take-out (takingOut). */
  function takeOutStarts(key: string): void {
    takingOut.set(key, (takingOut.get(key) ?? 0) + 1);
  }

  /** Ends takeOutStarts's hold, once queuedPrompt took the answer's prompts. */
  function takeOutEnds(key: string): void {
    const left = (takingOut.get(key) ?? 1) - 1;
    if (left) takingOut.set(key, left);
    else takingOut.delete(key);
    followQueue();
  }

  /** Takes a prompt out of the runner's queue, into the box. */
  async function takeOut(queued: QueuedPrompt): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    const { machine, pane } = agent;
    takeOutStarts(key);
    const error = await post(agentUrl(machine, pane, "dequeue"), {
      prompt: queued.id,
    });
    if (error) {
      takeOutEnds(key);
      result.textContent = `Taking the prompt out failed: ${sentence(error)}`;
      return;
    }
    const back = queuedPrompt([queued]);
    takeOutEnds(key);
    if (back) await putPrompt(key, back);
    if (agentKey() === key)
      result.textContent = "The prompt left the queue. It is in this box now.";
  }

  /** Shows the Steer all line above the queue list while the agent works and a prompt that is not held waits. */
  function showQueueActions(): void {
    const unheld = queue.filter((p) => !p.held).length;
    const show = agent?.status === "working" && unheld > 0;
    queueActions.hidden = !show;
    if (!show) return;
    queueCount.textContent = `${unheld} queued`;
    steerQueueButton.disabled = steeringQueue.has(agentKey());
  }

  /** Sends all non-held queued prompts into the agent's running turn as steering messages. */
  async function steerQueued(): Promise<void> {
    if (!agent) return;
    const key = agentKey();
    if (steeringQueue.has(key)) return;
    if (stopping.has(key) || stopPending.has(key)) {
      result.textContent = "A stop runs. Wait for it to end.";
      return;
    }
    if (rewinding.has(key)) {
      result.textContent = "A rewind runs. Wait for it to end.";
      return;
    }
    const unheld = queue.filter((p) => !p.held);
    if (unheld.length === 0) {
      echo(
        queue.length > 0
          ? "Only held prompts are in the queue. Take them out to send them."
          : "No queued prompts",
      );
      return;
    }
    if (agent.status !== "working") {
      result.textContent =
        "The agent does not work, so there is no running turn to steer.";
      return;
    }
    const { machine, pane } = agent;
    steeringQueue.add(key);
    showQueueActions();
    result.textContent = "Steering queued prompts…";
    let reply: Record<string, unknown> | undefined;
    let error: string | undefined;
    try {
      reply = await postJson(agentUrl(machine, pane, "steer-queue"), {
        id: crypto.randomUUID(),
        at: Date.now(),
      });
    } catch (err) {
      error = errorMessage(err);
      if (err instanceof AnswerError) reply = err.reply;
    } finally {
      steeringQueue.delete(key);
      showQueueActions();
    }
    if (error === undefined) {
      if (agentKey() === key) {
        const steered = Array.isArray(reply?.prompts)
          ? reply.prompts.length
          : unheld.length;
        const failed = Array.isArray(reply?.failed) ? reply.failed.length : 0;
        const failedNote = failed
          ? ` ${failed} could not be sent and stayed held.`
          : "";
        result.textContent = `Steered ${steered} queued ${steered === 1 ? "prompt" : "prompts"} into the running turn.${failedNote}`;
      }
    } else if (agentKey() !== key) {
      options.notice(
        `Steering queued prompts for ${pane} failed: ${sentence(error)}`,
      );
    } else {
      result.textContent = `Steering queued prompts failed: ${sentence(error)}`;
    }
  }

  steerQueueButton.addEventListener("click", () => void steerQueued());

  /** Folds the queue list to its first QUEUE_SHOWN prompts unless Robert opened it, with the button that toggles it. */
  function foldQueue(): void {
    const items = [...queueList.children] as HTMLElement[];
    items.forEach((item, i) => {
      item.hidden = !queueOpen && i >= QUEUE_SHOWN;
    });
    queueMore.hidden = items.length <= QUEUE_SHOWN;
    queueMore.textContent = queueOpen
      ? "less"
      : `more… (${items.length - QUEUE_SHOWN})`;
    queueMore.setAttribute("aria-expanded", String(queueOpen));
  }

  queueMore.addEventListener("click", () => {
    queueOpen = !queueOpen;
    foldQueue();
  });

  /** Shows the runner's queue below the box, each prompt with its take-out button. */
  function showQueue(next: QueuedPrompt[]): void {
    const same = (a: QueuedPrompt, b: QueuedPrompt | undefined) =>
      a.id === b?.id && a.held === b.held;
    if (
      next.length === queue.length &&
      next.every((p, i) => same(p, queue[i]))
    ) {
      showQueueActions();
      return;
    }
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
    foldQueue();
    showQueueActions();
  }

  function rewindWait(): string | null {
    const key = agentKey();
    if (sending.has(key))
      return "A prompt is on its way. Rewind once it arrives.";
    if (stopping.has(key) || stopPending.has(key))
      return "A stop runs. Rewind once it ends.";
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
    rewinding.add(key);
    sendingChanged(key);
    // A rewind of a working agent stops it first, which empties its queue.
    takeOutStarts(key);
    let reply: Record<string, unknown> | undefined;
    let error: string | undefined;
    try {
      reply = await postJson(agentUrl(machine, pane, "rewind"), { at, files });
    } catch (err) {
      error = errorMessage(err);
      if (err instanceof AnswerError) reply = err.reply;
    } finally {
      rewinding.delete(key);
      sendingChanged(key);
    }
    // The answer holds the prompt's text once the rewind happened, and the
    // prompts that the queue held once a stop of the working agent took
    // them out, also when the rewind failed.
    const text = stringField(reply, "text");
    const moved = Array.isArray(reply?.prompts)
      ? queuedPrompt(reply.prompts)
      : null;
    takeOutEnds(key);
    // Claude Code and Codex record each image as a mark in the text, in the
    // images' order, so the marks become the draft's placeholders.
    if (text !== null) await putPrompt(key, { text, images, files: [] });
    if (moved) await putPrompt(key, moved);
    if ((text !== null || moved) && agentKey() === key) {
      promptBox.focus();
      promptBox.setSelectionRange(
        promptBox.value.length,
        promptBox.value.length,
      );
    }
    return { error, rewound: text !== null };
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

  stopButton.addEventListener("click", () => void stopTurn());

  /** Sends the answers, or the pick of "Chat about this". */
  async function sendAnswer(
    body: { answers: Answer[] } | { chat: true },
  ): Promise<void> {
    if (!agent || !asked) return;
    const key = agentKey();
    const { machine, pane } = agent;
    const { callId } = asked;
    // Another panel of the agent sent it, and this one has not heard yet.
    const was = answers.get(key);
    if (was?.callId === callId && was.sent) return;
    storeAnswers(key, { callId, fields: questionForm.fields(), sent: true });
    result.textContent = "";
    showSent("Sending the answer…");
    const error = await act(machine, pane, "answer", { callId, ...body });
    const now = answers.get(key);
    if (error && now?.callId === callId)
      storeAnswers(key, { ...now, sent: false });
    showResult(key, pane, error, "Sent the answer.");
  }

  /** Stores an agent's answers, tells the other panels, and shows them. */
  function storeAnswers(key: string, begun: Answers): void {
    answers.set(key, begun);
    tell({ from: self, part: "answers", key });
    if (agentKey() === key) showAnswers();
  }

  /** Shows the answers that a panel of the agent began to the question that the form shows, and whether they went. */
  function showAnswers(): void {
    const begun = answers.get(agentKey());
    if (begun?.callId !== questionForm.callId()) return;
    questionForm.fill(begun.fields);
    questionForm.setSent(begun.sent);
  }

  /** Keeps the box read-only while its agent's prompt is open in $EDITOR. */
  function showEditing(): void {
    promptBox.readOnly = editing.has(agentKey());
  }

  async function editPrompt(pane: string): Promise<void> {
    const key = agentKey();
    editing.set(key, "");
    tell({ from: self, part: "editing", key });
    showEditing();
    echo(EDITING, true);
    let reply: { text?: string; error?: string };
    try {
      reply = await postJson("/api/edit", { text: promptBox.value });
    } catch (err) {
      reply = { error: errorMessage(err) };
    }
    const moved = editing.get(key);
    editing.delete(key);
    echo("");
    if (reply.text !== undefined) {
      storeDraft(key, reply.text);
      if (agentKey() === key) editor.setValue(reply.text);
    }
    if (moved) putText(key, moved);
    tell({ from: self, part: "editing", key });
    showEditing();
    if (agentKey() === key) promptBox.focus();
    showResult(key, pane, reply.error, "");
  }

  async function recommendReply(): Promise<void> {
    const key = agentKey();
    if (editing.has(key)) return echo(EDITING, true);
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
      reply = { error: errorMessage(err) };
    }
    recommending = false;
    if (recommendButton) recommendButton.disabled = false;
    if (agentKey() !== key) return;
    if (reply.text === undefined) {
      result.textContent = `No reply: ${reply.error}`;
    } else if (promptForm.hidden || editing.has(key)) {
      result.textContent = `The prompt box closed before the reply came: ${reply.text}`;
    } else {
      result.textContent = "";
      // The box keeps its cursor over the focus, so the reply replaces only
      // text that Robert selected. insertText keeps the undo history and sends
      // the input event that OverType redraws and saves the draft on. The reply
      // ends up selected, so typing or a new reply replaces it.
      promptBox.focus();
      const start = promptBox.selectionStart;
      markInsertion(promptBox);
      document.execCommand("insertText", false, reply.text);
      promptBox.setSelectionRange(start, promptBox.selectionEnd);
    }
  }
  recommendButton?.addEventListener("click", () => void recommendReply());

  /** Cancels an in-flight M-r fetch when another starts, the agent changes, or the panel unmounts. */
  let promptSearch: AbortController | null = null;

  /**
   * The prompts sent in the agent's folder and below it, or with `all` in
   * every folder, on the agent's machine and in every harness, newest first
   * (src/conversation/history.ts). In the palette, M-r switches between the
   * two lists and keeps the typed words.
   */
  async function searchPrompts(all: boolean): Promise<void> {
    if (!agent) return;
    promptSearch?.abort();
    const controller = new AbortController();
    promptSearch = controller;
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
      const res = await fetch(url, { signal: controller.signal });
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
      history = reply;
    } catch (err) {
      if (controller.signal.aborted) return;
      const why = errorMessage(err);
      return echo(`Reading the prompts failed: ${why}`);
    } finally {
      if (promptSearch === controller) promptSearch = null;
    }
    if (controller.signal.aborted) return;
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
        signal: options.signal,
      },
    );
  }

  /**
   * The walk of M-↑ and M-↓ through the prompts of the agent's conversation
   * (stepSentPrompts): its agent, the prompts, newest first, the one that
   * the box shows, or -1 for the draft, the box's text when the walk began.
   * A send, the walk's way back to the draft, and another agent end it.
   */
  let walk: {
    key: string;
    prompts: string[];
    at: number;
    draft: string;
  } | null = null;

  function stepSentPrompts(step: 1 | -1): void {
    const key = agentKey();
    if (walk?.key !== key) {
      // The prompts that the page loaded, each text once, at its newest.
      const prompts = conversationEntries()
        .flatMap((e) => (e.kind === "prompt" ? [e] : []))
        .sort((a, b) => b.at - a.at || b.n - a.n)
        .map((e) => e.text);
      walk = {
        key,
        prompts: [...new Set(prompts)],
        at: -1,
        draft: promptBox.value,
      };
    }
    const at = walk.at + step;
    if (at >= walk.prompts.length) {
      echo("No older prompt");
      return;
    }
    walk.at = at;
    replaceText(walk.prompts[at] ?? walk.draft);
    if (at < 0) walk = null;
  }

  /** Puts `text` in place of the box's text, as an edit, so undo brings the old text back. */
  function replaceText(text: string): void {
    if (promptForm.hidden || editing.has(agentKey())) return;
    if (touch) {
      editor.setValue(text);
      return;
    }
    promptBox.focus();
    promptBox.select();
    markInsertion(promptBox);
    // As in the attachment row's click: insertText keeps the undo history.
    document.execCommand("insertText", false, text);
  }

  function showStaged(): void {
    const count = agent || broadcast ? loadStaged(agentKey()).length : 0;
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
    storeStaged(key, list);
    storeDraft(key, newest);
    if (agentKey() === key) {
      editor.setValue(newest);
      showStaged();
    }
    return held;
  }

  /** Why the box takes no staging now, or null. */
  function stagingWait(): string | null {
    if (promptForm.hidden) return "The agent takes no prompt now";
    if (editing.has(agentKey())) return EDITING;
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
    if (editing.has(key)) return echo(EDITING, true);
    if (broadcast?.length) {
      if (sending.has(key)) return;
      const typed = promptBox.value;
      if (!typed.trim()) return;
      const targets = [...broadcast];
      sending.add(key);
      sendingChanged(key);
      let prompt: Prompt;
      try {
        await reading.get(key);
        const stored = placeholderNumbers(typed).length
          ? await changeAttachments(key, (list) => list)
          : [];
        prompt = placeAttachments(typed, new Map(stored.map((a) => [a.n, a])));
      } catch (err) {
        sending.delete(key);
        sendingChanged(key);
        result.textContent = `Could not read the files: ${err}`;
        return;
      }
      const at = Date.now();
      const bodyText =
        (/^\s*[/$]/.test(prompt.text) ? "" : (options.prefix?.() ?? "")) +
        prompt.text;
      const results = await Promise.all(
        targets.map(async (target) => {
          try {
            await postJson(agentUrl(target.machine, target.pane, "prompt"), {
              ...prompt,
              text: bodyText,
              id: crypto.randomUUID(),
              at,
              mode,
            });
            return undefined;
          } catch (err) {
            return `${target.name ?? target.pane}: ${errorMessage(err)}`;
          }
        }),
      );
      sending.delete(key);
      sendingChanged(key);
      const failed = results.filter((err): err is string => err !== undefined);
      const ok = targets.length - failed.length;
      if (ok > 0) {
        if (loadDraft(key) === typed) storeDraft(key, "");
        if (agentKey() === key) {
          if (promptBox.value === typed) editor.setValue("");
          markSent(true);
        }
        if (!loadDraft(key)) popStaged(key);
        void updateAttachments(key, (list) => {
          const texts = [loadDraft(key), ...loadStaged(key)];
          const named = new Set(texts.flatMap(placeholderNumbers));
          const kept = list.filter((image) => named.has(image.n));
          return kept.length === list.length ? list : kept;
        });
        const verb = mode === "steer" ? "Steered" : "Sent prompt to";
        const noun = ok === 1 ? "agent" : "agents";
        const msg = `${verb} ${ok} marked ${noun}${failed.length ? ` (${failed.length} failed)` : ""}`;
        echo(msg);
        showSent(msg, true);
      }
      if (failed.length) {
        const errText = `Prompt failed: ${failed.join("; ")}`;
        result.textContent = errText;
        options.notice(errText);
      } else {
        result.textContent = "";
      }
      return;
    }
    if (
      !agent ||
      sending.has(key) ||
      stopping.has(key) ||
      stopPending.has(key) ||
      rewinding.has(key)
    )
      return;
    const { machine, pane } = agent;
    const typed = promptBox.value;
    if (!typed.trim()) return;
    const question = sideBox ? sideQuestion(typed, sideOpen(key)) : null;
    if (question !== null) {
      if (question && sideAsking(key)) {
        return echo("The side question's last question waits for its answer");
      }
      storeDraft(key, "");
      editor.setValue("");
      if (!question) {
        if (!sideOpen(key)) toggleSide(key, turns);
        return;
      }
      return void askSide(key, question, turns, (body) =>
        postJson(agentUrl(machine, pane, "side"), body),
      );
    }
    // The harness's own picker has no screen to show on.
    if (
      typed.trim() === "/resume" &&
      options.resume(machine, pane, agent.program)
    ) {
      storeDraft(key, "");
      editor.setValue("");
      return;
    }
    sending.add(key);
    sendingChanged(key);
    // The prompt is the text as it is now, with the images that its
    // placeholders name as stored. A paste on its way stores its image
    // first, and the panel's own list may still be loading.
    // lessismore: two pastes can still leave a placeholder that a send posts
    // as text: one in another tab, whose placeholder shows here before that
    // tab stores the image, and one that fails while this send waits for
    // it. Revisit when a send races such a paste in use.
    let prompt: Prompt;
    try {
      await reading.get(key);
      const stored = placeholderNumbers(typed).length
        ? await changeAttachments(key, (list) => list)
        : [];
      prompt = placeAttachments(typed, new Map(stored.map((a) => [a.n, a])));
    } catch (err) {
      sending.delete(key);
      sendingChanged(key);
      return showResult(key, pane, `Could not read the files: ${err}`, "");
    }
    // The prompt as the reader records it, trimmed, for onPrompt.
    const mark = { ...prompt, text: prompt.text.trim() };
    const retry = retries.get(key);
    const made =
      retry?.typed === typed
        ? retry
        : { typed, id: crypto.randomUUID(), at: Date.now() };
    retries.set(key, made);
    const { id, at } = made;
    const reached = Promise.withResolvers<boolean>();
    options.onPrompt?.(mark, reached.promise);
    const { error, queued } = await postJson<{
      queued?: { id: string; rev: number };
    }>(agentUrl(machine, pane, "prompt"), {
      ...prompt,
      text:
        (/^\s*[/$]/.test(prompt.text) ? "" : (options.prefix?.() ?? "")) +
        prompt.text,
      id,
      at,
      mode,
    }).then(
      ({ queued }) => {
        retries.delete(key);
        return { error: undefined, queued };
      },
      (err) => {
        if (err instanceof AnswerError && err.status < 500) retries.delete(key);
        return { error: errorMessage(err), queued: undefined };
      },
    );
    // A prompt that the runner queued reaches the agent when the queue
    // lets it go (followQueue), which may have happened already.
    if (queued) {
      queuedSent.set(queued.id, {
        agent: key,
        prompt: mark,
        rev: queued.rev,
        reached: reached.resolve,
      });
      followQueue();
    } else reached.resolve(!error);
    sending.delete(key);
    sendingChanged(key);
    // Keep anything typed or added while the prompt was on its way, and the
    // attachments that it and the staged prompts name.
    if (!error && loadDraft(key) === typed) storeDraft(key, "");
    if (!error && agentKey() === key) {
      if (promptBox.value === typed) editor.setValue("");
      markSent(true);
    }
    if (!error && walk?.key === key) walk = null;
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
    // Both forms show while a blocked agent's side chat is open.
    const answering = questionForm.node.contains(document.activeElement);
    if (!promptForm.hidden && !answering) promptForm.requestSubmit();
    else if (!questionForm.node.hidden) questionForm.node.requestSubmit();
  }

  options.signal?.addEventListener("abort", () => {
    // A send on its way then stores its draft for no shown agent, as when
    // the panel switched to another one. Its queued prompts stay in
    // queuedSent, so another panel of the agent lets them go, and a stop, a
    // rewind, or a take-out there still brings back their images.
    agent = null;
    broadcast = null;
    promptSearch?.abort();
    text.destroy();
    channel.close();
    pageLoad.abort();
    questionForm.clear();
    clearTimeout(sentNoticeTimer);
    clearTimeout(sentTimer);
    node.remove();
  });

  return {
    node,
    open(next, selection) {
      if (agent || broadcast) {
        const current = readSelection();
        if (current) selections.set(agentKey(), current);
        else selections.delete(agentKey());
      }
      broadcast = null;
      agent = next && {
        ...next,
        status: null,
        program: undefined,
      };
      promptSearch?.abort();
      promptSearch = null;
      asked = null;
      queueRev = 0;
      queueOpen = false;
      showQueue([]);
      refocus = null;
      questionForm.clear();
      const draft = agent ? loadDraft(agentKey()) : "";
      editor.setValue(draft);
      const saved =
        selection ?? (agent ? selections.get(agentKey()) : undefined);
      if (saved && draft) {
        const start = Math.min(saved.start, draft.length);
        const end = Math.min(saved.end, draft.length);
        promptBox.setSelectionRange(start, end, saved.direction);
      } else {
        promptBox.setSelectionRange(draft.length, draft.length);
      }
      attachments = [];
      given = 0;
      showAttachments(promptBox.value);
      if (agent) void updateAttachments(agentKey());
      showStaged();
      sideBox?.show(agent ? agentKey() : null);
      pageEntries = [];
      pageLoad.abort();
      text.reset();
      if (document.activeElement === promptBox) loadPage();
      showEditing();
      result.textContent = "";
      showSent("");
      markSent(false);
      showSideMode();
      showImmediateSend();
      showStop();
    },
    openBroadcast(targets) {
      const next = targets?.length ? [...targets] : null;
      if (!next) {
        if (!broadcast) return;
        const current = readSelection();
        if (current) selections.set(BROADCAST_KEY, current);
        else selections.delete(BROADCAST_KEY);
        broadcast = null;
        showPromptForm();
        return;
      }
      const already = broadcast !== null;
      if (agent) {
        const current = readSelection();
        if (current) selections.set(agentKey(), current);
        else selections.delete(agentKey());
      }
      agent = null;
      broadcast = next;
      if (!already) {
        promptSearch?.abort();
        promptSearch = null;
        asked = null;
        queueRev = 0;
        queueOpen = false;
        showQueue([]);
        refocus = null;
        questionForm.clear();
        questionForm.node.hidden = true;
        const draft = loadDraft(BROADCAST_KEY);
        editor.setValue(draft);
        const saved = selections.get(BROADCAST_KEY);
        if (saved && draft) {
          const start = Math.min(saved.start, draft.length);
          const end = Math.min(saved.end, draft.length);
          promptBox.setSelectionRange(start, end, saved.direction);
        } else {
          promptBox.setSelectionRange(draft.length, draft.length);
        }
        attachments = [];
        given = 0;
        showAttachments(promptBox.value);
        void updateAttachments(BROADCAST_KEY);
        showStaged();
        sideBox?.show(null);
        pageEntries = [];
        pageLoad.abort();
        text.reset();
        showEditing();
        result.textContent = "";
        showSent("");
        markSent(false);
      }
      showSideMode();
      showImmediateSend();
      showStop();
    },
    selection: readSelection,
    update(status, question, program, runner) {
      if (!agent) return;
      queueRev = runner?.rev ?? 0;
      turns = runner?.turns ?? 0;
      sideBox?.setTurns(turns);
      showQueue(runner?.queue ?? []);
      followQueue();
      const blocked = status === "blocked";
      const next = blocked ? question : null;
      // A new question gets a fresh form. The same one keeps its picks.
      const focused = questionForm.node.contains(document.activeElement);
      // A new question takes the focus from the prompt box when the box
      // hides for it (showPromptForm), so the form's keys apply at once, as
      // after a page load.
      if (next && next.callId !== questionForm.callId()) {
        questionForm.show(next);
        showAnswers();
      }
      asked = next;
      agent.status = status;
      agent.program = program;
      showQueueActions();
      // The stop took, or the agent stopped by itself.
      if (status !== "working" && stopping.has(agentKey())) endStop(agentKey());
      if (questionForm.node.hidden !== (asked === null)) {
        questionForm.node.hidden = asked === null;
        options.blocksChanged?.();
      }
      showStop();
      showPromptForm();
      // Two changes take the focus out of the form while Robert works in
      // it. A new question replaces its content: the agent can ask again
      // before the dashboard sees it stop waiting. And a flicker of the
      // status hides the form until the same question comes back. The form
      // takes the focus back, unless Robert moved it elsewhere.
      const form = questionForm.node;
      if (form.hidden) {
        if (focused) refocus = questionForm.callId();
      } else {
        const away = !form.contains(document.activeElement);
        const onPage = document.activeElement === document.body;
        const back = refocus === questionForm.callId() && onPage;
        if (away && (focused || back)) questionForm.focus();
        refocus = null;
      }
    },
    focus(at) {
      if (agent?.status !== "blocked") promptBox.focus();
      else if (!questionForm.node.hidden) questionForm.focus(at);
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
      if (agent && !editing.has(agentKey())) void editPrompt(agent.pane);
      return true;
    },
    recommendReply() {
      if (promptForm.hidden) echo("The agent takes no prompt now");
      else void recommendReply();
    },
    searchPrompts() {
      if (promptForm.hidden) echo("The agent takes no prompt now");
      else if (editing.has(agentKey())) echo(EDITING, true);
      else void searchPrompts(false);
    },
    insertConversation() {
      if (!agent || promptForm.hidden)
        return echo("The agent takes no prompt now");
      const key = agentKey();
      if (editing.has(key)) return echo(EDITING, true);
      // The entries of the buffer menu (buffer-menu.ts), plus log links from
      // /api/status loaded lazily, so Robert can insert agent or log links.
      const now = Date.now();
      type InsertItem = {
        label: string;
        section: string;
        url: string;
        chip?: { text: string; status?: string };
        unread?: boolean;
        labels?: { name: string; ai: boolean }[];
        aside?: string;
        detail?: string;
      };
      const agentItem = (
        section: string,
        { name, entry }: AgentEntry,
      ): InsertItem => ({
        ...entry,
        section,
        url: blockLink(name),
      });
      const open = openAgentEntries(now).map((a) => agentItem("Agents", a));
      let closedItems: InsertItem[] = [];
      let logItems: InsertItem[] = [];
      const allItems = () => [...open, ...closedItems, ...logItems];
      const menu = openActions(
        open,
        "Insert agent or log links",
        [
          {
            label: "Insert into prompt",
            run(chosen) {
              if (key !== agentKey() || promptForm.hidden || editing.has(key))
                return;
              promptBox.focus();
              markInsertion(promptBox);
              const links = chosen.map((item) =>
                markdownLink(item.label, item.url),
              );
              document.execCommand("insertText", false, links.join(", "));
            },
          },
        ],
        { signal: options.signal },
      );
      closedAgentEntries(now, false).then(
        (closed) => {
          closedItems = closed.map((a) => agentItem("Closed", a));
          updatePalette(menu, allItems());
        },
        (err) => {
          if (updatePalette(menu))
            echo(`Could not list the closed agents: ${errorMessage(err)}`);
        },
      );
      fetch("/api/status", { signal: options.signal })
        .then(async (res) => {
          if (!res.ok) return;
          const snap = (await res.json().catch(() => undefined)) as
            | StatusSnapshot
            | undefined;
          if (!snap) return;
          const logs: InsertItem[] = [];
          const pushLog = (
            label: string,
            rawUrl: string,
            chipText: string,
            aside?: string,
            detail?: string,
          ) => {
            if (!logOfLink(rawUrl)) return;
            logs.push({
              label,
              section: "Logs",
              url: rawUrl,
              chip: { text: chipText },
              aside,
              detail,
            });
          };
          for (const srv of snap.servers) {
            pushLog(
              `${srv.machine} dashboard server`,
              srv.logLink,
              "Server",
              srv.local ? "local" : "remote",
              srv.unit ?? undefined,
            );
          }
          for (const m of snap.machines) {
            if (!m.local)
              pushLog(`${m.label} SSH watch`, m.watchLogLink, "Watch", m.label);
            pushLog(`${m.label} live history`, m.liveLogLink, "Live", m.label);
          }
          for (const c of snap.clients) {
            pushLog(
              c.kind === "app" ? `Ama app ${c.id}` : `Browser page ${c.id}`,
              c.logLink,
              c.kind === "app" ? "App" : "Page",
              c.connected ? "connected" : "disconnected",
              c.path ?? undefined,
            );
          }
          for (const sub of snap.subsystems) {
            pushLog(
              `${sub.label} subsystem`,
              sub.logLink,
              "Subsystem",
              sub.state,
              sub.detail,
            );
          }
          for (const t of snap.routines) {
            if (t.unit)
              pushLog(
                `${t.machine} routines' timer`,
                t.logLink,
                "Routines",
                t.active ? "active" : "inactive",
                t.unit,
              );
          }
          for (const r of snap.runners) {
            pushLog(
              `${r.name || r.id} · runner log`,
              r.logLink,
              "Runner",
              r.machineLabel,
              r.workspace ?? undefined,
            );
          }
          logItems = logs;
          updatePalette(menu, allItems());
        })
        .catch(() => {
          // Optional: older servers or aborted fetches stay quiet.
        });
    },
    quote(quoted) {
      if (!agent && !broadcast) return;
      const key = agentKey();
      putText(key, quoted);
      if (editing.has(key)) echo(EDITING, true);
      else
        echo(
          promptForm.hidden
            ? "Quoted into the draft"
            : "Quoted into the prompt",
        );
    },
    stepSentPrompts(step) {
      if (
        document.activeElement !== promptBox ||
        promptForm.hidden ||
        editing.has(agentKey()) ||
        (step === -1 && walk?.key !== agentKey())
      )
        return PASS;
      stepSentPrompts(step);
      return undefined;
    },
    insertSnippet: () => void text.insertSnippet(),
    insertNoteLinks: () => text.insertNoteLinks(),
    shiftLines: text.shiftLines,
    newSnippet: text.newSnippet,
    completeWord: text.completeWord,
    completeFile: text.completeFile,
    stagePrompt() {
      const wait = stagingWait();
      if (wait) return echo(wait, wait === EDITING);
      const key = agentKey();
      const text = promptBox.value;
      if (!text.trim()) return echo("The prompt box is empty");
      const list = [...loadStaged(key), text];
      storeStaged(key, list);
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
    takeOutQueued() {
      const newest = queue.at(-1);
      if (!newest) return echo("No queued prompt");
      void takeOut(newest);
    },
    steerQueued() {
      void steerQueued();
    },
    copilot: text.copilotCommands,
    setHeight(next) {
      height = next;
      text.fit();
    },
    promptLimits: () => ({
      min: minPromptHeight(),
      max: configuredMaxHeight(),
      floor: floorPromptHeight(),
    }),
    setDockHeight(next) {
      const clean =
        next === null
          ? null
          : "fixed" in next
            ? { fixed: Math.max(0, Math.round(next.fixed)) }
            : { max: Math.max(0, Math.round(next.max)) };
      const same =
        (clean === null && dockHeight === null) ||
        (clean !== null &&
          dockHeight !== null &&
          ("fixed" in clean && "fixed" in dockHeight
            ? clean.fixed === dockHeight.fixed
            : "max" in clean &&
              "max" in dockHeight &&
              clean.max === dockHeight.max));
      if (same) return;
      dockHeight = clean;
      text.fit();
    },
    toggleSide() {
      if (!sideBox || !agent) return;
      toggleSide(agentKey(), turns);
      // A blocked agent's prompt box shows for the side chat that opened.
      if (sideOpen(agentKey()) && !promptForm.hidden) promptBox.focus();
    },
    closeSide() {
      if (sideBox && agent) closeSide(agentKey());
    },
    sideFork() {
      if (!sideBox || !agent) return null;
      const key = agentKey();
      const kept = sideOpen(key) ? sideForkPrompt(key) : null;
      return kept && { ...kept, close: () => closeSide(key) };
    },
  };
}
