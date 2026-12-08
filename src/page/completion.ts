// The completion in the prompt box (BRIEF.org, "Agent actions"). A word at
// the start of the prompt or after a space shows a list above the box: a "/",
// or a "$" for Codex's skills, the agent's matching commands. complete-file
// shows the same list of the files and folders in the agent's working
// directory that match the path at the cursor, and a pick puts in the path,
// with an "@" in front where the typed path has one, for Claude Code's
// mention of the file. complete-word shows the list for any word, as
// Emacs's company does: the words of the conversation's newest prompts and
// replies and of the draft that fit the word at the cursor, and after an
// open backtick the symbols, the texts of their inline code. The other
// conversations supply words too (words.ts on the server), which come after
// the conversation's own and the draft's. The list keeps
// its keys while it shows, as the palette does: ↑, ↓, C-p, and C-n move, TAB
// and RET complete, and ESC and C-g close it. RET on a command or a file that
// the word already names sends the prompt as usual.
//
// In a snippet's field that offers values (snippets.ts), the list shows
// these values, and a pick moves on to the next field.
//
// The server asks the agent's program for its commands (programs.ts), which
// can take a few seconds, so they load once the box has the focus, and stay.
// The agent adds and deletes files as it works, so the files load each time
// complete-file opens the list (files.ts). A path that starts with "/",
// "~/", or an environment variable, such as "/et" or "$HOME/pr", lists what
// its folder holds, here "/" or "$HOME/", and loads again for each folder
// that the path names. "$" lists the variables that name files and folders.
//
// The Start dialog's folder field shows the same list of the folders under
// the home folder (completeFolders).

import type { Entry as ConversationEntry } from "../conversation/entries.ts";
import type { SnippetFields } from "./snippets.ts";

/** An entry of the list, such as "/compact", "src/main.ts", or a word. */
export interface Entry {
  name: string;
  description: string;
}

/** config.yaml's completion section. */
export interface CompletionSettings {
  /** Whether complete-word lists words. */
  list: boolean;
  /** How many of a conversation's newest prompts and replies supply the words. */
  messages: number;
  /** Whether the other conversations supply words too: the server reads this one (words.ts). */
  otherConversations: boolean;
  /** For how many days a closed agent's conversation supplies words. The server reads this one too. */
  closedDays: number;
  /** Whether Copilot's suggestions show (copilot.ts). */
  copilot: boolean;
  /** For how many milliseconds the typing pauses before the box asks Copilot. */
  copilotIdleDelay: number;
  /** Whether a pause asks Copilot with text after the cursor, or only with white space there. */
  copilotInsideText: boolean;
  /** The command of the Copilot language server, as a list of words. Only the server reads it. */
  copilotCommand: string[];
  /** The text that leads the document that Copilot completes (documentBefore in copilot.ts). */
  copilotPrompt: string;
  /** The model of the suggestions: "github" for GitHub Copilot, or a model that llama-server serves. Only the server reads this and the settings below. */
  copilotModel: string;
  /** llama-server's address, for a local copilotModel. */
  copilotLlamaServer: string;
  /** The least probability of a token that a local model's suggestion keeps: it ends before the first token below it. */
  copilotGate: number;
  /** The most tokens that a local model writes for a suggestion. */
  copilotMaxTokens: number;
  /** The most words that a suggestion keeps, or 0 for no limit. */
  copilotMaxWords: number;
  /** The sampling temperature of a local model: 0 always takes the likeliest token. */
  copilotTemperature: number;
  /** Whether a local model's suggestion ends at the end of its line. */
  copilotStopAtNewline: boolean;
}

/** The defaults. The repo's config.yaml says the same. */
export const DEFAULT_COMPLETION: CompletionSettings = {
  list: true,
  messages: 20,
  otherConversations: true,
  closedDays: 7,
  copilot: false,
  copilotIdleDelay: 300,
  copilotInsideText: false,
  copilotCommand: ["copilot-language-server", "--stdio"],
  copilotPrompt:
    "# Instructions for the coding agent\n\nEach section is one instruction that I typed for my coding agent, in my own words. The agent's replies are quoted for context.",
  copilotModel: "qwen2.5-coder-7b",
  copilotLlamaServer: "http://127.0.0.1:8012",
  copilotGate: 0.6,
  copilotMaxTokens: 16,
  copilotMaxWords: 0,
  copilotTemperature: 0,
  copilotStopAtNewline: true,
};

/** The most entries that the list shows. More letters find the others. */
const MAX_SHOWN = 200;

/** The command to complete around the cursor: "/…" or "$…", at the start of the prompt or after a space. */
export function completionWord(
  text: string,
  cursor: number,
): { start: number; end: number; word: string } | null {
  const word = /(?:^|\s)([/$]\S*)$/.exec(text.slice(0, cursor))?.[1];
  if (word === undefined) return null;
  const rest = /^\S*/.exec(text.slice(cursor))?.[0] ?? "";
  return { start: cursor - word.length, end: cursor + rest.length, word };
}

/**
 * The folder that a typed path (without its leading "@") asks the server to
 * list: "/…/" for an absolute path, "~/…/" for a home path (including bare
 * "~"), "$" for an environment variable name, "$NAME/…/" under one, or "" for
 * the agent's working directory.
 */
export function fileFolder(path: string): string {
  if (path === "~") return "~/";
  if (/^(?:\/|~\/|\$)/.test(path))
    return path.slice(0, path.lastIndexOf("/") + 1) || "$";
  return "";
}

/**
 * The path to complete around the cursor (complete-file): the text up to a
 * space or a backtick on either side, such as "src/ma", "@~/pro", or "" after
 * a space.
 */
export function pathAt(
  text: string,
  cursor: number,
): { start: number; end: number; word: string } {
  const word = /[^\s`]*$/.exec(text.slice(0, cursor))?.[0] ?? "";
  const rest = /^[^\s`]*/.exec(text.slice(cursor))?.[0] ?? "";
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

/** A word or a symbol in a message or the draft. */
export interface Use {
  text: string;
  symbol: boolean;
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
    for (const { text: word, symbol } of found)
      uses.push({ text: word, symbol });
  }
  return uses.reverse();
}

/** The newest prompts and replies among a conversation's entries, oldest first. */
export function recentEntries(
  entries: readonly ConversationEntry[],
  count: number,
) {
  const messages = entries
    .flatMap((e) => (e.kind === "prompt" || e.kind === "reply" ? [e] : []))
    .sort((a, b) => a.at - b.at);
  return messages.slice(Math.max(0, messages.length - count));
}

/** Their texts. */
export function recentMessages(
  entries: readonly ConversationEntry[],
  count: number,
): string[] {
  return recentEntries(entries, count).map((e) => e.text);
}

/**
 * What a pick from the list puts in place of the typed word. A command and a
 * file get a space after them, and a folder none, so that the list goes on
 * with what the folder holds. A word goes in as listed, with a capital first
 * letter where Robert typed one, as at the start of a sentence. A symbol gets
 * its closing backtick, unless `next`, the character after the word, is one,
 * and so does a file `quoted` in a backtick, as "`src/main.ts`". A snippet
 * field's value goes in as listed.
 */
export function pickText(
  source: Spot["source"],
  typed: string,
  name: string,
  next: string | undefined,
  quoted = false,
): string {
  if (source === "choices") return name;
  const closes =
    source === "symbols" ||
    (source === "files" && quoted && !name.endsWith("/"));
  if (closes) return next === "`" ? name : `${name}\``;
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
 * A file's entry: its path. A path with a space goes in quotes, which Claude
 * Code reads too, after an "@".
 */
export function fileEntry(path: string): Entry {
  return { name: /\s/.test(path) ? `"${path}"` : path, description: "" };
}

/**
 * The entries that start with a sigil, such as "/", and match the typed
 * letters after it, fuzzily: their names hold the letters in order, in any
 * case, such as "/delcl" for "/delegate-to-claude" and "@srvfil" for
 * "@src/server/files.ts". Words have no sigil, and files have one only when
 * the typed path starts with "@". The best come first: those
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
  /** Lists the files that fit the path at the cursor (complete-file). */
  listFiles(): void;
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
 * Adds the completion to a prompt box. `commands` fetches the commands of
 * the agent that the box is for, and `files` the paths in its working
 * directory, a folder's with a "/" at the end, or, given a folder such as
 * "/etc/" or "~/", what that folder holds. Each returns null without an
 * agent.
 * `messages` gives the texts of the conversation's newest prompts and
 * replies, oldest first, and
 * `others` those of the other conversations, the least fitting first.
 * `fields` are the box's snippet fields.
 */
export function createCompletion(options: {
  box: HTMLTextAreaElement;
  commands: () => Promise<Entry[]> | null;
  files: (folder?: string) => Promise<string[]> | null;
  messages: () => readonly string[];
  others: () => readonly string[];
  fields: SnippetFields;
  mark?: () => void;
}): Completion {
  const { box } = options;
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
  /** The folder that the loaded files are in, such as "/etc/", "~/", or "$" for the variables, or "" for the working directory. */
  let filesFolder = "";
  const files = source(
    "files",
    () =>
      options
        .files(filesFolder || undefined)
        ?.then((paths) => paths.map(fileEntry)) ?? null,
  );
  /** The list's entries, and the selected one. */
  let shown: Entry[] = [];
  let selected = 0;
  /**
   * The list that complete-word or complete-file opened, with where the word
   * starts that it opened on, or null. The list stays while the cursor is in
   * that word.
   */
  let opened: { list: "words" | "files"; start: number } | null = null;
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
    opened = null;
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
    if (opened?.list === "files") {
      const path = pathAt(box.value, cursor);
      return path.start === opened.start ? { ...path, source: "files" } : null;
    }
    const found = completionWord(box.value, cursor);
    if (found) return { ...found, source: "commands" };
    if (opened === null) return null;
    const word = wordAt(box.value, cursor);
    if (word.start !== opened.start) return null;
    return {
      start: word.start,
      end: word.end,
      word: word.typed,
      source: word.symbol ? "symbols" : "words",
    };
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
      let sigil = spot.word.slice(0, 1);
      if (from === files) {
        // A typed "@" stays in front of each file, for Claude Code.
        sigil = spot.word.startsWith("@") ? "@" : "";
        // A path such as "/et", "~", "~/pr", or "$HOME/pr" lists its folder,
        // and "$HO" the variables, as the folder "$".
        const path = spot.word.slice(sigil.length);
        const folder = fileFolder(path);
        if (folder !== filesFolder) forget(files);
        filesFolder = folder;
      }
      fetchEntries(from);
      const entries =
        from === files
          ? from.entries?.map((e) => ({ ...e, name: sigil + e.name }))
          : from.entries;
      all = entries
        ? matching(entries, sigil, spot.word.slice(sigil.length))
        : [];
      // Until the entries arrive, the list says why it is empty.
      const waiting = !from.entries && (from.loading || from.failure);
      note = waiting
        ? from.failure || `Loading the ${from.what}…`
        : from === files && from.entries && !all.length
          ? "No file fits"
          : "";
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
    select(first);
  }

  function select(index: number): void {
    selected = Math.max(0, Math.min(index, shown.length - 1));
    markSelected(node, selected);
  }

  /** Puts the selected entry in place of the word (pickText). */
  function complete(spot: Spot): void {
    const entry = shown[selected];
    if (!entry) {
      close();
      return;
    }
    const next = box.value[spot.end];
    // A path may follow a backtick (pathAt).
    const quoted = box.value[spot.start - 1] === "`";
    const text = pickText(spot.source, spot.word, entry.name, next, quoted);
    // The list of words closes after a pick, though the word goes on. The
    // list of files goes on after a folder, and closes after a file.
    if (
      opened?.list === "words" ||
      (opened?.list === "files" && !entry.name.endsWith("/"))
    )
      opened = null;
    box.setSelectionRange(spot.start, spot.end);
    options.mark?.();
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on, and that updates the list.
    document.execCommand("insertText", false, text);
    if (spot.source === "choices") options.fields.next();
  }

  box.addEventListener("focus", () => fetchEntries(commands));
  box.addEventListener("input", () => {
    // A mirror that takes its field's text is no typing.
    if (!options.fields.syncing()) update();
  });
  box.addEventListener("blur", close);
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
    },
    listWords() {
      if (document.activeElement !== box) return;
      // On a command's word, update shows that list again.
      opened = {
        list: "words",
        start: wordAt(box.value, box.selectionStart).start,
      };
      update();
    },
    listFiles() {
      if (document.activeElement !== box) return;
      forget(files);
      opened = {
        list: "files",
        start: pathAt(box.value, box.selectionStart).start,
      };
      update();
    },
  };
}

/** GET /api/folders/<machine>: the machine's home folder, and the folders under it as "~/…/". */
interface Folders {
  home: string;
  folders: string[];
}

/**
 * Adds the completion of folders to the Start dialog's folder field: once
 * Robert types, a list under the field shows the folders under the home
 * folder that the field's text matches, fuzzily, as complete-file matches
 * files. A typed path in the home folder matches as "~/…", and one outside
 * it gets no list. The server lists 5 levels of folders, without hidden ones, and
 * without node_modules and target. The list keeps the keys of
 * the prompt box's list. TAB puts the folder in the field, and the list
 * goes on with what it holds. RET puts it in and closes the list, so Robert
 * goes on with the dialog's other fields. While the list shows, RET never
 * starts the agent.
 *
 * `load` asks the server for a machine's folders, as the dialog opens, so
 * they are there once Robert types. It also closes the list.
 */
export function completeFolders(field: HTMLInputElement): {
  load(machine: string): void;
  abort(): void;
} {
  const node = document.createElement("div");
  node.className = "completion";
  node.setAttribute("role", "listbox");
  node.setAttribute("aria-label", "Folders");
  node.hidden = true;
  (field.closest("label") ?? field).after(node);
  let folders: { home: string; entries: Entry[] } | null = null;
  /** Why the folders are not there yet. */
  let note = "";
  let loading: Promise<void> | null = null;
  let controller: AbortController | null = null;
  /** Whether Robert typed in the field since the dialog opened or the list closed. */
  let typed = false;
  let shown: Entry[] = [];
  let selected = 0;

  /** The field's text, with a leading home folder as "~". */
  function query(): string {
    const value = field.value.trim();
    const home = folders?.home;
    return home && (value === home || value.startsWith(`${home}/`))
      ? `~${value.slice(home.length)}`
      : value;
  }

  function update(): void {
    // A path outside the home folder gets no list, so RET takes it as it is.
    const outside = query().startsWith("/");
    if (!typed || outside || document.activeElement !== field) {
      close();
      return;
    }
    const all = folders ? matching(folders.entries, "", query()) : [];
    shown = all.slice(0, MAX_SHOWN);
    const more = all.length - shown.length;
    node.replaceChildren(
      ...(folders
        ? shown.map((entry, i) => row(entry.name, "", i))
        : [row("", note, -1)]),
      ...(more > 0 ? [row("", `${more} more match`, -1)] : []),
    );
    node.hidden = !!folders && !shown.length;
    select(0);
  }

  function select(index: number): void {
    selected = Math.max(0, Math.min(index, shown.length - 1));
    markSelected(node, selected);
  }

  function close(): void {
    typed = false;
    node.hidden = true;
    shown = [];
  }

  function pick(): void {
    const entry = shown[selected];
    if (!entry) return;
    field.select();
    // insertText keeps the field's undo history, and its input event
    // updates the list.
    document.execCommand("insertText", false, entry.name);
  }

  field.addEventListener("input", () => {
    typed = true;
    update();
  });
  field.addEventListener("blur", close);
  field.addEventListener("keydown", (e) => {
    if (node.hidden) return;
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    let handled = true;
    // The list closes, and the dialog stays.
    if (e.key === "Escape" || isCtrl(e, "g")) close();
    else if (e.key === "Enter" && plain) {
      pick();
      close();
    } else if (!shown.length) handled = false;
    else if (e.key === "ArrowDown" || isCtrl(e, "n")) select(selected + 1);
    else if (e.key === "ArrowUp" || isCtrl(e, "p")) select(selected - 1);
    else if (e.key === "Tab" && plain) pick();
    else handled = false;
    if (handled) e.preventDefault();
  });
  // A click picks a folder. The field keeps the focus.
  node.addEventListener("mousedown", (e) => e.preventDefault());
  node.addEventListener("click", (e) => {
    const option = (e.target as Element).closest<HTMLElement>("[data-index]");
    const index = Number(option?.dataset.index ?? -1);
    if (index < 0) return;
    select(index);
    pick();
  });

  return {
    load(machine) {
      close();
      controller?.abort();
      controller = new AbortController();
      folders = null;
      note = "Loading the folders…";
      const request: Promise<void> = fetch(
        `/api/folders/${encodeURIComponent(machine)}`,
        { signal: controller.signal },
      )
        .then(async (res) => {
          const reply = await res.json().catch(() => undefined);
          if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
          const { home, folders: list } = reply as Folders;
          if (loading !== request) return;
          const entries = list.map((name) => ({ name, description: "" }));
          folders = { home, entries };
        })
        .catch((err) => {
          if (loading === request)
            note = `Could not list the folders: ${err instanceof Error ? err.message : err}`;
        })
        .then(() => {
          if (loading === request) update();
        });
      loading = request;
    },
    abort() {
      close();
      controller?.abort();
      controller = null;
      loading = null;
    },
  };
}

/** A row of a list. Names and descriptions come from the agent's machine, so they go in as text. */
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

/** Marks the list's row at `index` as selected, and scrolls to it. */
function markSelected(node: HTMLElement, index: number): void {
  for (const option of node.children) {
    const on =
      option instanceof HTMLElement && option.dataset.index === String(index);
    option.setAttribute("aria-selected", String(on));
    if (on) option.scrollIntoView({ block: "nearest" });
  }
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
