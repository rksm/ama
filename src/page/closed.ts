// The page of recently closed agents at /closed. It shows the answers of
// GET /api/closed (src/view/closed.ts), grouped by day, and does not update
// live. The search box and the machine select live in the page's URL, as on
// the overview, and each change fetches the first page again.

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
  iconLink,
  noteHtml,
  setByHand,
} from "./html.ts";
import { refuseFrame, showSavedMaxWidth, showSavedTheme } from "./start.ts";

refuseFrame();
showSavedTheme();
showSavedMaxWidth();

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const searchBox = byId<HTMLInputElement>("q");
const machineSelect = byId<HTMLSelectElement>("machine");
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
    error = err instanceof Error ? err.message : String(err);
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

function rowHtml(e: ClosedAgentJson, now: number): string {
  const closedAt = Date.parse(e.closedAt);
  const time = new Date(closedAt).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const how =
    e.closedBy === "dashboard"
      ? `<span class="tag" title="The dashboard's Close action closed it.">dashboard</span>`
      : `<span class="tag" title="It closed in Herdr, or its program ended.">herdr</span>`;
  const agent = [
    esc(e.agent ?? "—"),
    e.name ? `<span class="detail">${esc(e.name)}</span>` : "",
    e.session
      ? `<span class="detail" title="${esc(`Session ${e.session.kind === "path" ? "file" : "ID"}: ${e.session.value}`)}">session ${esc(shortSession(e.session))}</span>`
      : "",
    e.cwd ? `<span class="detail">${esc(e.cwd)}</span>` : "",
  ].join("");
  // Without a summary, the terminal title is the best hint, as on the overview.
  const work = e.work
    ? `${fmt(e.work)}${e.title ? `<span class="detail">${esc(e.title)}</span>` : ""}`
    : `<span class="muted">${esc(e.title ?? "—")}</span>`;
  const last = e.lastActivity
    ? `${when(Date.parse(e.lastActivity))}<br><span class="age">${age(Date.parse(e.lastActivity), now)}</span>`
    : `<span class="muted">—</span>`;
  // A status set by hand shows in place of the summary's, as on the overview.
  const status = `${badge(e.status ?? "unsummarized")}${e.manualStatus ? setByHand("Set by hand before the agent closed") : ""}`;
  const note = e.summarizedAt
    ? `${status} ${noteHtml(e.next ?? "", e.links, `summarized ${age(Date.parse(e.summarizedAt), now)}`, e.outdated)}`
    : status;
  const id = `data-id="${esc(e.id)}"`;
  const reopen = e.transcriptDeleted
    ? `<span class="muted">transcript deleted</span>`
    : [
        e.resume
          ? iconButton(
              "copy",
              `Copy the resume command\n${e.resume}`,
              `data-act="copy" ${id}`,
            )
          : "",
        e.conversation
          ? iconLink("page", "Open the conversation", e.conversation)
          : "",
      ].join(" ");
  return `<tr class="agent" data-id="${esc(e.id)}">
    <td data-label="Closed" class="when">${time} ${how}<br><span class="age">${age(closedAt, now)}</span></td>
    <td data-label="Workspace">${esc(e.workspaceLabel ?? "—")}<span class="tag">${esc(e.machine)}</span><span class="detail">tab ${esc(e.tabLabel)}</span></td>
    <td data-label="Agent">${agent}</td>
    <td data-label="What it worked on">${work}</td>
    <td data-label="Last activity" class="when">${last}</td>
    <td data-label="State and next step" class="note">${note}</td>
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
  // A filter for a machine that the server does not list still shows, so "All" can clear it.
  const names = ["all", ...machines];
  if (!names.includes(filters.machine)) names.push(filters.machine);
  machineSelect.innerHTML = names
    .map(
      (name) =>
        `<option value="${esc(name)}">${name === "all" ? "All" : esc(name)}</option>`,
    )
    .join("");
  machineSelect.value = filters.machine;
  byId("count").textContent = countText();
  olderButton.hidden = before === null;
  olderButton.disabled = loading;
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
machineSelect.addEventListener("change", () => {
  filters.machine = machineSelect.value;
  filtersChanged();
});
olderButton.addEventListener("click", () => load(true));

byId("rows").addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>(
    "button[data-act]",
  );
  const entry = entries.find((e) => e.id === button?.dataset.id);
  if (!button || !entry) return;
  if (button.dataset.act === "copy") copyResume(button, entry.resume ?? "");
  else forget(button, entry.id);
});

/** Copies the resume command. For a second, the button says "Copied". */
async function copyResume(button: HTMLElement, command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command);
  } catch (err) {
    byId("notice").textContent = `Could not copy the resume command: ${err}`;
    return;
  }
  button.dataset.copied = "";
  setTimeout(() => delete button.dataset.copied, 1000);
}

/** Removes the entry for good, without a confirmation. */
async function forget(button: HTMLButtonElement, id: string): Promise<void> {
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
    error = err instanceof Error ? err.message : String(err);
  }
  if (error) {
    button.disabled = false;
    // The disabled button gave the focus to the body, so it gets it back.
    if (button.isConnected && document.activeElement === document.body) {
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
    const row = byId("rows").querySelector(`tr[data-id="${CSS.escape(id)}"]`);
    const header = row?.previousElementSibling;
    const next = row?.nextElementSibling;
    if (header?.matches("tr.day") && (!next || next.matches("tr.day"))) {
      header.remove();
    }
    row?.remove();
    byId("count").textContent = countText();
  } else {
    render();
  }
  // The disabled Forget button gave the focus to the body. Unless Robert
  // moved it elsewhere in the meantime, it goes to the next entry's Forget
  // button, else to the previous entry's, else to the search box. A button
  // that waits for its own Forget is disabled and takes no focus.
  if (document.activeElement !== document.body) return;
  const neighbor = entries[index] ?? entries[index - 1];
  const neighborButton =
    neighbor &&
    byId("rows").querySelector<HTMLElement>(
      `button[data-act="forget"][data-id="${CSS.escape(neighbor.id)}"]:not(:disabled)`,
    );
  (neighborButton || searchBox).focus();
}

searchBox.value = filters.search;
load(false);
