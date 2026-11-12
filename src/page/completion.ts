// The completion in the prompt box (BRIEF.org, "Agent actions"). A word at
// the start of the prompt or after a space shows a list above the box: a "/",
// or a "$" for Codex's skills, the agent's matching commands, and an "@" the
// matching files and folders in the agent's working directory, as Claude
// Code's own "@" does. The list keeps its keys while it shows, as the palette
// does: ↑, ↓, C-p, and C-n move, TAB and RET complete, and ESC and C-g close
// it. RET on a word that already names the selected entry sends the prompt
// as usual.
//
// The server asks the agent's program for its commands (programs.ts), which
// can take a few seconds, so they load once the box has the focus, and stay.
// The agent adds and deletes files as it works, so the files load each time
// the list opens on an "@" (files.ts).

/** An entry of the list, such as "/compact" or "@src/main.ts". */
export interface Entry {
  name: string;
  description: string;
}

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
 * A file's entry: "@" and its path, which Claude Code reads as the file. A
 * path with a space goes in quotes, which Claude Code reads too.
 */
export function fileEntry(path: string): Entry {
  return { name: /\s/.test(path) ? `@"${path}"` : `@${path}`, description: "" };
}

/**
 * The entries that a word matches, fuzzily: those with its sigil whose name
 * holds the rest of the word's letters in order, in any case, such as
 * "/delcl" for "/delegate-to-claude" and "@srvfil" for
 * "@src/server/files.ts". The best come first: those whose last part holds
 * the letters, as a file's own name does, before those whose folders do,
 * then by rank, then those in fewer folders. A folder that the word already
 * names gives way to what it holds.
 */
export function matching(entries: Entry[], word: string): Entry[] {
  const typed = word.slice(1).toLowerCase();
  const ranked = entries.flatMap((entry) => {
    if (entry.name[0] !== word[0]) return [];
    if (entry.name === word && word.endsWith("/")) return [];
    const path = entry.name.slice(1).toLowerCase();
    const bare = path.replace(/\/$/, "");
    const own = rank(bare.slice(bare.lastIndexOf("/") + 1), typed);
    const at = own ?? rank(path, typed);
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
}

/** Entries that load from the server, once they arrived, or why they did not. */
interface Source {
  what: string;
  load: () => Promise<Entry[]> | null;
  entries: Entry[] | null;
  failure: string;
  loading: Promise<unknown> | null;
}

/**
 * Adds the completion to a prompt box. `commands` fetches the commands of
 * the agent that the box is for, and `files` the paths in its working
 * directory, a folder's with a "/" at the end. Each returns null without an
 * agent.
 */
export function createCompletion(
  box: HTMLTextAreaElement,
  load: {
    commands: () => Promise<Entry[]> | null;
    files: () => Promise<string[]> | null;
  },
): Completion {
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
  const commands = source("commands", load.commands);
  const files = source(
    "files",
    () => load.files()?.then((paths) => paths.map(fileEntry)) ?? null,
  );
  /** The list's entries, and the selected one. */
  let shown: Entry[] = [];
  let selected = 0;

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
    forget(files);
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
    const found =
      document.activeElement === box && box.selectionStart === box.selectionEnd
        ? completionWord(box.value, box.selectionStart)
        : null;
    if (!found) {
      close();
      return;
    }
    const from = found.word[0] === "@" ? files : commands;
    fetchEntries(from);
    const all = from.entries ? matching(from.entries, found.word) : [];
    shown = all.slice(0, MAX_SHOWN);
    const more = all.length - shown.length;
    // Until the entries arrive, the list says why it is empty.
    const waiting = !from.entries && (from.loading || from.failure);
    const note = waiting ? from.failure || `Loading the ${from.what}…` : "";
    node.replaceChildren(
      ...(note
        ? [row("", note, -1)]
        : shown.map((entry, i) => row(entry.name, entry.description, i))),
      ...(more > 0 ? [row("", `${more} more match`, -1)] : []),
    );
    node.hidden = !note && !shown.length;
    select(0);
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

  /**
   * Puts the selected entry in place of the word, with a space after it. A
   * folder gets none, so the list goes on with what the folder holds.
   */
  function complete(found: { start: number; end: number }): void {
    const entry = shown[selected];
    if (!entry) {
      close();
      return;
    }
    box.setSelectionRange(found.start, found.end);
    // insertText keeps the box's undo history and sends the input event
    // that OverType redraws on, and that updates the list.
    const folder = entry.name.endsWith("/");
    document.execCommand(
      "insertText",
      false,
      folder ? entry.name : `${entry.name} `,
    );
  }

  box.addEventListener("focus", () => fetchEntries(commands));
  box.addEventListener("input", update);
  box.addEventListener("blur", close);
  box.addEventListener("keydown", (e) => {
    if (node.hidden) return;
    // The cursor may have left the word, such as on ←.
    const found = completionWord(box.value, box.selectionStart);
    if (!found) return close();
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    const some = shown.length > 0;
    let handled = true;
    if (e.key === "Escape" || isCtrl(e, "g")) close();
    else if (!some) handled = false;
    else if (e.key === "ArrowDown" || isCtrl(e, "n")) select(selected + 1);
    else if (e.key === "ArrowUp" || isCtrl(e, "p")) select(selected - 1);
    else if (e.key === "Tab" && plain) complete(found);
    else if (e.key === "Enter" && plain) {
      // A word that already names the entry sends, as RET does without the list.
      if (found.word === shown[selected]?.name) {
        close();
        handled = false;
      } else complete(found);
    } else handled = false;
    if (handled) e.preventDefault();
  });
  // A click picks an entry. The box keeps the focus.
  node.addEventListener("mousedown", (e) => e.preventDefault());
  node.addEventListener("click", (e) => {
    const option = (e.target as Element).closest<HTMLElement>("[data-index]");
    const index = Number(option?.dataset.index ?? -1);
    const found = completionWord(box.value, box.selectionStart);
    if (index < 0 || !found) return;
    select(index);
    complete(found);
  });

  return {
    node,
    reset() {
      forget(commands);
      close();
    },
  };
}

function isCtrl(e: KeyboardEvent, key: string): boolean {
  return e.ctrlKey && !e.altKey && !e.metaKey && e.key === key;
}
