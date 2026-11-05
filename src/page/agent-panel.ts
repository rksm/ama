// The prompt and answer part of an agent's panel. The overview's agent panel
// and the conversation page both show it, so the two cannot drift.
//
// While the agent lives and is not blocked, it shows the prompt form: a draft
// per agent in localStorage, and a Send button that waits while a prompt is
// on its way. The prompt box is OverType's editor, a textarea over a copy of
// its text with the Markdown styled, so it keeps a textarea's typing, undo,
// and keys. The page's panel keys, such as RET, send through send() (see
// keyboard.ts), and C-g opens the prompt in $EDITOR on the server's machine
// through edit().
// A "/" or "$" in the box completes the agent's commands (command-menu.ts).
// An image pasted or dropped into the box goes into the text as a
// placeholder, such as "[Image #1]", at the cursor, as in Claude Code and
// Codex, and shows as a thumbnail above the box. The image itself waits in
// IndexedDB with the draft, and goes with the prompt in its placeholder's
// place (src/view/images.ts).
// While the agent is blocked on a choice question from its transcript, it
// shows the question form (question-form.ts). For any other dialog, and on
// "Show terminal", it shows the answer view: the pane's visible text, key
// buttons, and a field for typed keys. See BRIEF.org, "Agent actions".

import OverType, { type OverTypeInstance } from "overtype";
import { IMAGE_TYPES } from "../conversation/entries.ts";
import type { PendingQuestion } from "../conversation/question.ts";
import type { AgentStatus } from "../herdr/client.ts";
import type { Answer } from "../server/answer.ts";
import type { AgentCommand } from "../server/programs.ts";
import {
  placeholder,
  placeholderNumbers,
  placeImages,
  withoutPlaceholder,
} from "../view/images.ts";
import { renderAnsi } from "./ansi.ts";
import { createCommandMenu } from "./command-menu.ts";
import { ICONS, iconButton } from "./html.ts";
import { echo } from "./keyboard.ts";
import { createQuestionForm } from "./question-form.ts";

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
/** The echo area's text while the prompt is open in $EDITOR. A send repeats it. */
const EDITING =
  "The prompt is open in your editor. Close it there to bring it back.";
/**
 * How long after an answer the panel waits for the agent to stop waiting,
 * before it shows the terminal. The dashboard polls Herdr for status changes
 * every 2 s on this machine, but every 10 s on a saved machine.
 */
const ANSWER_WAIT_MS = 12_000;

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
 * The draft's images live in IndexedDB under the same key as its text: an
 * image can take megabytes, more than localStorage holds. IndexedDB sends
 * other tabs no storage event, so each change tells them through
 * IMAGES_CHANNEL.
 */
let imageDb: Promise<IDBDatabase> | undefined;
const IMAGES_CHANNEL = "herdr-dashboard-images";

/**
 * A draft's image: its number in its placeholder, and its data URL. A
 * removed placeholder leaves its image here, so undo can bring it back. A
 * sent prompt takes away the images that the draft no longer names.
 */
interface DraftImage {
  n: number;
  url: string;
}

const isDraftImage = (value: unknown): value is DraftImage =>
  typeof (value as DraftImage)?.n === "number" &&
  typeof (value as DraftImage)?.url === "string";

/**
 * Changes an agent's draft images in one transaction, so that changes from
 * two tabs keep each other's. Resolves with the new list once it is stored.
 * A change that returns the same list only reads it. Images stored before
 * the placeholders, as bare data URLs, are left out, since no text names
 * them.
 */
async function changeImages(
  key: string,
  change: (list: DraftImage[]) => DraftImage[],
): Promise<DraftImage[]> {
  imageDb ??= new Promise((resolve, reject) => {
    const open = indexedDB.open("herdr-dashboard", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("images");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const transaction = (await imageDb).transaction("images", "readwrite");
  const store = transaction.objectStore("images");
  let next: DraftImage[] = [];
  const get = store.get(key);
  get.onsuccess = () => {
    const stored: unknown[] = Array.isArray(get.result) ? get.result : [];
    const list = stored.filter(isDraftImage);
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

/** POSTs a JSON body and returns the JSON reply. Throws with the server's error. */
export async function postJson<T>(url: string, body: object): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  return reply;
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
   * while it lives otherwise, and neither when it is gone (null).
   */
  update(status: AgentStatus | null, question: PendingQuestion | null): void;
  /** Puts the focus in the question form or the keys field while the agent is blocked, else in the prompt box. */
  focus(): void;
  /**
   * Sends the prompt, as the Send button does. While the agent is blocked,
   * goes on to the next question or submits, or sends the typed keys.
   */
  send(): void;
  /** Starts a new line in the prompt box, if it has the focus. */
  newline(): void;
  /**
   * Opens the prompt in $EDITOR on the server's machine, while the prompt
   * form shows. The box stays read-only until the editor exits, and then
   * takes the edited text. Returns whether the prompt form shows.
   */
  edit(): boolean;
  /** Sets the tallest the prompt box grows, in percent of the window's height. */
  setMaxHeight(percent: number): void;
}

export function createAgentPanel(options: {
  /** Shows a failed send whose agent the panel no longer shows. */
  notice: (text: string) => void;
  /** Learns of each prompt as it sets off, with the promise of its error. */
  onPrompt?: (prompt: Prompt, error: Promise<string | undefined>) => void;
  /** The tallest the prompt box grows, in percent of the window's height: config.yaml's prompt-max-height. */
  maxHeight: number;
}): AgentPanel {
  const node = document.createElement("div");
  node.className = "agent-panel";
  // Static markup only: nothing from an agent goes in here.
  node.innerHTML = `
    <div class="answer" hidden>
      <div class="panel-row">
        <span class="muted">The agent waits for an answer.</span>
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
        <button type="submit" class="icon send" title="Send" aria-label="Send"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.send}</svg></button>
      </div>
    </form>
    <p class="result" role="status"></p>`;
  const part = <T extends HTMLElement>(selector: string) =>
    node.querySelector(selector) as T;
  const answer = part("div.answer");
  const screen = part("pre.answer-screen");
  const keysForm = part<HTMLFormElement>("form.keys-form");
  const keysInput = part<HTMLInputElement>("form.keys-form input");
  const promptForm = part<HTMLFormElement>("form.prompt-form");
  const sendButton = part<HTMLButtonElement>("button.send");
  const imageRow = part("div.prompt-images");
  const result = part("p.result");
  const showQuestion = part<HTMLButtonElement>("button.show-question");
  const questionForm = createQuestionForm({
    submit: (answers) => void sendAnswer(answers),
    showTerminal: () => {
      terminal = true;
      showViews();
      keysInput.focus();
      void loadScreen();
    },
    say: (text) => {
      result.textContent = text;
    },
  });
  answer.before(questionForm.node);

  /** The agent the panel shows. `blocked` remembers its last state, to load the screen when it becomes blocked. */
  let agent: { machine: string; pane: string; blocked: boolean } | null = null;
  /** The question that the blocked agent waits on. */
  let asked: PendingQuestion | null = null;
  /** Robert chose the terminal over the question form, or the answer did not take. */
  let terminal = false;
  /** The call ID of the question whose form hid while it had the focus. */
  let refocus: string | null = null;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The box shows a draft that open() loaded. Its next focus selects it, so typing replaces it. */
  let selectDraft = false;
  /** The draft images of the agent that the panel shows, as stored. */
  let images: DraftImage[] = [];
  /** The images that the thumbnails show, in the order of their placeholders. */
  let shown: DraftImage[] = [];
  /** Images that a paste or a drop is still reading or storing. A send waits for them. */
  let reading: Promise<unknown> = Promise.resolve();
  /**
   * The highest number that a paste gave out since open(). The image of a
   * paste still on its way is in no list yet, and its placeholder may be
   * gone, as after an undo.
   */
  let given = 0;
  /** Agents with a prompt on its way. A prompt runs code, so their Send button waits until it arrives. */
  const sending = new Set<string>();
  /** Counts screen reads. Over SSH their replies can arrive out of order. */
  let screenReads = 0;
  let maxHeight = options.maxHeight;
  /** The agent whose prompt is open in the editor. Its box is read-only meanwhile. */
  let editing: string | null = null;

  const agentKey = () => (agent ? `${agent.machine}/${agent.pane}` : "");

  // A touch screen gets 16 px text, since iOS Safari zooms into a text field
  // with smaller text, and a larger Send button. The text keeps clear of the
  // button on the right: style.css sizes it as an icon button, 22 or 44 px.
  const touch = matchMedia("(pointer: coarse)").matches;
  const fontSize = touch ? 16 : 13;
  const padding = touch ? 8 : 6;
  OverType.setTheme(PAGE_THEME);
  const [editor] = new OverType(part("div.prompt-editor"), {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: `${fontSize}px`,
    lineHeight: LINE_HEIGHT,
    padding: `${padding}px ${touch ? 56 : 34}px ${padding}px ${padding + 2}px`,
    autoResize: true,
    // Three lines.
    minHeight: `${3 * fontSize * LINE_HEIGHT + 2 * padding}px`,
    placeholder: "Prompt for this agent.",
    // RET sends, so it does not continue a list. newline() does.
    smartLists: false,
    // OverType turns these off. The box keeps a plain textarea's.
    spellcheck: true,
    textareaProps: {
      "aria-label": "Prompt",
      autocorrect: "on",
      autocapitalize: "sentences",
    },
    // Also learns of OverType's own edits, such as a continued list.
    onChange: (value) => {
      if (agent) saveDraft(agentKey(), value);
      // The editor calls this once while it starts, before promptBox is set.
      showImages(value);
    },
  }) as [OverTypeInstance];
  // OverType binds C-b, C-i, C-k, C-[, C-], C-S-7, and C-S-8 to Markdown
  // edits and has no option to drop them. Without them, a text field's own
  // keys work, such as the GTK Emacs theme's C-b and C-k.
  editor.shortcuts.handleKeydown = () => false;
  const promptBox = editor.textarea;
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
  });
  const imagesChannel = new BroadcastChannel(IMAGES_CHANNEL);
  imagesChannel.addEventListener("message", (e) => {
    if (agent && e.data === agentKey()) void updateImages(agentKey());
  });
  const commandMenu = createCommandMenu(promptBox, () => {
    if (!agent) return null;
    const url = agentUrl(agent.machine, agent.pane, "commands");
    return fetch(url).then(async (res) => {
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
      return reply as AgentCommand[];
    });
  });
  part("div.prompt-box").before(commandMenu.node);
  // The page's keys send on RET. On a touch screen, RET types a new line
  // instead, as in a phone's messaging apps, and the Send button sends: the
  // box keeps the key from the page's keys.
  if (touch)
    promptBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) e.stopPropagation();
    });

  // An image pasted or dropped into the box goes in as a placeholder at the
  // cursor, and waits in the draft's images under the placeholder's number.
  // Text pastes and drops as before. OverType's own fileUpload option would
  // put Markdown links in.
  function takeImages(e: Event, data: DataTransfer | null): void {
    const files = [...(data?.files ?? [])].filter((file) =>
      IMAGE_TYPES.has(file.type),
    );
    if (!files.length) return;
    e.preventDefault();
    const key = agentKey();
    // A number that no stored image and no placeholder has yet.
    const first =
      Math.max(
        given,
        ...images.map((image) => image.n),
        ...placeholderNumbers(promptBox.value),
      ) + 1;
    const numbers = files.map((_, i) => first + i);
    given = first + files.length - 1;
    insertPlaceholders(numbers);
    // A failed read or store takes the paste's placeholders out again, so
    // that no later send posts them as text. Neither step rejects, so a
    // send can always wait for them.
    const read = Promise.all(files.map(dataUrl))
      .then(
        (urls) =>
          updateImages(key, (list) => [
            ...list,
            ...numbers.map((n, i) => ({ n, url: urls[i] ?? "" })),
          ]),
        (err) => {
          if (agentKey() === key)
            result.textContent = `Could not read the image: ${err}`;
          return false;
        },
      )
      .then((stored) => {
        if (stored) return;
        const drop = (text: string) => numbers.reduce(withoutPlaceholder, text);
        if (agentKey() === key) editor.setValue(drop(promptBox.value));
        else saveDraft(key, drop(loadDraft(key)));
      });
    reading = Promise.all([reading, read]);
  }
  promptBox.addEventListener("paste", (e) => takeImages(e, e.clipboardData));
  promptBox.addEventListener("drop", (e) => takeImages(e, e.dataTransfer));
  // By the HTML spec, a text field takes only dragged text by itself, though
  // Chrome takes files too. A browser may hide the type of a dragged file
  // until the drop, so the box takes any file.
  promptBox.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });

  /**
   * Types the placeholders at the cursor, apart from the words around them,
   * and a space after them to go on typing, as Claude Code and Codex do.
   */
  function insertPlaceholders(numbers: number[]): void {
    // A drop can come while the box has no focus, and its first focus
    // would select a loaded draft, which the placeholders would replace.
    selectDraft = false;
    promptBox.focus();
    const { value, selectionStart: start, selectionEnd: end } = promptBox;
    const before = start > 0 && /\S/.test(value[start - 1] ?? "") ? " " : "";
    const after = /\s/.test(value[end] ?? "") ? "" : " ";
    const text = numbers.map(placeholder).join(" ");
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on.
    document.execCommand("insertText", false, `${before}${text}${after}`);
  }

  /**
   * Changes the stored images of an agent's prompt and tells the other tabs.
   * Without a change, it only loads them. Shows them while the panel shows
   * the agent. Resolves with whether it worked.
   */
  async function updateImages(
    key: string,
    change?: (list: DraftImage[]) => DraftImage[],
  ): Promise<boolean> {
    try {
      const list = await changeImages(key, change ?? ((list) => list));
      if (change) imagesChannel.postMessage(key);
      if (agentKey() === key) {
        images = list;
        showImages(promptBox.value);
      }
      return true;
    } catch (err) {
      if (agentKey() === key)
        result.textContent = `Could not read or store the images: ${err}`;
      return false;
    }
  }

  /**
   * Shows the stored images that the box's text names in its placeholders
   * as thumbnails, in their order. It redraws only when they change, so
   * typing does not decode the images again.
   */
  function showImages(text: string): void {
    const byNumber = new Map(images.map((image) => [image.n, image]));
    const next = [...new Set(placeholderNumbers(text))].flatMap(
      (n) => byNumber.get(n) ?? [],
    );
    if (next.length === shown.length && next.every((x, i) => x === shown[i]))
      return;
    shown = next;
    imageRow.replaceChildren(
      ...next.map(({ n, url }) => {
        const item = document.createElement("span");
        item.className = "prompt-image";
        item.innerHTML = iconButton(
          "close",
          `Remove image #${n}`,
          `data-n="${n}"`,
        );
        const img = document.createElement("img");
        img.src = url;
        img.alt = placeholder(n);
        img.title = placeholder(n);
        const label = document.createElement("span");
        label.className = "number";
        label.textContent = `#${n}`;
        item.prepend(img, label);
        return item;
      }),
    );
  }
  // A thumbnail's button takes its placeholders out of the text. It edits
  // as the keys do, so undo brings them back, and typing goes on in the
  // box. On a touch screen, the box's focus would bring up the keyboard.
  imageRow.addEventListener("click", (e) => {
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

  /** OverType takes the box's limit in pixels, so the limit follows the window. */
  function fitHeight(): void {
    editor.reinit({ maxHeight: `${(innerHeight * maxHeight) / 100}px` });
  }
  fitHeight();
  addEventListener("resize", fitHeight);

  async function loadScreen(): Promise<void> {
    if (!agent) return;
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
    if (agentKey() === key) result.textContent = error ?? sent;
    else if (error) options.notice(`Sending to ${pane} failed: ${error}`);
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

  /** Shows the question form, or the answer view, while the agent is blocked. */
  function showViews(): void {
    const form = asked !== null && !terminal;
    questionForm.node.hidden = !form;
    answer.hidden = !agent?.blocked || form;
    showQuestion.hidden = asked === null;
  }

  /**
   * Sends the answers. When the agent still waits on the same question a
   * while later, its dialog did not take the keys, so the panel shows the
   * terminal and says why.
   */
  async function sendAnswer(answers: Answer[]): Promise<void> {
    if (!agent || !asked) return;
    const key = agentKey();
    const { machine, pane } = agent;
    const { callId } = asked;
    questionForm.setSent(true);
    result.textContent = "Sending the answer…";
    const error = await act(machine, pane, "answer", { callId, answers });
    if (error && agentKey() === key) questionForm.setSent(false);
    showResult(key, pane, error, "Sent the answer.");
    if (error) return;
    clearTimeout(answerTimer);
    answerTimer = setTimeout(() => {
      if (agentKey() !== key || asked?.callId !== callId) return;
      terminal = true;
      showViews();
      void loadScreen();
      result.textContent = `The agent still waits on this question ${ANSWER_WAIT_MS / 1000} s after the answer, so its dialog may not have taken the keys. Answer it here in the terminal.`;
    }, ANSWER_WAIT_MS);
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
    // Another agent's box is not read-only (see open).
    promptBox.readOnly = false;
    if (agentKey() === key) promptBox.focus();
    showResult(key, pane, reply.error, "");
  }

  let sentTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Shows a sent prompt as a check on the Send button for two seconds, so
   * the panel keeps its layout. An error shows in the result line below.
   */
  function markSent(sent: boolean): void {
    const label = sent ? "Sent" : "Send";
    sendButton.classList.toggle("sent", sent);
    sendButton.title = label;
    sendButton.setAttribute("aria-label", label);
    part("button.send svg").innerHTML = sent ? ICONS.check : ICONS.send;
    clearTimeout(sentTimer);
    if (sent) sentTimer = setTimeout(() => markSent(false), 2000);
  }

  promptForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = agentKey();
    if (editing === key) return echo(EDITING, true);
    if (!agent || sending.has(key)) return;
    const { machine, pane } = agent;
    const typed = promptBox.value;
    if (!typed.trim()) return;
    sending.add(key);
    sendButton.disabled = true;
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
        ? await changeImages(key, (list) => list)
        : [];
      prompt = placeImages(typed, new Map(stored.map((i) => [i.n, i.url])));
    } catch (err) {
      sending.delete(key);
      sendButton.disabled = sending.has(agentKey());
      return showResult(key, pane, `Could not read the images: ${err}`, "");
    }
    const sent = act(machine, pane, "prompt", prompt);
    options.onPrompt?.(prompt, sent);
    const error = await sent;
    sending.delete(key);
    sendButton.disabled = sending.has(agentKey());
    // Keep anything typed or added while the prompt was on its way, and the
    // images that it names.
    if (!error && loadDraft(key) === typed) saveDraft(key, "");
    if (!error && agentKey() === key) {
      if (promptBox.value === typed) editor.setValue("");
      markSent(true);
    }
    if (!error)
      void updateImages(key, (list) => {
        const named = new Set(placeholderNumbers(loadDraft(key)));
        const kept = list.filter((image) => named.has(image.n));
        return kept.length === list.length ? list : kept;
      });
    showResult(key, pane, error, "");
  });

  return {
    node,
    open(next) {
      agent = next && { ...next, blocked: false };
      asked = null;
      terminal = false;
      refocus = null;
      clearTimeout(answerTimer);
      questionForm.clear();
      const draft = agent ? loadDraft(agentKey()) : "";
      editor.setValue(draft);
      selectDraft = draft !== "";
      images = [];
      given = 0;
      showImages(promptBox.value);
      if (agent) void updateImages(agentKey());
      commandMenu.reset();
      promptBox.readOnly = editing === agentKey();
      keysInput.value = "";
      screen.textContent = "";
      result.textContent = "";
      markSent(false);
      sendButton.disabled = sending.has(agentKey());
    },
    update(status, question) {
      if (!agent) return;
      const blocked = status === "blocked";
      const next = blocked ? question : null;
      // A new question gets a fresh form. The same one keeps its picks.
      const focused = questionForm.node.contains(document.activeElement);
      if (next && next.callId !== questionForm.callId()) {
        questionForm.show(next);
        terminal = false;
      }
      asked = next;
      if (blocked && !agent.blocked) void loadScreen();
      agent.blocked = blocked;
      showViews();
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
        if (away && (focused || back)) questionForm.focus();
        refocus = null;
      }
    },
    focus() {
      if (!agent?.blocked) promptBox.focus();
      else if (!questionForm.node.hidden) questionForm.focus();
      else keysInput.focus();
    },
    send() {
      if (!promptForm.hidden) promptForm.requestSubmit();
      else if (!questionForm.node.hidden) questionForm.node.requestSubmit();
      else if (!answer.hidden) keysForm.requestSubmit();
    },
    newline() {
      if (document.activeElement !== promptBox) return;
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
    edit() {
      if (promptForm.hidden) return false;
      if (agent && !editing) void editPrompt(agent.pane);
      return true;
    },
    setMaxHeight(percent) {
      maxHeight = percent;
      fitHeight();
    },
  };
}
