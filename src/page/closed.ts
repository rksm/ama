// The Recently closed page, the frame's buffer at /closed (frame.ts). It
// shows the answers of GET /api/closed (src/view/closed.ts), grouped by day,
// and does not update live. The search box and the machine select live in
// the address's query, as on the overview, and each change fetches the
// first page again. Keys drive it as BRIEF.org's "Keyboard" says; the
// selected item is an entry.
//
// It is a page module as frame.ts says: mountClosed builds the buffer in its
// root, and all of it ends with the signal.

import { errorMessage } from "../shared/errors.ts";
import {
  type ClosedAgentJson,
  type ClosedAgentsJson,
  dayGroups,
} from "../view/closed.ts";
import { age, shortSession, when } from "../view/view.ts";
import type { Place } from "./buffers.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  setAddress,
} from "./frame.ts";
import {
  badge,
  bindReferences,
  esc,
  fmt,
  iconButton,
  labelChip,
  noteHtml,
  setByHand,
  workLink,
} from "./html.ts";
import {
  echo,
  openLinks,
  type Run,
  registerKeys,
  restoreDialog,
} from "./keyboard.ts";
import { CLOSED } from "./keys.ts";
import { closeMenu, menuAnchor, showMenu } from "./menu.ts";
import type { PaletteEntry } from "./palette.ts";
import { restored } from "./reload.ts";
import { savedKeys, savedOpenFiles, showSavedMaxWidth } from "./start.ts";

// The buffer's markup. It lives here, next to the code that fills it, and
// goes into the script's bundle, so that a change to it reaches an open
// page with the next live reload.
const MARKUP = `
<!-- The mode line and the chip line (BRIEF.org, "Recently closed agents"): back, the page's name,
     and the machine filter, then the search and the page's commands. mountClosed fills the machine's segment. -->
<header class="top">
  <nav class="mode-line" aria-label="Recently closed agents">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Recently closed</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" id="machine" aria-haspopup="menu" aria-expanded="false" title="Show the agents of one machine"></button>
    </span>
  </nav>
  <search class="chip-line">
    <input type="search" id="q" class="filter-text" aria-label="Search"
      placeholder="search work, next step, title, name, workspace, tab, folder"
      spellcheck="false" autocomplete="off" />
    <span class="tools">
      <button type="button" class="tool" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="tool" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </search>
</header>
<main>
  <p class="sub">
    Agents that closed in the last 365 days, newest first, with what the dashboard knew about them then. New ones
    show after a reload.
  </p>
  <p id="notice" class="notice" role="status"></p>
  <pre id="log" hidden></pre>
  <table id="closed">
    <thead>
      <tr>
        <th>Closed</th>
        <th>Workspace</th>
        <th>Agent</th>
        <th>What it worked on</th>
        <th>State and next step</th>
        <th class="when">Last activity</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <footer>
    <span id="count"></span>
    <button type="button" class="button" id="older" hidden>Load older</button>
  </footer>
</main>`;

/** What a reload keeps: the older pages that the buffer loaded, and its scroll position. */
interface Saved {
  count: number;
  scrollY: number;
}

/** Escapes a text, such as a folder or a close reason that names one, so that its paths break only after a slash. */
function breakPaths(text: string): string {
  return esc(text).replaceAll("/", "/<wbr>");
}

function rowHtml(e: ClosedAgentJson, now: number): string {
  const closedAt = Date.parse(e.closedAt);
  const time = new Date(closedAt).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const how = `<span class="detail" title="Why the agent closed.">${breakPaths(e.reason)}</span>`;
  const agent = [
    esc(e.agent ?? "—"),
    e.name ? `<span class="detail">${esc(e.name)}</span>` : "",
    e.session
      ? `<span class="detail" title="${esc(`Session ${e.session.kind === "path" ? "file" : "ID"}: ${e.session.value}`)}">session ${esc(shortSession(e.session))}</span>`
      : "",
    e.cwd ? `<span class="detail">${breakPaths(e.cwd)}</span>` : "",
    // Under the working directory, as on the overview.
    e.labels.length
      ? `<span class="detail">${e.labels.map((l) => labelChip(l)).join(" ")}</span>`
      : "",
  ].join("");
  const workText = e.work ? fmt(e.work) : `<span class="muted">—</span>`;
  const work =
    e.conversation && !e.transcriptDeleted
      ? workLink(e.conversation, workText)
      : workText;
  const last = e.lastActivity
    ? `${when(Date.parse(e.lastActivity))}<br><span class="age">${age(Date.parse(e.lastActivity), now)}</span>`
    : `<span class="muted">—</span>`;
  // A status set by hand shows in place of the summary's, as on the overview.
  const status = `${badge(e.status ?? "unsummarized")}${e.manualStatus ? setByHand("Set by hand before the agent closed") : ""}`;
  const note = e.summarizedAt
    ? `${status} ${noteHtml(e.next ?? "", e.links, `summarized ${age(Date.parse(e.summarizedAt), now)}`, e.outdated)}`
    : status;
  const id = `data-id="${esc(e.id)}"`;
  const resume = e.resumable
    ? iconButton("resume", "Resume the agent", `data-act="resume" ${id}`)
    : "";
  // A runner's agent resumes also without a command for a terminal, as
  // before its first prompt.
  const reopen = e.transcriptDeleted
    ? `<span class="muted">transcript deleted</span>`
    : `${resume}${
        e.resume
          ? ` ${iconButton(
              "copy",
              `Copy the resume command\n${e.resume}`,
              `data-act="copy" ${id}`,
            )}`
          : ""
      }`;
  return `<tr class="agent" data-key="${esc(e.id)}">
    <td data-label="Closed" class="closed">${time}<br><span class="age">${age(closedAt, now)}</span>${how}</td>
    <td data-label="Workspace">${esc(e.workspaceLabel ?? "—")}<span class="tag">${esc(e.machine)}</span></td>
    <td data-label="Agent" class="pane">${agent}</td>
    <td data-label="What it worked on" class="work">${work}</td>
    <td data-label="State and next step" class="note">${note}</td>
    <td data-label="Last activity" class="when">${last}</td>
    <td data-label="Actions" class="actions">${reopen} ${iconButton("close", "Forget this agent", `data-act="forget" ${id}`)}</td>
  </tr>`;
}

/** Mounts the Recently closed page into `root`, with the filters of the address's query (frame.ts, Mount). */
export function mountClosed(
  root: HTMLElement,
  address: URL,
  signal: AbortSignal,
  saved: unknown,
  place: Place | undefined,
): BufferHandle {
  root.classList.add("recently-closed");
  root.innerHTML = MARKUP;
  bindReferences(root);
  showSavedMaxWidth(root, "overview");

  const find = <T extends HTMLElement = HTMLElement>(id: string) =>
    root.querySelector(`#${id}`) as T;
  const searchBox = find<HTMLInputElement>("q");
  const machineButton = find<HTMLButtonElement>("machine");
  const olderButton = find<HTMLButtonElement>("older");
  const rowsBody = find("rows");
  const notice = find("notice");

  // -------------------------------------------------------------------------
  // State

  /** The filters, under the names that the address and GET /api/closed use. */
  const filters = {
    machine: address.searchParams.get("machine") ?? "all",
    search: address.searchParams.get("search") ?? "",
  };
  /** The entries the page loaded, newest first. */
  let entries: ClosedAgentJson[] = [];
  /** The labels of the machines that the server lists. */
  let machines: string[] = [];
  /** The cursor of the next older page, or null after the last. */
  let before: string | null = null;
  let loading = false;
  /**
   * The entries that Forget removed. An answer to a request from before the
   * Forget can still hold them, so the page drops them from every answer.
   */
  const forgotten = new Set<string>();
  /** Counts requests. An answer that arrives after a newer request is dropped. */
  let requests = 0;

  /** The filters as a query, without the defaults. */
  function filtersQuery(): URLSearchParams {
    const query = new URLSearchParams();
    if (filters.machine !== "all") query.set("machine", filters.machine);
    if (filters.search) query.set("search", filters.search);
    return query;
  }

  /** Puts the filters into the address and fetches the first page again. */
  function filtersChanged(): void {
    const query = filtersQuery();
    setAddress(root, `${address.pathname}${query.size ? `?${query}` : ""}`);
    load(false);
  }

  /** Fetches the first page, or with `older`, the page after the loaded entries. */
  async function load(older: boolean): Promise<void> {
    const request = ++requests;
    const query = filtersQuery();
    if (older && before) query.set("before", before);
    loading = true;
    render();
    let answer: ClosedAgentsJson | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(`/api/closed?${query}`, { signal });
      const reply = await res.json();
      if (res.ok) answer = reply;
      else error = reply.error ?? `HTTP ${res.status}`;
    } catch (err) {
      error = errorMessage(err);
    }
    if (signal.aborted || request !== requests) return;
    loading = false;
    if (answer) {
      const kept = answer.entries.filter((e) => !forgotten.has(e.id));
      entries = older ? [...entries, ...kept] : kept;
      machines = answer.machines;
      before = answer.before;
    } else if (!older) {
      // The old entries do not match the new filters.
      entries = [];
      before = null;
    }
    notice.textContent = error
      ? `Could not load the closed agents: ${error}`
      : "";
    render();
  }

  // -------------------------------------------------------------------------
  // Rendering

  const countText = () =>
    `Showing ${entries.length} closed ${entries.length === 1 ? "agent" : "agents"}.`;

  function render(): void {
    const now = Date.now();
    // Forget can empty the loaded entries while older ones remain.
    const empty = loading
      ? "Loading…"
      : before !== null
        ? "No entries left here. Load older shows more."
        : "No closed agents match these filters.";
    rowsBody.innerHTML = entries.length
      ? dayGroups(entries, now)
          .map(
            (day) =>
              `<tr class="day"><td colspan="7">${esc(day.label)}</td></tr>${day.entries.map((e) => rowHtml(e, now)).join("")}`,
          )
          .join("")
      : `<tr><td colspan="7" class="empty">${empty}</td></tr>`;
    machineButton.innerHTML = `${filters.machine === "all" ? "all machines" : `${esc(filters.machine)} only`} <span class="drop">▾</span>`;
    find("count").textContent = countText();
    olderButton.hidden = before === null;
    olderButton.disabled = loading;
    updateSelection();
  }

  // -------------------------------------------------------------------------
  // Controls and actions

  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", () => clearTimeout(searchTimer));
  searchBox.addEventListener(
    "input",
    () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        filters.search = searchBox.value;
        filtersChanged();
      }, 250);
    },
    { signal },
  );

  /** The machine filter's choices: all machines, then each that the server lists, and the filter's own. */
  function machineChoices(): { label: string; machine: string }[] {
    // A filter for a machine that the server does not list still shows, so "All machines" can clear it.
    const names = ["all", ...machines];
    if (!names.includes(filters.machine)) names.push(filters.machine);
    return names.map((machine) => ({
      machine,
      label: machine === "all" ? "All machines" : machine,
    }));
  }

  function setMachine(machine: string): void {
    filters.machine = machine;
    filtersChanged();
  }

  machineButton.addEventListener(
    "click",
    () => {
      if (menuAnchor() === machineButton) return closeMenu();
      showMenu(
        machineButton,
        machineChoices().map(({ label, machine }) => ({
          label,
          checked: machine === filters.machine,
          run: () => setMachine(machine),
        })),
      );
    },
    { signal },
  );
  // The menu hangs from the document, so it goes with the buffer.
  signal.addEventListener("abort", () => {
    if (menuAnchor() === machineButton) closeMenu(false);
  });
  olderButton.addEventListener("click", loadOlder, { signal });

  /** Loads the next 100 entries, unless there are none or a load runs. */
  function loadOlder(): void {
    if (before !== null && !loading) load(true);
  }

  rowsBody.addEventListener(
    "click",
    (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>(
        "button[data-act]",
      );
      const entry = entries.find((e) => e.id === button?.dataset.id);
      if (!button || !entry) return;
      if (button.dataset.act === "copy")
        copy(entry.resume ?? "", "resume command", button);
      else if (button.dataset.act === "resume") resume(button, entry);
      else forget(button, entry.id);
    },
    { signal },
  );

  /** POSTs an empty body to one of an entry's routes, until the buffer goes. */
  const post = (route: string) =>
    fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });

  /**
   * Starts the agent again, in its workspace, and opens its conversation
   * page. The server answers once the agent runs.
   */
  async function resume(
    button: HTMLButtonElement,
    entry: ClosedAgentJson,
  ): Promise<void> {
    if (button.disabled) return;
    button.disabled = true;
    echo(`Resuming ${entry.agent ?? "the agent"} in ${entry.cwd}…`);
    try {
      const res = await post(
        `/api/closed/${encodeURIComponent(entry.id)}/resume`,
      );
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      // A runner's agent that closed again at once has no page.
      if (reply.conversation) return go(root, reply.conversation);
      button.disabled = false;
      echo("");
      notice.textContent =
        "The agent closed again at once. Its runner's log says why.";
      load(false);
    } catch (err) {
      if (signal.aborted) return;
      button.disabled = false;
      echo("");
      notice.textContent = `Could not resume the agent: ${errorMessage(err)}`;
    }
  }

  /** Shows the end of the log of the entry's runner above the list. */
  async function showLog(entry: ClosedAgentJson): Promise<void> {
    const shown = find("log");
    try {
      const res = await fetch(entry.log ?? "", { signal });
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      shown.textContent = `The end of the runner's log of ${entry.name ?? entry.agent ?? "the agent"}:\n${reply.log}`;
    } catch (err) {
      shown.textContent = `Could not read the runner's log: ${errorMessage(err)}`;
    }
    shown.hidden = false;
  }

  /** The entries whose summary runs, so a second r waits for the first. */
  const refreshing = new Set<string>();

  /** Summarizes the agent again from its transcript and shows the new summary. */
  async function refresh(entry: ClosedAgentJson): Promise<void> {
    if (refreshing.has(entry.id)) {
      echo("The summary runs already");
      return;
    }
    refreshing.add(entry.id);
    echo(`Summarizing ${entry.agent ?? "the agent"}…`);
    try {
      const res = await post(
        `/api/closed/${encodeURIComponent(entry.id)}/refresh`,
      );
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      // A reload or a Forget in the meantime may have dropped the entry.
      entries = entries.map((e) => (e.id === entry.id ? reply : e));
      render();
      echo("Summarized");
    } catch (err) {
      if (signal.aborted) return;
      echo("");
      notice.textContent = `Could not summarize the agent: ${errorMessage(err)}`;
    } finally {
      refreshing.delete(entry.id);
    }
  }

  /** Copies a value. For a second, the button, if any, says "Copied". */
  async function copy(
    value: string,
    what: string,
    button?: HTMLElement,
  ): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
    } catch (err) {
      notice.textContent = `Could not copy the ${what}: ${err}`;
      return;
    }
    echo(`Copied ${value}`);
    if (!button) return;
    button.dataset.copied = "";
    const timer = setTimeout(() => delete button.dataset.copied, 1000);
    signal.addEventListener("abort", () => clearTimeout(timer));
  }

  /** Removes the entry for good, without a confirmation. */
  async function forget(button: HTMLButtonElement, id: string): Promise<void> {
    // The steps below give back the focus that the disabled button took, so
    // they run only when the button had it. After k y, which does not focus
    // the button, the selection moves on instead, and the next RET must open
    // the next entry's conversation, not press its Forget button.
    const hadFocus = document.activeElement === button;
    button.disabled = true;
    let error: string | undefined;
    try {
      const res = await post(`/api/closed/${encodeURIComponent(id)}/forget`);
      // A 404 means that the entry is gone already, as after a Forget in
      // another tab, so it counts as done.
      if (!res.ok && res.status !== 404) {
        const reply = await res.json().catch(() => undefined);
        error = reply?.error ?? `HTTP ${res.status}`;
      }
    } catch (err) {
      error = errorMessage(err);
    }
    if (signal.aborted) return;
    if (error) {
      button.disabled = false;
      // The disabled button gave the focus to the body, so it gets it back.
      if (
        hadFocus &&
        button.isConnected &&
        document.activeElement === document.body
      ) {
        button.focus();
      }
      notice.textContent = `Could not forget the agent: ${error}`;
      return;
    }
    forgotten.add(id);
    const index = entries.findIndex((e) => e.id === id);
    entries = entries.filter((e) => e.id !== id);
    if (entries.length) {
      // Only the entry's row goes, and its day's header when the day has no
      // rows left, so the other rows keep their focus.
      const row = rowsBody.querySelector(`tr[data-key="${CSS.escape(id)}"]`);
      const header = row?.previousElementSibling;
      const next = row?.nextElementSibling;
      if (header?.matches("tr.day") && (!next || next.matches("tr.day"))) {
        header.remove();
      }
      row?.remove();
      find("count").textContent = countText();
      updateSelection();
    } else {
      render();
    }
    // The disabled Forget button gave the focus to the body. Unless Robert
    // moved it elsewhere in the meantime, it goes to the next entry's Forget
    // button, else to the previous entry's, else to the search box. A button
    // that waits for its own Forget is disabled and takes no focus.
    if (!hadFocus || document.activeElement !== document.body) return;
    const neighbor = entries[index] ?? entries[index - 1];
    const neighborButton =
      neighbor &&
      rowsBody.querySelector<HTMLElement>(
        `button[data-act="forget"][data-id="${CSS.escape(neighbor.id)}"]:not(:disabled)`,
      );
    (neighborButton || searchBox).focus();
  }

  // -------------------------------------------------------------------------
  // Keys. keyboard.ts runs the shared ones and the selection.

  /** A button in the entry's row: its Resume, copy, or Forget button. */
  const buttonOf = (id: string, act: "resume" | "copy" | "forget") =>
    rowsBody.querySelector<HTMLButtonElement>(
      `button[data-act="${act}"][data-id="${CSS.escape(id)}"]`,
    );

  /** Runs an action on the selected entry, or says why not. */
  function withEntry(action: (entry: ClosedAgentJson) => void): void {
    const key = selectedItem()?.key;
    const entry = entries.find((e) => e.id === key);
    if (entry) action(entry);
    else echo("No entry selected");
  }

  /** Says why the entry has no resume command or conversation. */
  const sayMissing = (e: ClosedAgentJson, what: string) =>
    echo(
      e.transcriptDeleted
        ? "The transcript was deleted"
        : `This agent has no ${what}`,
    );

  /**
   * A move down. When no entry lies that way, as for n on the last entry, it
   * loads older entries instead. The selection stays, and the next move goes on.
   */
  function moveDown(how: "next-row" | "last-row" | "page-down"): void {
    const from = selectedItem()?.key;
    moveSelection(how);
    if (selectedItem()?.key === from) loadOlder();
  }

  const RUN: Run<typeof CLOSED> = {
    "next-row": () => moveDown("next-row"),
    "previous-row": () => moveSelection("previous-row"),
    "first-row": () => moveSelection("first-row"),
    "last-row": () => moveDown("last-row"),
    "page-down": () => moveDown("page-down"),
    "page-up": () => moveSelection("page-up"),

    refresh: () =>
      withEntry((e) => {
        if (e.conversation) refresh(e);
        else sayMissing(e, "transcript to summarize");
      }),
    resume: () =>
      withEntry((e) => {
        const button = buttonOf(e.id, "resume");
        if (button) resume(button, e);
        else if (e.resume && !e.transcriptDeleted)
          echo("No runner continues this program's conversations");
        else sayMissing(e, "resume command");
      }),
    "copy-resume": () =>
      withEntry((e) => {
        const button = buttonOf(e.id, "copy");
        if (button && e.resume) copy(e.resume, "resume command", button);
        else sayMissing(e, "resume command");
      }),
    "show-log": () =>
      withEntry((e) => {
        if (e.log) void showLog(e);
        else echo("Only an agent of a runner has a log");
      }),
    "copy-folder": () =>
      withEntry((e) => {
        if (e.cwd) copy(e.cwd, "working directory");
        else echo("This agent names no working directory");
      }),
    conversation: () =>
      withEntry((e) => {
        if (e.conversation) go(root, e.conversation);
        else sayMissing(e, "conversation page");
      }),
    "display-other-window": () =>
      withEntry((e) => {
        if (e.conversation) displayOtherWindow(root, e.conversation);
        else sayMissing(e, "conversation page");
      }),
    "open-link": () =>
      withEntry((e) => {
        const openFiles = savedOpenFiles();
        const files = openFiles ? e.files : [];
        openLinks(e.links, files, openFiles ? e.cwd : null, e.machine, signal);
      }),
    forget: () =>
      withEntry((e) => {
        const button = buttonOf(e.id, "forget");
        if (button) forget(button, e.id);
      }),

    reload: () => load(false),
    search: () => searchBox.select(),
    overview: () => go(root, "/"),
  };

  /** The palette's entries after the commands. A choice works as if Robert made it on the page. */
  function paletteEntries(): PaletteEntry[] {
    const choices: PaletteEntry[] = machineChoices().map(
      ({ label, machine }) => ({
        label: `Machine: ${label}`,
        run: () => setMachine(machine),
      }),
    );
    if (before !== null) choices.push({ label: "Load older", run: loadOlder });
    return choices;
  }

  const {
    bindKeys,
    moveSelection,
    selectedItem,
    showCommandKeys,
    updateSelection,
  } = registerKeys(
    root,
    {
      table: CLOSED,
      place,
      run: RUN,
      items: "#rows tr[data-key]",
      paletteEntries,
      helpNote:
        "A move down from the last loaded entry loads older entries, as Load older does.",
    },
    signal,
  );
  // The keys that the frame saw last. A change of config.yaml binds them
  // again (changed).
  bindKeys(savedKeys("closed"), savedKeys("palette"));
  showCommandKeys();

  searchBox.value = filters.search;
  void restore().finally(restored);

  /**
   * Loads the first page, and after a reload for new code as many older
   * entries as the reload had, with its scroll position and its dialog.
   */
  async function restore(): Promise<void> {
    await load(false);
    const last = saved as Saved | undefined;
    if (typeof last?.count !== "number") return;
    let count = 0;
    while (
      !signal.aborted &&
      entries.length < last.count &&
      before &&
      entries.length > count
    ) {
      count = entries.length;
      await load(true);
    }
    if (signal.aborted) return;
    root.scrollTop = last.scrollY;
    await restoreDialog(root);
  }

  return {
    title: "Recently closed agents",
    live: () => ({ entries, machines, filters }),
    snapshot: (): Saved => ({
      count: entries.length,
      scrollY: root.scrollTop,
    }),
    // The frame saved config.yaml's settings in the saved view before.
    changed: (change) => {
      if (change?.type !== "config") return;
      showSavedMaxWidth(root, "overview");
      bindKeys(change.config.keys.closed, change.config.keys.palette);
    },
  };
}
