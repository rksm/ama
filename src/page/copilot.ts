// Copilot's suggestions in the prompt box, as in Emacs's copilot-mode
// (BRIEF.org, "Agent actions"). After a pause in the typing, the box asks
// the server (src/server/copilot.ts) for GitHub Copilot's text for the place
// of the cursor, and shows it there in a pale color. The suggestion sits in
// OverType's copy of the box's text, so the text after the cursor moves
// aside, while the textarea's own text stays as it is.
//
// One rule holds the suggestion: it is for one text and one place of the
// cursor. It stays while Robert types it on, which is also how the accept
// commands put it in, a word, a line, or all of it, and on a touch screen
// the accept button all of it. Every other edit and every move of the cursor
// drops it. OverType redraws its copy at each change and each move of the
// cursor, and the panel has the suggestion drawn again after each redraw
// (draw), so that is where the rule is checked.

import type { Entry } from "../conversation/entries.ts";
import { headingLevel } from "../shared/org.ts";
import { recentEntries } from "./completion.ts";
import { orgCopyOf } from "./org-editor.ts";

/** How much of a suggestion an accept command puts in. */
export type Part = "all" | "word" | "line";

/**
 * The start of a suggestion that an accept command puts in: all of it, up
 * to the end of its next word, as Emacs's forward-word moves, or up to the
 * end of its next line that holds text.
 */
export function nextPart(text: string, part: Part): string {
  const pattern =
    part === "word" ? /^[^\p{L}\p{N}_]*[\p{L}\p{N}_]+/u : /^\n*[^\n]+/;
  return part === "all" ? text : (pattern.exec(text)?.[0] ?? text);
}

/** The most characters of the document before the draft that go to Copilot: its end. */
export const MAX_BEFORE = 12_000;

/**
 * The part of a file's text around the cursor that an org editor sends as
 * the draft, with the cursor's place in it: from the first line start at
 * most MAX_BEFORE characters before the cursor, to the last line start at
 * most MAX_BEFORE characters after it. The cursor's line stays whole, so a
 * suggestion that Copilot gives for that line still fits. The prompt box
 * sends its whole draft.
 */
export function draftWindow(
  text: string,
  cursor: number,
): { draft: string; cursor: number } {
  // The cursor's line, with its end of line.
  const lineStart = text.lastIndexOf("\n", cursor - 1) + 1;
  const lineEnd = text.indexOf("\n", cursor);
  const lineTo = lineEnd < 0 ? text.length : lineEnd + 1;
  let from = 0;
  if (cursor > MAX_BEFORE) {
    const newline = text.indexOf("\n", cursor - MAX_BEFORE - 1);
    from = newline < 0 ? lineStart : Math.min(lineStart, newline + 1);
  }
  let to = text.length;
  if (cursor + MAX_BEFORE < text.length)
    to = Math.max(lineTo, text.lastIndexOf("\n", cursor + MAX_BEFORE - 1) + 1);
  return { draft: text.slice(from, to), cursor: cursor - from };
}

const INSTRUCTION = "## My instruction\n\n";
const REPLY = "## The agent's reply\n\n> ";

/**
 * The document that Copilot completes, up to the draft: the newest `count`
 * prompts and replies among a conversation's entries, as Markdown, after
 * `prompt`, config.yaml's completion.copilot-prompt, and then the heading
 * of the prompt that the draft is. A long one keeps its lead and its end.
 *
 * Copilot's model continues a text. After a chat's question it writes the
 * answer, such as "Sure! Here are the commands". So the document is no
 * chat: the default lead calls it the writer's own notes of his
 * instructions, the agent's replies are quotes, and DOCUMENT_AFTER starts the next reply after the
 * cursor. The model then fills in the instruction, which is the draft.
 */
export function documentBefore(
  entries: readonly Entry[],
  count: number,
  prompt: string,
): string {
  const parts = recentEntries(entries, count).map((e) =>
    e.kind === "prompt"
      ? `${INSTRUCTION}${e.text}\n\n`
      : `${REPLY}${e.text.replaceAll("\n", "\n> ")}\n\n`,
  );
  // The lead stays whole: the oldest messages go first.
  const lead = `${prompt}\n\n`;
  const rest = `${parts.join("")}${INSTRUCTION}`;
  return (
    lead + rest.slice(-Math.max(INSTRUCTION.length, MAX_BEFORE - lead.length))
  );
}

/** What follows the draft in the document: the start of the agent's next reply. */
export const DOCUMENT_AFTER = `\n\n${REPLY}`;

/** The suggestions for one text and one place of the cursor. */
export interface Suggestion {
  /** The box's text and the cursor's place that they are for. */
  value: string;
  at: number;
  /** The texts to insert at the cursor, and which of them shows. */
  texts: string[];
  index: number;
  /** Whether Copilot was asked for several texts, as the next and previous commands need. */
  more: boolean;
}

/**
 * The suggestion after the box changed to `value` with the cursor at
 * `cursor`: the same one when nothing changed, its rest when Robert typed it
 * on, with the other texts that he typed on too, and else null.
 */
export function follow(
  shown: Suggestion,
  value: string,
  cursor: number,
): Suggestion | null {
  if (value === shown.value) return cursor === shown.at ? shown : null;
  const typed = value.slice(shown.at, cursor);
  const along =
    cursor > shown.at &&
    value ===
      shown.value.slice(0, shown.at) + typed + shown.value.slice(shown.at);
  const current = shown.texts[shown.index] ?? "";
  if (!along || !current.startsWith(typed) || current === typed) return null;
  const texts = shown.texts.filter(
    (text) => text.startsWith(typed) && text !== typed,
  );
  return {
    value,
    at: cursor,
    texts: texts.map((text) => text.slice(typed.length)),
    index: texts.indexOf(current),
    more: shown.more,
  };
}

/**
 * Whether a pause in the typing asks for a suggestion: never in an empty
 * box, anywhere while `insideText` (config.yaml's
 * completion.copilot-inside-text) holds, and else only at the end of the
 * text. The prompt box's end is the end of its draft: nothing but white
 * space follows the cursor. In an editor of org source (`org`), where one
 * rarely writes at the file's end, it is the end of a paragraph: nothing
 * but white space follows the cursor on its line, and the next line is
 * blank, a heading, or missing. So a new paragraph, a new last item of a
 * list, and the last line of a note's text ask, and an edit in the middle
 * of a paragraph or a list does not.
 */
export function pauseAsks(
  value: string,
  cursor: number,
  insideText: boolean,
  org: boolean,
): boolean {
  if (value === "") return false;
  if (insideText) return true;
  if (!org) return value.slice(cursor).trim() === "";
  const lineEnd = value.indexOf("\n", cursor);
  if (lineEnd < 0) return value.slice(cursor).trim() === "";
  if (value.slice(cursor, lineEnd).trim() !== "") return false;
  const nextEnd = value.indexOf("\n", lineEnd + 1);
  const next = value.slice(lineEnd + 1, nextEnd < 0 ? undefined : nextEnd);
  return next.trim() === "" || headingLevel(value, lineEnd + 1) > 0;
}

export interface Copilot {
  /** Draws the suggestion into OverType's copy of the text, after OverType redrew it, or drops it. */
  draw(): void;
  /** Puts in a part of the suggestion. Returns false when none shows. */
  accept(part: Part): boolean;
  /** Shows the next suggestion, or with -1 the previous one. Returns false when none shows. */
  cycle(by: 1 | -1): boolean;
  /** Asks for suggestions now (copilot-complete). */
  complete(): void;
  /** Drops the suggestion and a request that is on its way. Returns whether a suggestion showed. */
  dismiss(): boolean;
  /** Turns the suggestions on or off for this browser (copilot-mode). */
  toggle(): void;
}

/** The localStorage key that holds "off" while copilot-mode is off in this browser. */
const MODE = "herdr-dashboard-copilot";

/**
 * The elements of OverType's copy that hold the lines of the box's text, in
 * order, each with its text and where the line starts in the element's
 * text. A line is a div, an item of a list, or a part of a code block's
 * pre. OverType writes a non-breaking space for an indent and for an empty
 * line.
 */
export function copyLines(
  preview: HTMLElement,
): { element: Element; start: number; text: string }[] {
  const plain = (text: string) => text.replaceAll(" ", " ");
  return [...preview.children].flatMap((child) => {
    if (child.matches("pre")) {
      let start = 0;
      return (child.textContent ?? "").split("\n").map((text) => {
        const line = { element: child, start, text: plain(text) };
        start += text.length + 1;
        return line;
      });
    }
    const elements = child.matches("ul, ol") ? [...child.children] : [child];
    return elements.map((element) => ({
      element,
      start: 0,
      text: plain(element.textContent ?? ""),
    }));
  });
}

/**
 * Adds Copilot's suggestions to a prompt box. `preview` is OverType's copy
 * of the box's text. `ask` asks the server for the texts to insert at the
 * cursor, with the box's text and the cursor's place. `on` says whether
 * config.yaml turns Copilot on for this box (completion.copilot, and in
 * the notes' editors notes.copilot too), `delay` gives its pause in
 * milliseconds, `insideText` says whether a pause asks with text after
 * the cursor, `busy` says whether the box shows something else at the
 * cursor, such as the completion's list, `maxHeight` is the tallest the
 * box grows, in pixels, `echo` shows a message in the page's echo area, `mark` sets the
 * mark at the cursor before an accept puts text in, and
 * `acceptButton` shows while a suggestion does and puts all of it in.
 * style.css shows it only on a touch screen, whose keyboard has no →.
 */
export function createCopilot(options: {
  box: HTMLTextAreaElement;
  preview: HTMLElement;
  ask: (
    draft: string,
    cursor: number,
    more: boolean,
    signal: AbortSignal,
  ) => Promise<string[]>;
  on: () => boolean;
  delay: () => number;
  insideText: () => boolean;
  /** Whether the box holds org source, where a pause asks at the end of a paragraph (pauseAsks). */
  org: boolean;
  busy: () => boolean;
  maxHeight: () => number;
  echo: (text: string) => void;
  mark: () => void;
  acceptButton: HTMLButtonElement;
}): Copilot {
  const { box, preview, echo, mark, acceptButton } = options;
  const wrapper = preview.parentElement as HTMLElement;
  let shown: Suggestion | null = null;
  /** The pause that runs since the last edit, and the request that is on its way. */
  let pause: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | null = null;
  /** Whether the last request by itself failed, so that only the first failure in a row shows. */
  let failed = false;

  const modeOff = () => {
    try {
      return localStorage.getItem(MODE) === "off";
    } catch {
      return false;
    }
  };
  const enabled = () => options.on() && !modeOff();
  /** Whether the box takes a suggestion at the cursor now. */
  const ready = () =>
    document.activeElement === box &&
    box.selectionStart === box.selectionEnd &&
    !box.readOnly &&
    !options.busy();

  function stop(): void {
    clearTimeout(pause);
    request?.abort();
    request = null;
  }

  /** Takes the suggestion off the copy. A redraw of OverType's has done so already. */
  function erase(): void {
    preview.querySelector(".copilot")?.remove();
    acceptButton.hidden = true;
    for (const element of [wrapper, preview])
      element.style.removeProperty("min-height");
  }

  /**
   * Asks for suggestions at the cursor. `byHand` is copilot-complete, which
   * says so when nothing comes. `then` picks the text to show from the new
   * ones, for the next and previous commands.
   */
  async function ask(
    more: boolean,
    byHand: boolean,
    then: (texts: string[]) => number = () => 0,
  ): Promise<void> {
    stop();
    if (!ready()) return;
    const mine = new AbortController();
    request = mine;
    const [value, at] = [box.value, box.selectionStart];
    let texts: string[];
    try {
      texts = await options.ask(value, at, more, mine.signal);
      failed = false;
    } catch (err) {
      if (mine.signal.aborted) return;
      if (byHand || !failed)
        echo(`Copilot: ${err instanceof Error ? err.message : err}`);
      failed = true;
      return;
    }
    // The box may have changed while Copilot wrote.
    if (request !== mine || !ready()) return;
    request = null;
    if (box.value !== value || box.selectionStart !== at) return;
    if (!texts.length) {
      if (byHand) echo("Copilot has no suggestion");
      return;
    }
    shown = { value, at, texts, index: then(texts), more };
    draw();
  }

  /**
   * The cursor's line in the copy, and the cursor's place in the text of
   * the line's element, or null. OverType's line must say what the box's
   * line says, else the copy has a form that copyLines does not know. The
   * copy of an org editor holds each line as it is (org-editor.ts).
   */
  function cursorInCopy(
    at: number,
  ): { element: Element; offset: number } | null {
    const org = orgCopyOf(preview);
    if (org) {
      const { element, part } = org.lineAt(at);
      return { element, offset: at - part[0] };
    }
    const before = box.value.slice(0, at).split("\n");
    const column = before.at(-1)?.length ?? 0;
    const lines = copyLines(preview);
    const line = lines[before.length - 1];
    const source = box.value.split("\n");
    const said = source[before.length - 1] ?? "";
    const same = line?.text === said || (line?.text === " " && said === "");
    if (!line || !same || lines.length !== source.length) return null;
    return { element: line.element, offset: line.start + column };
  }

  function draw(): void {
    erase();
    if (!shown) return;
    shown = ready() ? follow(shown, box.value, box.selectionStart) : null;
    const text = shown?.texts[shown.index];
    if (!shown || text === undefined) {
      shown = null;
      return;
    }
    const place = cursorInCopy(shown.at);
    if (!place) {
      shown = null;
      return;
    }
    const mark = document.createElement("span");
    mark.className = "copilot";
    mark.textContent = text;
    // The text node that holds the cursor's place, split there.
    let left = place.offset;
    const walker = document.createTreeWalker(
      place.element,
      NodeFilter.SHOW_TEXT,
    );
    let node = walker.nextNode() as Text | null;
    for (
      ;
      node && left > node.data.length;
      node = walker.nextNode() as Text | null
    )
      left -= node.data.length;
    if (!node) place.element.append(mark);
    else node.splitText(left).before(mark);
    acceptButton.hidden = false;
    // The copy and its frame grow for the lines that the suggestion adds.
    // The textarea keeps its height, so OverType still measures the text.
    const height = Math.min(preview.scrollHeight, options.maxHeight());
    if (height > preview.clientHeight)
      for (const element of [wrapper, preview])
        element.style.setProperty("min-height", `${height}px`, "important");
  }

  box.addEventListener("input", () => {
    stop();
    if (!enabled()) return;
    pause = setTimeout(() => {
      // A suggestion that Robert types on stays, so nothing is asked. An
      // empty box, also one that a send emptied meanwhile, asks only by hand.
      const asks = pauseAsks(
        box.value,
        box.selectionStart,
        options.insideText(),
        options.org,
      );
      if (!shown && asks) void ask(false, false);
    }, options.delay());
  });
  box.addEventListener("blur", () => {
    stop();
    shown = null;
    erase();
  });
  // ESC and C-g drop the suggestion first, and do their other work without
  // one. The page's keys do not see a key that the box took.
  box.addEventListener("keydown", (e) => {
    const quits =
      e.key === "Escape" ||
      (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "g");
    if (quits && !e.defaultPrevented && dismiss()) e.preventDefault();
  });

  function dismiss(): boolean {
    const showed = shown !== null;
    stop();
    shown = null;
    erase();
    return showed;
  }

  function accept(part: Part): boolean {
    // A redraw may be on its way, as after a move of the cursor.
    draw();
    const text = shown?.texts[shown.index];
    if (text === undefined) return false;
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on. The redraw then shows the rest (follow).
    mark();
    document.execCommand("insertText", false, nextPart(text, part));
    return true;
  }

  // A press on a button would take the focus from the box, and the blur
  // drops the suggestion.
  acceptButton.addEventListener("mousedown", (e) => e.preventDefault());
  acceptButton.addEventListener("click", () => accept("all"));

  return {
    draw,
    dismiss,
    accept,
    cycle(by) {
      draw();
      if (!shown) return false;
      const current = shown.texts[shown.index];
      const step = (texts: string[]) =>
        (texts.indexOf(current ?? "") + by + texts.length) % texts.length;
      // Copilot answers one text by itself. The first move asks for more.
      if (!shown.more) void ask(true, true, step);
      else if (shown.texts.length < 2) echo("Copilot has no other suggestion");
      else {
        shown = { ...shown, index: step(shown.texts) };
        draw();
      }
      return true;
    },
    complete() {
      if (!options.on()) echo("Copilot is off here in config.yaml");
      else void ask(true, true);
    },
    toggle() {
      const off = !modeOff();
      try {
        if (off) localStorage.setItem(MODE, "off");
        else localStorage.removeItem(MODE);
      } catch {
        // Without storage, the mode stays on.
        return echo("Copilot's mode needs the browser's storage");
      }
      if (off) dismiss();
      echo(
        off
          ? "Copilot's suggestions are off in this browser"
          : options.on()
            ? "Copilot's suggestions are on"
            : "Copilot's suggestions are on in this browser, but off here in config.yaml",
      );
    },
  };
}
