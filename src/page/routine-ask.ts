// The question box that starts and changes a routine (routines-forms.ts,
// ROUTINES.org "The pages"): the palette's box at the window's top, which
// asks one question at a time. A question has a prompt, a field (a line, a
// text of several lines, or none), and choices with a default, so RET walks
// the quick path; or an editor in place of the choices, such as the
// limits' fields or the schedule's segments (schedule-builder.ts). Above
// the prompt, a trail of the flow's steps: a click on one goes there, and
// M-p and M-n step through them. On the last line, the keys that take,
// start, or leave are buttons too, and a choice with a TAB has a button
// for it, so a mouse and a touch walk every flow as the keys do. A line
// under the prompt says why an answer waits, and the box stays open with
// what he typed.
//
// The flow (routines-forms.ts) owns the answers and the order of the steps;
// this module owns the box, its keys (the ROUTINE_ASK table of keys.ts),
// and the focus. Keys that the box leaves go to its field, as in the
// palette; an editor's own keys, such as the builder's arrows, stay there,
// and the keys that it lets bubble come here.
//
// A text of several lines, the task, is written in the prompt box's editor
// (createTextEditor), with its writing keys as config.yaml binds them for
// the conversation page: a new line, the word list, Copilot, the snippets,
// the date, a note's link, and the indent. It grows with its text until
// the box fills most of the window.

import { createTextEditor, type TextEditor } from "./agent-panel.ts";
import { ACCEPT_BUTTON } from "./html.ts";
import { PASS } from "./keyboard.ts";
import {
  COPILOT,
  type Commands,
  EMPTY_KEY_STATE,
  type KeyState,
  lookup,
  matchRuns,
  ROUTINE_ASK,
  type Table,
  WRITING,
  withKeys,
} from "./keys.ts";
import { savedCompletion, savedKeys } from "./start.ts";

/** An answer that the box lists. */
export interface Choice {
  label: string;
  /** A muted word before the label, such as "Your reading:". */
  pre?: string;
  /** A setting's name, in a column before the label, as in Change's list. */
  name?: string;
  /** A key that takes the choice where the box has no field, such as 1 or t. */
  num?: string;
  /** A muted line under the label. */
  detail?: string;
  /** Muted text at the end of the label's line, such as "24 a day". */
  aside?: string;
  /** warn: the detail warns; fix: the way past a warning; go: it starts or saves; changed: a setting that he changed. */
  tone?: "warn" | "fix" | "go" | "changed";
  /** RET or a click. A refusal shows through askSay, and the box stays. */
  take(): void;
  /** TAB, such as the schedule's segments, or the choice's words in the field to edit. */
  tab?(): void;
  /** What the foot shows while the choice is active, such as a schedule's next times. */
  preview?(): Node | null;
}

/** A question of the box. */
export interface Question {
  /** Names the question: another one starts the field with its `text`, the same keeps what he typed. */
  id: string;
  prompt: string;
  sub?: string;
  /** A line, a text of several lines in the prompt box's editor (RET takes it, the newline keys start a line), or none. */
  field?: "line" | "text";
  /** The field's text when the question shows. */
  text?: string;
  /** Selects the field's text when the question shows, so typing replaces a default. */
  select?: boolean;
  /** Hears each change of the field's text, so the flow keeps it. */
  typed?(text: string): void;
  /** The choices for the field's text. */
  choices?(text: string): Choice[];
  /** The index of the choice that starts active, after the question shows or its text changes. */
  start?(choices: Choice[], text: string): number;
  /** Marks the typed words in the choices, where they filter them. */
  marks?: boolean;
  /** An editor in place of the choices. */
  body?: { element: HTMLElement; focus(): void };
  /** RET in a question without choices. */
  enter?(): void;
  /** C-g and ESC close the editor this way. Without it, they leave the flow. */
  back?(): void;
  /** What the foot shows when the active choice shows nothing. */
  foot?(): Node | null;
  /** The keys that the box's last line names. */
  hints: [string, string][];
}

/** A step of the flow, as the trail shows it. */
export interface TrailStep {
  id: string;
  label: string;
  /** Its answer, after the label. */
  value?: string;
  /** The step that shows. */
  now?: boolean;
  /** Not reached yet: the trail does not go there. */
  ahead?: boolean;
  changed?: boolean;
  warn?: boolean;
}

/** What the box asks the flow to do. */
export interface Flow {
  trail(): TrailStep[];
  /** A click on a step of the trail. */
  go(id: string): void;
  /** M-p and M-n. */
  move(by: 1 | -1): void;
  /** C-c C-c: start, or save. */
  commit(): void;
  /** C-c C-k: drop the answers. */
  drop(): void;
  /** C-g, ESC, or a click beside the box: close it, with the answers kept. */
  leave(): void;
}

export const askDialog = document.createElement("dialog");
askDialog.id = "routine-ask";
askDialog.className = "modal palette routine-ask";
askDialog.setAttribute("aria-label", "Routine questions");
askDialog.innerHTML = `
  <nav class="ask-trail" aria-label="Steps"></nav>
  <div class="ask-main">
    <p class="ask-prompt" id="routine-ask-prompt"></p>
    <input class="ask-field" type="text" spellcheck="false" autocomplete="off" aria-labelledby="routine-ask-prompt" />
    <div class="ask-text text-editor" hidden><div class="prompt-box"><div class="prompt-editor"></div></div>${ACCEPT_BUTTON}</div>
    <p class="ask-say" role="alert" hidden></p>
    <ul class="ask-list" role="listbox" tabindex="-1" aria-labelledby="routine-ask-prompt"></ul>
    <div class="ask-body"></div>
  </div>
  <div class="ask-foot" hidden></div>
  <p class="ask-keys"></p>`;
document.body.append(askDialog);
const part = <T extends HTMLElement>(selector: string) =>
  askDialog.querySelector(selector) as T;
const trail = part<HTMLElement>(".ask-trail");
const prompt = part<HTMLElement>(".ask-prompt");
const line = part<HTMLInputElement>("input");
const textHost = part<HTMLElement>(".ask-text");
const say = part<HTMLElement>(".ask-say");
const list = part<HTMLUListElement>(".ask-list");
const body = part<HTMLElement>(".ask-body");
const foot = part<HTMLElement>(".ask-foot");
const keys = part<HTMLElement>(".ask-keys");

let flow: Flow | null = null;
let question: Question | null = null;
let choices: Choice[] = [];
let active = 0;
/** The keys of a sequence so far, such as C-c of C-c C-c. */
let pending: KeyState = EMPTY_KEY_STATE;
/** The element that had the focus before the box opened, which gets it back. */
let returnFocus: HTMLElement | null = null;

/** The editor of a text of several lines, made when the first one shows, since it needs the page's modules. */
let text: TextEditor | null = null;
/** The box fills at most this share of the window's height (routine-ask.css). */
const BOX_HEIGHT = 0.88;

function textEditor(): TextEditor {
  if (text) return text;
  /** The editor's room: the box's share of the window, less what the box shows besides it, which each fit measures anew. */
  const maxHeight = () =>
    Math.max(
      120,
      Math.floor(innerHeight * BOX_HEIGHT) -
        (askDialog.offsetHeight - textHost.offsetHeight),
    );
  text = createTextEditor({
    parent: part<HTMLElement>(".prompt-editor"),
    label: "The routine's task",
    placeholder: "",
    // No agent: the word list offers the words of the text, and Copilot
    // gets the text around the cursor.
    agent: () => null,
    entries: () => [],
    completion: savedCompletion,
    // Room to write in from the start: a third of the window.
    minHeight: () => Math.min(innerHeight / 3, maxHeight()),
    maxHeight,
    acceptButton: part<HTMLButtonElement>(".ask-text button.accept"),
    refusal: () => null,
    owner: () => (askDialog.open && question ? question.id : ""),
  });
  textHost.prepend(text.completion.node);
  listen(text.box);
  return text;
}

/** The question's field, or null. */
const field = (): HTMLInputElement | HTMLTextAreaElement | null =>
  question?.field === "line"
    ? line
    : question?.field === "text"
      ? textEditor().box
      : null;
const typedText = () => field()?.value ?? "";

/** Puts `value` into the field, with the editor's lists and suggestion dropped. */
function setField(value: string): void {
  if (question?.field === "text") {
    textEditor().reset();
    textEditor().editor.setValue(value);
  } else line.value = value;
}

/** Whether the box shows. */
export const askOpen = (): boolean => askDialog.open;

/**
 * Shows `next` in the box, and opens it. A question with another id
 * starts its field anew; the same one keeps what he typed and the active
 * choice.
 */
export function ask(owner: Flow, next: Question): void {
  const same = question?.id === next.id && flow === owner && askDialog.open;
  flow = owner;
  question = next;
  pending = EMPTY_KEY_STATE;
  if (!same) {
    askSay("");
    line.hidden = next.field !== "line";
    textHost.hidden = next.field !== "text";
    if (next.field) setField(next.text ?? "");
    body.replaceChildren(...(next.body ? [next.body.element] : []));
  }
  showChoices(!same);
  if (!askDialog.open) {
    returnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    askDialog.showModal();
    // The writing keys as config.yaml binds them now.
    const commands = WRITING.commands.filter((c) => Object.hasOwn(RUN, c.name));
    writing = withKeys([{ ...WRITING, commands }], savedKeys("conversation"));
  }
  // The editor measures its text and its room only while the box shows.
  if (next.field === "text") textEditor().fit();
  if (!same) focusQuestion();
}

/** Shows the flow's answers anew, as after the machine's models came: the field and the active choice stay. */
export function askAgain(): void {
  if (flow && question && askDialog.open) showChoices(false);
}

/** Puts `value` into the field, as TAB on a choice does, and lists the choices for it. */
export function askType(value: string): void {
  const input = field();
  if (!input) return;
  setField(value);
  input.focus();
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event("input"));
}

/** Says why an answer waits, under the prompt; "" takes the line away. */
export function askSay(words: string): void {
  say.textContent = words;
  say.hidden = words === "";
}

/** Closes the box. The flow keeps its answers. */
export function closeAsk(): void {
  const restore = returnFocus;
  returnFocus = null;
  flow = null;
  question = null;
  if (!askDialog.open) return;
  askDialog.close();
  for (const input of [line, text?.box]) input?.blur();
  // As closePalette does: after a close inside a keydown, Chrome on Linux
  // types into the field that gets the focus back only once it gets it
  // anew (docs/lessons.md).
  if (restore?.isConnected && restore !== document.body) restore.focus();
  const back = document.activeElement;
  if (back instanceof HTMLElement && back !== document.body) {
    back.blur();
    back.focus();
  }
}

function focusQuestion(): void {
  const input = field();
  if (question?.body) question.body.focus();
  else if (input) {
    input.focus();
    if (question?.select) input.select();
    else input.setSelectionRange(input.value.length, input.value.length);
  } else list.focus();
}

/** Renders the trail, the prompt, the choices, the foot, and the keys. With `fresh`, the default choice starts active. */
function showChoices(fresh: boolean): void {
  if (!flow || !question) return;
  trail.replaceChildren(
    ...flow.trail().map((step) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.step = step.id;
      button.disabled = step.ahead === true;
      if (step.now) button.setAttribute("aria-current", "step");
      button.classList.toggle("changed", step.changed === true);
      button.classList.toggle("warn", step.warn === true);
      button.append(step.label);
      if (step.value) {
        const value = document.createElement("b");
        value.textContent = step.value;
        button.append(" ", value);
      }
      return button;
    }),
  );
  prompt.replaceChildren(question.prompt);
  if (question.sub) {
    const sub = document.createElement("small");
    sub.textContent = question.sub;
    prompt.append(" ", sub);
  }
  const typed = typedText();
  const was = choices[active]?.label;
  choices = question.choices?.(typed) ?? [];
  active = fresh
    ? (question.start?.(choices, typed) ?? 0)
    : Math.max(
        0,
        choices.findIndex((c) => c.label === was),
      );
  list.hidden = choices.length === 0;
  list.replaceChildren(...choices.map((choice, i) => choiceItem(choice, i)));
  body.hidden = !question.body;
  // A hint of an action that the question has is a button, for a mouse
  // and a touch. Where two hints name one action, as C-g and ESC can,
  // only the first is a button.
  const buttons = new Set<string>();
  keys.replaceChildren(
    ...question.hints.flatMap(([key, what]) => {
      const command = ACTIONS.find((c) => c.keys.some((k) => k === key))?.name;
      if (command && buttons.has(command)) return [];
      const kbd = document.createElement("kbd");
      kbd.textContent = key;
      if (!command || !has(command)) {
        const span = document.createElement("span");
        span.append(kbd, ` ${what}`);
        return [span];
      }
      buttons.add(command);
      const button = document.createElement("button");
      button.type = "button";
      button.append(kbd, ` ${what}`);
      button.addEventListener("click", () => RUN[command]());
      return [button];
    }),
  );
  activate(Math.min(active, choices.length - 1));
}

/** The box's commands that a button of the keys' line runs. */
const ACTIONS = ROUTINE_ASK[0].commands.filter((c) =>
  ["take-choice", "commit-answers", "drop-answers", "leave-ask"].includes(
    c.name,
  ),
);

/** Whether the question has the handler that `command` calls. */
const has = (command: string): boolean =>
  command !== "take-choice" ||
  (choices.length > 0 && !question?.body) ||
  question?.enter !== undefined;

/** An element with `words`, whose parts that the typed words match are marked. */
function marked(words: string): HTMLElement {
  const span = document.createElement("span");
  if (!question?.marks) {
    span.textContent = words;
    return span;
  }
  span.append(
    ...matchRuns(words, typedText()).map(({ text, match }) => {
      if (!match) return text;
      const mark = document.createElement("mark");
      mark.textContent = text;
      return mark;
    }),
  );
  return span;
}

function choiceItem(choice: Choice, i: number): HTMLLIElement {
  const li = document.createElement("li");
  li.id = `routine-ask-${i}`;
  li.setAttribute("role", "option");
  if (choice.tone) li.classList.add(choice.tone);
  if (choice.num) {
    const num = document.createElement("kbd");
    num.className = "num";
    num.textContent = choice.num;
    li.append(num);
  }
  if (choice.name) {
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = choice.name;
    li.append(name);
  }
  const label = document.createElement("span");
  label.className = "label";
  if (choice.pre) {
    const pre = document.createElement("span");
    pre.className = "pre";
    pre.textContent = choice.pre;
    label.append(pre, " ");
  }
  label.append(marked(choice.label));
  if (choice.detail) {
    const detail = document.createElement("small");
    detail.append(marked(choice.detail));
    label.append(detail);
  }
  li.append(label);
  if (choice.aside) {
    const aside = document.createElement("span");
    aside.className = "aside";
    aside.textContent = choice.aside;
    li.append(aside);
  }
  if (choice.tab) {
    // TAB's way for a mouse and a touch: a click on the row takes it.
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "tab";
    tab.textContent =
      question?.hints.find(([key]) => key === "TAB")?.[1] ?? "edit";
    tab.addEventListener("click", (e) => {
      e.stopPropagation();
      activate(i);
      choice.tab?.();
    });
    li.append(tab);
  }
  li.addEventListener("click", () => {
    activate(i);
    choice.take();
  });
  return li;
}

/** Makes the choice at `index` the active one, and shows its preview. */
function activate(index: number): void {
  active = Math.max(0, Math.min(choices.length - 1, index));
  for (const [i, li] of [...list.children].entries())
    li.setAttribute("aria-selected", String(i === active));
  const li = list.children[active];
  li?.scrollIntoView({ block: "nearest" });
  const owner = field() ?? list;
  if (li) owner.setAttribute("aria-activedescendant", li.id);
  else owner.removeAttribute("aria-activedescendant");
  const shown = choices[active]?.preview?.() ?? question?.foot?.() ?? null;
  foot.replaceChildren(...(shown ? [shown] : []));
  foot.hidden = shown === null;
}

/** Each change of a field's text that he makes goes to the flow, and lists the choices anew. */
function listen(input: HTMLInputElement | HTMLTextAreaElement): void {
  input.addEventListener("input", () => {
    askSay("");
    question?.typed?.(input.value);
    showChoices(true);
  });
}
listen(line);

// A click on the box's chrome, such as a button of the keys, Allow N in
// the foot, a step of the trail, or a choice, leaves the focus where it
// was, in the field or the editor, as a key does. A click in the field or
// the editor moves it as usual.
askDialog.addEventListener("mousedown", (e) => {
  if (!(e.target as Element).closest(".ask-field, .ask-text, .ask-body"))
    e.preventDefault();
});

trail.addEventListener("click", (e) => {
  const step = (e.target as Element).closest<HTMLElement>("button[data-step]")
    ?.dataset.step;
  if (step) flow?.go(step);
});

/** The writing commands of the text's editor: WRITING's, but $EDITOR's and the agent's files. */
type Writing = Exclude<
  (typeof WRITING.commands)[number]["name"],
  "edit" | "complete-file"
>;

/** The text editor's commands with config.yaml's keys of the conversation page, bound when the box opens. */
let writing: Table = [];

/** The box's commands. One that returns false or PASS leaves its key to the field or the editor. */
const RUN: Record<Commands<typeof ROUTINE_ASK> | Writing, () => unknown> = {
  "next-choice": () => {
    if (!choices.length) return false;
    activate(active + 1);
  },
  "previous-choice": () => {
    if (!choices.length) return false;
    activate(active - 1);
  },
  "take-choice": () => {
    const choice = choices[active];
    if (choice && !question?.body) choice.take();
    else if (question?.enter) question.enter();
    else return false;
  },
  // In an editor, TAB moves between its fields.
  "edit-choice": () => {
    if (question?.body) return false;
    choices[active]?.tab?.();
  },
  "previous-step": () => flow?.move(-1),
  "next-step": () => flow?.move(1),
  "commit-answers": () => flow?.commit(),
  "drop-answers": () => flow?.drop(),
  "leave-ask": () => {
    if (question?.back) question.back();
    else flow?.leave();
  },
  // The text's editor does these only while it has the focus (askKey).
  newline: () => textEditor().newline(),
  "complete-word": () => textEditor().completeWord(),
  ...(Object.fromEntries(
    COPILOT.map(({ name }) => [
      name,
      () => textEditor().copilotCommands[name](),
    ]),
  ) as Record<(typeof COPILOT)[number]["name"], () => unknown>),
  "insert-snippet": () => void textEditor().insertSnippet(),
  "new-snippet": () => textEditor().newSnippet(),
  "insert-date": () => textEditor().insertDate(),
  "insert-note-links": () => textEditor().insertNoteLinks(),
  indent: () => textEditor().shiftLines("in"),
  outdent: () => textEditor().shiftLines("out"),
};

/**
 * Handles a key while the box is the top modal, wherever the focus is
 * (keyboard.ts's modalKey), and returns whether it took it. An editor's
 * own keys, such as the builder's arrows, never come here.
 */
export function askKey(name: string): boolean {
  // The editor's keys come before the box's, so TAB indents its lines.
  const writes = text !== null && document.activeElement === text.box;
  const found = lookup(
    [...writing, ...ROUTINE_ASK],
    pending,
    name,
    writes ? ["writing", "everywhere"] : ["everywhere"],
  );
  pending = found.type === "prefix" ? found.state : EMPTY_KEY_STATE;
  if (found.type === "run") {
    const done = RUN[found.command as keyof typeof RUN]();
    return done !== false && done !== PASS;
  }
  if (found.type !== "unbound") return true;
  // Where the box has no field, a choice's key takes it, as 1 to 4 do.
  const choice = field() ? undefined : choices.find((c) => c.num === name);
  choice?.take();
  return choice !== undefined;
}

// ESC that the keys did not take, and a click beside the box (keyboard.ts)
// close the dialog by themselves: the flow hears it as a leave.
askDialog.addEventListener("cancel", (e) => {
  e.preventDefault();
  flow?.leave();
});
askDialog.addEventListener("close", () => {
  if (!askDialog.open && flow) flow.leave();
});
