// The page of recently closed agents at /closed. It shows the answers of
// GET /api/closed (src/view/closed.ts), grouped by day, and does not update
// live. The search box and the machine select live in the page's URL, as on
// the overview, and each change fetches the first page again. Keys drive it
// as BRIEF.org's "Keyboard" says; the selected item is an entry.

import { errorMessage } from "../shared/errors.ts";
import {
  type ClosedAgentJson,
  type ClosedAgentsJson,
  dayGroups,
} from "../view/closed.ts";
import { age, shortSession, when } from "../view/view.ts";
import {
  badge,
  esc,
  fmt,
  iconButton,
  labelChip,
  noteHtml,
  setByHand,
  workLink,
} from "./html.ts";
import {
  bindKeys,
  echo,
  moveSelection,
  openLinks,
  type Run,
  restoreDialog,
  selectedItem,
  showCommandKeys,
  startKeys,
  updateSelection,
} from "./keyboard.ts";
import { CLOSED } from "./keys.ts";
import { closeMenu, menuAnchor, showMenu } from "./menu.ts";
import type { PaletteEntry } from "./palette.ts";
import { restored, savedPart, saveOnReload } from "./reload.ts";
import {
  refuseFrame,
  savedKeys,
  savedOpenFiles,
  showSavedMaxWidth,
  showSavedTheme,
} from "./start.ts";
import { openStream } from "./stream.ts";

refuseFrame();
showSavedTheme();
showSavedMaxWidth("overview");

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const searchBox = byId<HTMLInputElement>("q");
const machineButton = byId<HTMLButtonElement>("machine");
const olderButton = byId<HTMLButtonElement>("older");

// ---------------------------------------------------------------------------
// State

const urlParams = new URLSearchParams(location.search);
/** The filters, under the names that the page's URL and GET /api/closed use. */
const filters = {
  machine: urlParams.get("machine") ?? "all",
  search: urlParams.get("search") ?? "",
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

/** Puts the filters into the URL and fetches the first page again. */
function filtersChanged(): void {
  const query = filtersQuery();
  history.replaceState(null, "", query.size ? `?${query}` : location.pathname);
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
    const res = await fetch(`/api/closed?${query}`);
    const reply = await res.json();
    if (res.ok) answer = reply;
    else error = reply.error ?? `HTTP ${res.status}`;
  } catch (err) {
    error = errorMessage(err);
  }
  if (request !== requests) return;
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
  byId("notice").textContent = error
    ? `Could not load the closed agents: ${error}`
    : "";
  render();
}

// ---------------------------------------------------------------------------
// Rendering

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
  const how =
    e.reason !== null
      ? `<span class="detail" title="Why its runner closed it.">${breakPaths(e.reason)}</span>`
      : e.closedBy === "dashboard"
        ? `<span class="detail" title="The dashboard's Close action closed it.">dashboard</span>`
        : `<span class="detail" title="It closed in Herdr, or its program ended.">herdr</span>`;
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
  // Without a summary, the terminal title is the best hint, as on the overview.
  const workText = e.work
    ? `${fmt(e.work)}${e.title ? `<span class="detail">${esc(e.title)}</span>` : ""}`
    : `<span class="muted">${esc(e.title ?? "—")}</span>`;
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
    <td data-label="Workspace">${esc(e.workspaceLabel ?? "—")}<span class="tag">${esc(e.machine)}</span><span class="detail">tab ${esc(e.tabLabel)}</span></td>
    <td data-label="Agent" class="pane">${agent}</td>
    <td data-label="What it worked on" class="work">${work}</td>
    <td data-label="State and next step" class="note">${note}</td>
    <td data-label="Last activity" class="when">${last}</td>
    <td data-label="Actions" class="actions">${reopen} ${iconButton("close", "Forget this agent", `data-act="forget" ${id}`)}</td>
  </tr>`;
}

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
  byId("rows").innerHTML = entries.length
    ? dayGroups(entries, now)
        .map(
          (day) =>
            `<tr class="day"><td colspan="7">${esc(day.label)}</td></tr>${day.entries.map((e) => rowHtml(e, now)).join("")}`,
        )
        .join("")
    : `<tr><td colspan="7" class="empty">${empty}</td></tr>`;
  machineButton.innerHTML = `${filters.machine === "all" ? "all machines" : `${esc(filters.machine)} only`} <span class="drop">▾</span>`;
  byId("count").textContent = countText();
  olderButton.hidden = before === null;
  olderButton.disabled = loading;
  updateSelection();
}

// ---------------------------------------------------------------------------
// Controls and actions

let searchTimer: ReturnType<typeof setTimeout> | undefined;
searchBox.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    filters.search = searchBox.value;
    filtersChanged();
  }, 250);
});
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

machineButton.addEventListener("click", () => {
  if (menuAnchor() === machineButton) return closeMenu();
  showMenu(
    machineButton,
    machineChoices().map(({ label, machine }) => ({
      label,
      checked: machine === filters.machine,
      run: () => setMachine(machine),
    })),
  );
});
olderButton.addEventListener("click", loadOlder);

/** Loads the next 100 entries, unless there are none or a load runs. */
function loadOlder(): void {
  if (before !== null && !loading) load(true);
}

byId("rows").addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>(
    "button[data-act]",
  );
  const entry = entries.find((e) => e.id === button?.dataset.id);
  if (!button || !entry) return;
  if (button.dataset.act === "copy")
    copy(entry.resume ?? "", "resume command", button);
  else if (button.dataset.act === "resume") resume(button, entry);
  else forget(button, entry.id);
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
    const res = await fetch(
      `/api/closed/${encodeURIComponent(entry.id)}/resume`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    // A runner's agent that closed again at once has no page.
    if (reply.conversation) return location.assign(reply.conversation);
    button.disabled = false;
    echo("");
    byId("notice").textContent =
      "The agent closed again at once. Its runner's log says why.";
    load(false);
  } catch (err) {
    button.disabled = false;
    echo("");
    byId("notice").textContent =
      `Could not resume the agent: ${err instanceof Error ? err.message : err}`;
  }
}

/** Shows the end of the log of the entry's runner above the list. */
async function showLog(entry: ClosedAgentJson): Promise<void> {
  const shown = byId("log");
  try {
    const res = await fetch(entry.log ?? "");
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    shown.textContent = `The end of the runner's log of ${entry.name ?? entry.tabLabel}:\n${reply.log}`;
  } catch (err) {
    shown.textContent = `Could not read the runner's log: ${err instanceof Error ? err.message : err}`;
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
    const res = await fetch(
      `/api/closed/${encodeURIComponent(entry.id)}/refresh`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    // A reload or a Forget in the meantime may have dropped the entry.
    entries = entries.map((e) => (e.id === entry.id ? reply : e));
    render();
    echo("Summarized");
  } catch (err) {
    echo("");
    byId("notice").textContent =
      `Could not summarize the agent: ${err instanceof Error ? err.message : err}`;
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
    byId("notice").textContent = `Could not copy the ${what}: ${err}`;
    return;
  }
  echo(`Copied ${value}`);
  if (!button) return;
  button.dataset.copied = "";
  setTimeout(() => delete button.dataset.copied, 1000);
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
    const res = await fetch(`/api/closed/${encodeURIComponent(id)}/forget`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    // A 404 means that the entry is gone already, as after a Forget in
    // another tab, so it counts as done.
    if (!res.ok && res.status !== 404) {
      const reply = await res.json().catch(() => undefined);
      error = reply?.error ?? `HTTP ${res.status}`;
    }
  } catch (err) {
    error = errorMessage(err);
  }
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
    byId("notice").textContent = `Could not forget the agent: ${error}`;
    return;
  }
  forgotten.add(id);
  const index = entries.findIndex((e) => e.id === id);
  entries = entries.filter((e) => e.id !== id);
  if (entries.length) {
    // Only the entry's row goes, and its day's header when the day has no
    // rows left, so the other rows keep their focus.
    const row = byId("rows").querySelector(`tr[data-key="${CSS.escape(id)}"]`);
    const header = row?.previousElementSibling;
    const next = row?.nextElementSibling;
    if (header?.matches("tr.day") && (!next || next.matches("tr.day"))) {
      header.remove();
    }
    row?.remove();
    byId("count").textContent = countText();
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
    byId("rows").querySelector<HTMLElement>(
      `button[data-act="forget"][data-id="${CSS.escape(neighbor.id)}"]:not(:disabled)`,
    );
  (neighborButton || searchBox).focus();
}

// ---------------------------------------------------------------------------
// Keys. keyboard.ts runs the shared ones and the selection.

/** A button in the entry's row: its Resume, copy, or Forget button. */
const buttonOf = (id: string, act: "resume" | "copy" | "forget") =>
  byId("rows").querySelector<HTMLButtonElement>(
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
      if (e.conversation) location.assign(e.conversation);
      else sayMissing(e, "conversation page");
    }),
  "open-link": () =>
    withEntry((e) => {
      const openFiles = savedOpenFiles();
      const files = openFiles ? e.files : [];
      openLinks(e.links, files, openFiles ? e.cwd : null, e.machine);
    }),
  forget: () =>
    withEntry((e) => {
      const button = buttonOf(e.id, "forget");
      if (button) forget(button, e.id);
    }),

  reload: () => load(false),
  search: () => searchBox.select(),
  overview: () => location.assign("/"),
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

startKeys({
  table: CLOSED,
  run: RUN,
  items: "#rows tr[data-key]",
  paletteEntries,
  helpNote:
    "A move down from the last loaded entry loads older entries, as Load older does.",
});
// The page does not follow config.yaml live: it takes the keys that the
// overview saw last.
bindKeys(savedKeys("closed"), savedKeys("palette"));
showCommandKeys();

searchBox.value = filters.search;
void restore().finally(restored);

// A reload for new code keeps the older pages that the page loaded, and
// its scroll position (reload.ts).
saveOnReload("closed", () => ({ count: entries.length, scrollY }));

/** Loads the first page, and as many older entries as the last reload had. */
async function restore(): Promise<void> {
  await load(false);
  const saved = savedPart<{ count: number; scrollY: number }>("closed");
  if (!saved) return;
  let count = 0;
  while (entries.length < saved.count && before && entries.length > count) {
    count = entries.length;
    await load(true);
  }
  scrollTo(0, saved.scrollY);
  await restoreDialog();
}
// The page has no stream of its own, so it hears of new code on this one.
openStream("/api/code?page=closed", {
  message: () => {},
  state: () => {},
  live: () => ({ entries, machines }),
});
