// The completion in the prompt box (BRIEF.org, "Agent actions"). A word at
// the start of the prompt or after a space shows a list above the box: a "/",
// or a "$" for Codex's skills, the agent's matching commands, and an "@" the
// matching files and folders in the agent's working directory, as Claude
// Code's own "@" does. complete-word shows the same list for any word, as
// Emacs's company does: the words of the conversation's newest prompts and
// replies and of the draft that fit the word at the cursor, and after an
// open backtick the symbols, the texts of their inline code. The other
// conversations supply words too (words.ts on the server), which come after
// the conversation's own and the draft's. The list keeps
// its keys while it shows, as the palette does: ↑, ↓, C-p, and C-n move, TAB
// and RET complete, and ESC and C-g close it. RET on a command or a file that
// the word already names sends the prompt as usual.
//
// While Robert types at the end of a line, ghost text after the cursor shows
// the rest of the newest word or symbol that fits, as Copilot does, and
// accept-word puts it in. A word that followed the same word as the typed one
// comes first. In a snippet's field that offers values (snippets.ts), the
// list shows these values, and a pick moves on to the next field. OverType
// redraws its copy of the text at each change and each
// move of the cursor, which drops the ghost text, so the panel has it drawn
// again after each redraw (drawGhost).
//
// The server asks the agent's program for its commands (programs.ts), which
// can take a few seconds, so they load once the box has the focus, and stay.
// The agent adds and deletes files as it works, so the files load each time
// the list opens on an "@" (files.ts).

import type { Entry as ConversationEntry } from "../conversation/entries.ts";
import type { SnippetFields } from "./snippets.ts";

/** An entry of the list, such as "/compact", "@src/main.ts", or a word. */
export interface Entry {
  name: string;
  description: string;
}

/** config.yaml's completion section. */
export interface CompletionSettings {
  /** Whether ghost text shows. */
  ghost: boolean;
  /** Whether complete-word lists words. */
  list: boolean;
  /** How many of a conversation's newest prompts and replies supply the words. */
  messages: number;
  /** Whether the other conversations supply words too: the server reads this one (words.ts). */
  otherConversations: boolean;
  /** For how many days a closed agent's conversation supplies words. The server reads this one too. */
  closedDays: number;
  /** The fewest letters of a word typed before its ghost text shows, at least 1. */
  minWordLength: number;
  /** The fewest characters typed after a backtick before a symbol's ghost text shows. */
  minSymbolLength: number;
  /** The fewest characters that ghost text adds when it shows up, the closing backtick not counted. */
  minGhostLength: number;
}

/** The defaults. The repo's config.yaml says the same. */
export const DEFAULT_COMPLETION: CompletionSettings = {
  ghost: true,
  list: true,
  messages: 20,
  otherConversations: true,
  closedDays: 7,
  minWordLength: 3,
  minSymbolLength: 1,
  minGhostLength: 3,
};

/** The most entries that the list shows. More letters find the others. */
const MAX_SHOWN = 200;

/** The word to complete around the cursor: "/…", "$…", or "@…", at the start of the prompt or after a space. */
export function completionWord(
  text: string,
  cursor: number,
): { start: number; end: number; word: string } | null {
  const before = text.slice(0, cursor);
  const word = /(?:^|\s)([/$@]\S*)$/.exec(before)?.[1];
  if (word === undefined) return null;
  const rest = /^\S*/.exec(text.slice(cursor))?.[0] ?? "";
  return { start: cursor - word.length, end: cursor + rest.length, word };
}

/**
 * A word: letters, digits, and underscores, also joined by single dashes,
 * dots, and slashes, as in "space_membership", "herdr-dashboard", and
 * "src/main.ts". A word ends before a dot or a dash at its end, as at the
 * end of a sentence.
 */
const WORDS = /[\p{L}\p{N}_]+(?:[-./][\p{L}\p{N}_]+)*/gu;
/** The part of a word before the cursor. While Robert types, it may end in a dash, a dot, or a slash. */
const WORD_BEFORE = /[\p{L}\p{N}_][\p{L}\p{N}_\-./]*$/u;
/** The part of a word after the cursor. It ends as a word does, so a pick keeps a sentence's period. */
const WORD_AFTER = /^[\p{L}\p{N}_]*(?:[-./][\p{L}\p{N}_]+)*/u;
/** A symbol: the text of inline code on one line. */
const SYMBOLS = /`([^`\n]+)`/g;

/** A word or a symbol to complete at the cursor. */
export interface WordSpot {
  start: number;
  /** Where it ends, after the cursor too. */
  end: number;
  /** What is typed of it before the cursor. */
  typed: string;
  /** Whether it is a symbol: a backtick before it on its line opened inline code. */
  symbol: boolean;
}

/**
 * The word or the symbol at the cursor. After an odd number of backticks on
 * the line, it is a symbol from the last of them up to the next backtick.
 * Else it is the word around the cursor, which may be empty, as after a
 * space.
 */
export function wordAt(text: string, cursor: number): WordSpot {
  const line = text.slice(text.lastIndexOf("\n", cursor - 1) + 1, cursor);
  const after = text.slice(cursor);
  const symbol = line.split("`").length % 2 === 0;
  const typed = symbol
    ? line.slice(line.lastIndexOf("`") + 1)
    : (WORD_BEFORE.exec(line)?.[0] ?? "");
  const rest = (symbol ? /^[^`\n]*/ : WORD_AFTER).exec(after)?.[0] ?? "";
  return {
    start: cursor - typed.length,
    end: cursor + rest.length,
    typed,
    symbol,
  };
}

/** A word or a symbol in a message or the draft, and the word before it in lower case, its context. */
export interface Use {
  text: string;
  symbol: boolean;
  after: string;
}

/**
 * The words and the symbols of texts, which come oldest first, as a list
 * with the newest first: the last text's last word is first. A symbol's
 * words count as words too.
 */
export function wordUses(texts: readonly string[]): Use[] {
  const uses: Use[] = [];
  for (const text of texts) {
    const found = [
      ...[...text.matchAll(WORDS)].map((m) => ({
        at: m.index,
        text: m[0],
        symbol: false,
      })),
      ...[...text.matchAll(SYMBOLS)].map((m) => ({
        at: m.index,
        text: m[1] ?? "",
        symbol: true,
      })),
    ].sort((a, b) => a.at - b.at);
    let after = "";
    for (const { text: word, symbol } of found) {
      uses.push({ text: word, symbol, after });
      if (!symbol) after = word.toLowerCase();
    }
  }
  return uses.reverse();
}

/** The texts of the newest prompts and replies among a conversation's entries, oldest first. */
export function recentMessages(
  entries: readonly ConversationEntry[],
  count: number,
): string[] {
  const messages = entries
    .flatMap((e) => (e.kind === "prompt" || e.kind === "reply" ? [e] : []))
    .sort((a, b) => a.at - b.at);
  return messages
    .slice(Math.max(0, messages.length - count))
    .map((e) => e.text);
}

/**
 * The ghost text at the cursor: the rest of the newest word that starts with
 * the typed letters, apart from the case of the first one, or after an open
 * backtick the rest of the newest symbol that starts with the typed text,
 * and the closing backtick. The typed letters stay as they are. A use that
 * followed the same word as the typed one comes first. Null unless the
 * cursor ends its line, so that the ghost text covers no text, and unless
 * enough is typed and the rest is long enough. `uses` leaves out the typed
 * word itself.
 */
export function ghostText(
  text: string,
  cursor: number,
  uses: readonly Use[],
  settings: CompletionSettings,
): string | null {
  if (cursor < text.length && text[cursor] !== "\n") return null;
  const spot = wordAt(text, cursor);
  const least = spot.symbol ? settings.minSymbolLength : settings.minWordLength;
  if (spot.typed.length < least) return null;
  // Prose capitalizes the first word of a sentence, so a word's first
  // letter matches in either case. Code does not, so symbols match as typed.
  const { typed } = spot;
  const fits = (use: Use) =>
    use.symbol === spot.symbol &&
    use.text.length - typed.length >= settings.minGhostLength &&
    (spot.symbol
      ? use.text.startsWith(typed)
      : use.text.slice(0, 1).toLowerCase() ===
          typed.slice(0, 1).toLowerCase() &&
        use.text.slice(1).startsWith(typed.slice(1)));
  const after = text.slice(0, spot.start).match(WORDS)?.at(-1)?.toLowerCase();
  const best =
    uses.find((use) => fits(use) && use.after === after) ?? uses.find(fits);
  if (!best) return null;
  const rest = best.text.slice(typed.length);
  return spot.symbol ? `${rest}\`` : rest;
}

/**
 * What a pick from the list puts in place of the typed word. A command and a
 * file get a space after them, and a folder none, so that the list goes on
 * with what the folder holds. A word goes in as listed, with a capital first
 * letter where Robert typed one, as at the start of a sentence. A symbol gets
 * its closing backtick, unless `next`, the character after the word, is one.
 * A snippet field's value goes in as listed.
 */
export function pickText(
  source: Spot["source"],
  typed: string,
  name: string,
  next: string | undefined,
): string {
  if (source === "choices") return name;
  if (source === "symbols") return next === "`" ? name : `${name}\``;
  if (source === "words") {
    const first = typed.slice(0, 1);
    const capital = first !== first.toLowerCase();
    return capital && name.slice(0, 1) === first.toLowerCase()
      ? first + name.slice(1)
      : name;
  }
  return name.endsWith("/") ? name : `${name} `;
}

/**
 * A file's entry: "@" and its path, which Claude Code reads as the file. A
 * path with a space goes in quotes, which Claude Code reads too.
 */
export function fileEntry(path: string): Entry {
  return { name: /\s/.test(path) ? `@"${path}"` : `@${path}`, description: "" };
}

/**
 * The entries that start with a sigil, such as "/", and match the typed
 * letters after it, fuzzily: their names hold the letters in order, in any
 * case, such as "/delcl" for "/delegate-to-claude" and "@srvfil" for
 * "@src/server/files.ts". Words have no sigil. The best come first: those
 * whose last part holds the letters, as a file's own name does, before those
 * whose folders do, then by rank, then those in fewer folders. A folder that
 * the word already names gives way to what it holds.
 */
export function matching(
  entries: Entry[],
  sigil: string,
  typed: string,
): Entry[] {
  const letters = typed.toLowerCase();
  const ranked = entries.flatMap((entry) => {
    if (!entry.name.startsWith(sigil)) return [];
    if (entry.name === sigil + typed && typed.endsWith("/")) return [];
    const path = entry.name.slice(sigil.length).toLowerCase();
    const bare = path.replace(/\/$/, "");
    const own = rank(bare.slice(bare.lastIndexOf("/") + 1), letters);
    const at = own ?? rank(path, letters);
    if (at === null) return [];
    const depth = bare.split("/").length;
    return [{ entry, inFolders: own === null ? 1 : 0, at, depth }];
  });
  // The sort is stable, so equal ranks keep the given order.
  return ranked
    .sort(
      (a, b) => a.inFolders - b.inFolders || a.at - b.at || a.depth - b.depth,
    )
    .map((r) => r.entry);
}

/**
 * How well a name matches the typed letters, lower is better, or null when
 * it does not hold them in order: 0 when it starts with them, 1 when it
 * holds them together, and else 2 plus how far apart they lie.
 */
function rank(name: string, typed: string): number | null {
  if (name.startsWith(typed)) return 0;
  if (name.includes(typed)) return 1;
  // The closest run of the letters, from each place the first one appears.
  let closest = Number.POSITIVE_INFINITY;
  const [head = "", ...tail] = typed;
  for (
    let start = name.indexOf(head);
    start >= 0;
    start = name.indexOf(head, start + 1)
  ) {
    let at = start;
    for (const letter of tail) {
      at = name.indexOf(letter, at + 1);
      if (at < 0) break;
    }
    // A later start leaves less of the name, so it fails too.
    if (at < 0) break;
    closest = Math.min(closest, at - start);
  }
  return closest === Number.POSITIVE_INFINITY ? null : 2 + closest;
}

export interface Completion {
  /** The list. The panel puts it above the prompt box. */
  node: HTMLElement;
  /** Forgets the loaded entries, for another agent, and closes the list. */
  reset(): void;
  /** Shows the list that fits the cursor now, or closes it, as after a move to a snippet's field. */
  update(): void;
  /** Lists the words or the symbols that fit the word at the cursor (complete-word). */
  listWords(): void;
  /** Puts the ghost text in, and returns whether one showed (accept-word). */
  acceptGhost(): boolean;
  /** Draws the ghost text into OverType's copy of the text, after OverType redrew it. */
  drawGhost(): void;
}

/** Entries that load from the server, once they arrived, or why they did not. */
interface Source {
  what: string;
  load: () => Promise<Entry[]> | null;
  entries: Entry[] | null;
  failure: string;
  loading: Promise<unknown> | null;
}

/** The word that the list completes, and where its entries come from. */
export interface Spot {
  start: number;
  end: number;
  /** The typed word, with its sigil. A selected entry may already name it. */
  word: string;
  source: "commands" | "files" | "words" | "symbols" | "choices";
}

/**
 * Adds the completion to a prompt box. `preview` is OverType's copy of the
 * box's text. `commands` fetches the commands of the agent that the box is
 * for, and `files` the paths in its working directory, a folder's with a
 * "/" at the end. Each returns null without an agent. `messages` gives the
 * texts of the conversation's newest prompts and replies, oldest first, and
 * `others` those of the other conversations, the least fitting first.
 * `fields` are the box's snippet fields.
 */
export function createCompletion(options: {
  box: HTMLTextAreaElement;
  preview: HTMLElement;
  commands: () => Promise<Entry[]> | null;
  files: () => Promise<string[]> | null;
  messages: () => readonly string[];
  others: () => readonly string[];
  settings: () => CompletionSettings;
  fields: SnippetFields;
}): Completion {
  const { box, preview, settings } = options;
  const node = document.createElement("div");
  node.className = "completion";
  node.setAttribute("role", "listbox");
  node.setAttribute("aria-label", "Completions");
  node.hidden = true;

  const source = (what: string, request: Source["load"]): Source => ({
    what,
    load: request,
    entries: null,
    failure: "",
    loading: null,
  });
  const commands = source("commands", options.commands);
  const files = source(
    "files",
    () => options.files()?.then((paths) => paths.map(fileEntry)) ?? null,
  );
  /** The list's entries, and the selected one. */
  let shown: Entry[] = [];
  let selected = 0;
  /**
   * Where the word starts that complete-word opened the list on, or null.
   * The list stays while the cursor is in that word.
   */
  let wordsFrom: number | null = null;
  /**
   * Where the last typed character left the cursor, or -1. Ghost text shows
   * only there, so a move of the cursor hides it until Robert types again.
   */
  let typedTo = -1;
  /** The ghost text on screen and where it starts, at the cursor. accept-word puts it in. */
  let drawn: { at: number; text: string } | null = null;
  const ownUses = usesOf(options.messages);
  const otherUses = usesOf(options.others);

  function fetchEntries(from: Source): void {
    if (from.entries || from.failure || from.loading) return;
    const request = from.load();
    if (!request) return;
    const settled = request.then(
      (list) => {
        if (from.loading === settled) from.entries = list;
      },
      (err) => {
        if (from.loading === settled)
          from.failure = `Could not list the ${from.what}: ${err instanceof Error ? err.message : err}`;
      },
    );
    from.loading = settled;
    void settled.then(() => {
      if (from.loading === settled) update();
    });
  }

  function forget(from: Source): void {
    from.entries = null;
    from.failure = "";
    from.loading = null;
  }

  function close(): void {
    node.hidden = true;
    shown = [];
    wordsFrom = null;
    forget(files);
  }

  /** The uses of the words of the draft, without the word to complete, and of the conversation's messages: the draft's first. */
  function uses(spot: { start: number; end: number }): Use[] {
    const draft = box.value.slice(0, spot.start) + box.value.slice(spot.end);
    return [...wordUses([draft]), ...ownUses()];
  }

  /** The word that the list completes at the cursor, or null when the list has none. */
  function spotAt(): Spot | null {
    const cursor = box.selectionStart;
    if (document.activeElement !== box) return null;
    // A snippet's field with values: the typed start of a value, or
    // nothing while the whole field is selected, as its default is at first.
    const choice = options.fields.choice();
    if (choice && choice.start <= cursor && box.selectionEnd <= choice.end) {
      const whole = box.selectionEnd - cursor === choice.end - choice.start;
      const word = whole ? "" : box.value.slice(choice.start, cursor);
      return { start: choice.start, end: choice.end, word, source: "choices" };
    }
    if (cursor !== box.selectionEnd) return null;
    const found = completionWord(box.value, cursor);
    if (found)
      return { ...found, source: found.word[0] === "@" ? "files" : "commands" };
    if (wordsFrom === null) return null;
    const word = wordAt(box.value, cursor);
    if (word.start !== wordsFrom) return null;
    return {
      start: word.start,
      end: word.end,
      word: word.typed,
      source: word.symbol ? "symbols" : "words",
    };
  }

  /** A row of the list. Names and descriptions come from the agent's machine, so they go in as text. */
  function row(name: string, description: string, index: number): HTMLElement {
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    option.dataset.index = String(index);
    const label = document.createElement("span");
    label.className = "name";
    label.textContent = name;
    const about = document.createElement("span");
    about.className = "description";
    about.textContent = description;
    // A note, such as "Loading the commands…", has no name.
    option.append(...(name ? [label] : []), about);
    return option;
  }

  /** Shows the entries that the word at the cursor matches, or closes the list. */
  function update(): void {
    const spot = spotAt();
    if (!spot) {
      close();
      return;
    }
    let all: Entry[];
    let note: string;
    /** The entry that the list selects at first. */
    let first = 0;
    if (spot.source === "commands" || spot.source === "files") {
      const from = spot.source === "files" ? files : commands;
      fetchEntries(from);
      all = from.entries
        ? matching(from.entries, spot.word.slice(0, 1), spot.word.slice(1))
        : [];
      // Until the entries arrive, the list says why it is empty.
      const waiting = !from.entries && (from.loading || from.failure);
      note = waiting ? from.failure || `Loading the ${from.what}…` : "";
    } else if (spot.source === "choices") {
      const values = options.fields.choice()?.values ?? [];
      const entries = values.map((name) => ({ name, description: "" }));
      const text = box.value.slice(spot.start, spot.end);
      // On the whole field, as after TAB or S-TAB to it, the list shows the
      // values in the snippet's order and selects the field's own, so a
      // pick keeps it. A text that is none of the values, also no text,
      // gets no list, so TAB moves on and keeps it too.
      if (spot.word) all = matching(entries, "", spot.word);
      else all = values.includes(text) ? entries : [];
      // A value typed in full is selected too, before a longer one.
      first = Math.max(
        0,
        all.findIndex((entry) => entry.name === text),
      );
      // Another value can be typed, so the list goes when none fits.
      note = "";
    } else {
      const symbol = spot.source === "symbols";
      // The sort of the matches keeps this order among equal ranks.
      const names = new Set(
        [...uses(spot), ...otherUses()]
          .filter((use) => use.symbol === symbol)
          .map((use) => use.text),
      );
      const entries = [...names].map((name) => ({ name, description: "" }));
      all = matching(entries, "", spot.word);
      note = all.length ? "" : `No ${symbol ? "symbol" : "word"} fits`;
    }
    shown = all.slice(0, MAX_SHOWN);
    const more = all.length - shown.length;
    node.replaceChildren(
      ...(note
        ? [row("", note, -1)]
        : shown.map((entry, i) => row(entry.name, entry.description, i))),
      ...(more > 0 ? [row("", `${more} more match`, -1)] : []),
    );
    node.hidden = !note && !shown.length;
    if (!node.hidden) hideGhost();
    select(first);
  }

  function select(index: number): void {
    selected = Math.max(0, Math.min(index, shown.length - 1));
    for (const option of node.children) {
      const on =
        option instanceof HTMLElement &&
        option.dataset.index === String(selected);
      option.setAttribute("aria-selected", String(on));
      if (on) option.scrollIntoView({ block: "nearest" });
    }
  }

  /** Puts the selected entry in place of the word (pickText). */
  function complete(spot: Spot): void {
    const entry = shown[selected];
    if (!entry) {
      close();
      return;
    }
    const next = box.value[spot.end];
    const text = pickText(spot.source, spot.word, entry.name, next);
    // The list of words closes after a pick, though the word goes on.
    wordsFrom = null;
    box.setSelectionRange(spot.start, spot.end);
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on, and that updates the list.
    document.execCommand("insertText", false, text);
    if (spot.source === "choices") options.fields.next();
  }

  function hideGhost(): void {
    preview.querySelector(".ghost-layer")?.remove();
    drawn = null;
  }

  box.addEventListener("focus", () => fetchEntries(commands));
  box.addEventListener("input", (e) => {
    // A mirror that takes its field's text is no typing.
    if (options.fields.syncing()) return;
    // A typed character, not a paste, a pick from the list, or ghost text.
    const typed =
      e instanceof InputEvent &&
      e.inputType === "insertText" &&
      [...(e.data ?? "")].length === 1;
    typedTo = typed ? box.selectionStart : -1;
    update();
  });
  box.addEventListener("blur", () => {
    close();
    hideGhost();
  });
  box.addEventListener("keydown", (e) => {
    if (node.hidden) return;
    // The cursor may have left the word, such as on ←.
    const spot = spotAt();
    if (!spot) return close();
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    const some = shown.length > 0;
    // In a snippet's fields, ESC and C-g end the snippet, and TAB moves to
    // the next field (snippets.ts): the list closes and leaves them the
    // key. Only a list of a field's values keeps TAB, for the pick.
    const inFields = options.fields.active();
    const quits = e.key === "Escape" || isCtrl(e, "g");
    const moves = e.key === "Tab" && plain && spot.source !== "choices";
    if (inFields && (quits || moves)) return close();
    let handled = true;
    if (quits) close();
    else if (!some) handled = false;
    else if (e.key === "ArrowDown" || isCtrl(e, "n")) select(selected + 1);
    else if (e.key === "ArrowUp" || isCtrl(e, "p")) select(selected - 1);
    else if (e.key === "Tab" && plain) complete(spot);
    else if (e.key === "Enter" && plain) {
      // A command or a file that the word already names sends, as RET does
      // without the list. A word or a symbol goes in, a symbol with its
      // closing backtick.
      const sigil = spot.source === "commands" || spot.source === "files";
      if (sigil && spot.word === shown[selected]?.name) {
        close();
        handled = false;
      } else complete(spot);
    } else handled = false;
    if (handled) e.preventDefault();
  });
  // A click picks an entry. The box keeps the focus.
  node.addEventListener("mousedown", (e) => e.preventDefault());
  node.addEventListener("click", (e) => {
    const option = (e.target as Element).closest<HTMLElement>("[data-index]");
    const index = Number(option?.dataset.index ?? -1);
    const spot = spotAt();
    if (index < 0 || !spot) return;
    select(index);
    complete(spot);
  });

  return {
    node,
    update,
    reset() {
      forget(commands);
      close();
      typedTo = -1;
      hideGhost();
    },
    listWords() {
      if (document.activeElement !== box) return;
      // On a command's or a file's word, update shows that list again.
      wordsFrom = wordAt(box.value, box.selectionStart).start;
      update();
    },
    acceptGhost() {
      const cursor = box.selectionStart;
      // The text on screen, while the cursor stays where it was drawn.
      const shows = drawn?.at === cursor && cursor === box.selectionEnd;
      if (drawn === null || !shows) return false;
      document.execCommand("insertText", false, drawn.text);
      return true;
    },
    drawGhost() {
      const before = drawn;
      hideGhost();
      const cursor = box.selectionStart;
      // A move of the cursor ends the typing that ghost text follows.
      if (cursor !== typedTo || cursor !== box.selectionEnd) typedTo = -1;
      const shows =
        settings().ghost &&
        node.hidden &&
        document.activeElement === box &&
        typedTo !== -1;
      if (!shows) return;
      // Ghost text stays while Robert types it on, also once its rest is
      // shorter than min-ghost-length, as Copilot's does. A redraw without
      // typing, as OverType's after the cursor settled, keeps it as it is.
      const typedOn =
        before !== null &&
        cursor === before.at + 1 &&
        box.value[before.at] === before.text[0] &&
        before.text.length > 1;
      const rest =
        before?.at === cursor
          ? before.text
          : typedOn
            ? before.text.slice(1)
            : // A word of another conversation shows only when none of the
              // conversation's own and of the draft fits.
              (ghostText(
                box.value,
                cursor,
                uses(wordAt(box.value, cursor)),
                settings(),
              ) ?? ghostText(box.value, cursor, otherUses(), settings()));
      if (rest === null) return;
      // The layer repeats the box's text up to the cursor unseen, as the
      // textarea lays it out, so the ghost text starts at the cursor. It
      // floats over OverType's own copy and scrolls with it (style.css).
      const layer = document.createElement("span");
      layer.className = "ghost-layer";
      layer.append(box.value.slice(0, cursor));
      preview.append(layer);
      // Ghost text that does not fit on the cursor's line would wrap, or
      // take the typed letters along to the next line, and cover the text
      // there. Either adds a line to the layer, so the ghost text shows only
      // when the layer keeps its height.
      const height = layer.offsetHeight;
      const shown = document.createElement("span");
      shown.className = "ghost";
      shown.textContent = rest;
      layer.append(shown);
      if (layer.offsetHeight === height) drawn = { at: cursor, text: rest };
      else layer.remove();
    },
  };
}

/** The uses of the words of the texts that `texts` gives, read again only when the texts changed. */
function usesOf(texts: () => readonly string[]): () => Use[] {
  let read: { texts: readonly string[]; uses: Use[] } = { texts: [], uses: [] };
  return () => {
    const now = texts();
    const same =
      now.length === read.texts.length &&
      now.every((text, i) => text === read.texts[i]);
    if (!same) read = { texts: now, uses: wordUses(now) };
    return read.uses;
  };
}

function isCtrl(e: KeyboardEvent, key: string): boolean {
  return e.ctrlKey && !e.altKey && !e.metaKey && e.key === key;
}
