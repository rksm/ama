// The search of all sessions, the frame's buffer at /search (frame.ts): a
// grep buffer over the transcripts of every session on every machine, open,
// closed, and outside ama. The query and its switches live in the address,
// as src/view/search.ts names them. A search runs only on RET, a click of
// Search, g, or a change of a switch while the query holds text, never
// while Robert types. It asks GET /api/search once per machine, side by
// side, and shows each machine's sessions as they come, newest first. The
// lines have a cursor in their text, as a conversation's blocks have
// (point.ts), and E exports the sessions as a grep buffer into $EDITOR.
//
// It is a page module as frame.ts says. openSearch opens the tab's one
// buffer of the page, which holds what every window on it shares: the
// query, the machines' answers, and the folds. Each view holds the DOM, the
// query's text field, the selection and the scroll, and the keys. The
// selected item is a line: a session's heading (s:KEY), a match (m:KEY:N,
// with N its place in the session's snippets), the line that shows or hides
// a session's other matches (e:KEY), or an outside session's resume
// command (c:KEY).

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  buildSearchRegex,
  PREVIEW_SNIPPETS,
  previewSnippetIndices,
  SEARCH_CASES,
  SEARCH_HARNESSES,
  SEARCH_STATES,
  type SearchAnswerJson,
  type SearchMachineStatus,
  type SearchQuery,
  type SearchResultJson,
  type SearchSnippetJson,
  searchQueryParams,
  searchRegexError,
  snippetExcerpt,
} from "../view/search.ts";
import { age, findMachine, STATUS, type Status } from "../view/view.ts";
import { startAvy } from "./avy-ui.ts";
import { commandSlug } from "./commands.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  setAddress,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc, labelChip } from "./html.ts";
import {
  checkedCount,
  copyToClipboard,
  echo,
  openFileOnServer,
  type Run,
  registerKeys,
  showTitle,
} from "./keyboard.ts";
import { keyName, SEARCH } from "./keys.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import { openActions, type PaletteEntry } from "./palette.ts";
import { createPoint } from "./point.ts";
import { savedKeys, savedOpenFiles } from "./start.ts";
import { store } from "./store.ts";

/** What the page searches for: the query of GET /api/search, without its limit and exclusion. */
type Query = Omit<SearchQuery, "limit" | "excludeAgent">;

/** Where a machine's request stands. "searching" waits for its answer; the others are the answer's status. */
interface MachineRun {
  label: string;
  phase: "searching" | SearchMachineStatus["status"];
  /** When the request started, by performance.now(). */
  started: number;
  /** The machine's status in its answer, once it came. */
  status?: SearchMachineStatus;
  /** Why the request failed, for an answer that holds no status. */
  error?: string;
}

/** What a reload keeps of a view: its scroll, and the field's text, which may be a draft that no search took yet. */
interface SavedView {
  scrollY: number;
  draft: string;
}

/** What a reload keeps of the buffer: the query, and the last search's answers, folds, and sessions that show all their matches. */
interface SavedBuffer {
  query: Query;
  ran: Query | null;
  machines: MachineRun[];
  results: SearchResultJson[];
  folded: string[];
  /** Missing in a snapshot from before the preview of a session's matches. */
  expanded?: string[];
  /** Whether S-TAB folded all sessions, so that those still to come fold too. Missing in a snapshot from before it. */
  foldAll?: boolean;
}

/**
 * The key in sessionStorage of the tab's last search buffer, as the reload
 * keeps it (SavedBuffer). The buffer ends when its last window leaves it,
 * as for a match's conversation. The way back opens it again from here when
 * the address names the same query: with its answers, so the place's match
 * line is there at once, and without a second search, which can take
 * seconds (g searches again).
 */
const LAST_SEARCH = "ama-search";

/** The tab's last search buffer, when it searched for the query of `address`. */
function lastSearch(address: URL): SavedBuffer | undefined {
  try {
    const last = JSON.parse(
      sessionStorage.getItem(LAST_SEARCH) ?? "null",
    ) as SavedBuffer | null;
    return last?.ran && sameQuery(last.query, queryOf(address))
      ? last
      : undefined;
  } catch {
    return undefined;
  }
}

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Search all sessions">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Search</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" id="machine" aria-haspopup="menu" aria-expanded="false" title="Search one machine, or all"></button>
      <button type="button" class="segment" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="segment" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </nav>
</header>
<main>
  <div class="rg-head">
    <div class="row">
      <span class="k">Search</span>
      <input type="search" id="q" class="q" aria-label="Search all sessions" placeholder="text to find in every transcript" spellcheck="false" autocomplete="off" />
      <button type="button" class="button" data-act="run" title="Search. A search never runs while you type.">Search <kbd>RET</kbd></button>
    </div>
    <div class="row">
      <span class="k">Match</span>
      <span class="pick"><button type="button" data-act="literal">literal</button><button type="button" data-act="regex">regex</button><kbd data-key="toggle-regex"></kbd></span>
      <span class="pick"><button type="button" data-act="word">whole word</button><kbd data-key="toggle-word"></kbd></span>
      <span class="pick"><span class="muted">case:</span>${SEARCH_CASES.map((c) => `<button type="button" data-case="${c}">${c}</button>`).join("")}<kbd data-key="cycle-case"></kbd></span>
    </div>
    <div class="row">
      <span class="k">In</span>
      <span class="pick"><button type="button" class="drop-down" id="state" aria-haspopup="menu" aria-expanded="false"><span class="muted">state:</span> <span class="value"></span> ▾</button><kbd data-key="cycle-state"></kbd></span>
      <span class="pick"><button type="button" class="drop-down" id="harness" aria-haspopup="menu" aria-expanded="false"><span class="muted">harness:</span> <span class="value"></span> ▾</button></span>
    </div>
  </div>
  <div class="tally" id="tally" role="status"></div>
  <div class="results" id="results"></div>
</main>`;

/** The lines of the results, which the keys select and the cursor moves through. */
const LINES = "#results .line";

/** One of `allowed`, or `fallback`. */
function choose<T extends string>(
  value: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  return (allowed as readonly string[]).includes(value ?? "")
    ? (value as T)
    : fallback;
}

/** The query that an address names. Unknown values fall back to the defaults. */
function queryOf(address: URL): Query {
  const p = address.searchParams;
  return {
    q: p.get("q") ?? "",
    regex: p.get("regex") === "1",
    word: p.get("word") === "1",
    case: choose(p.get("case"), SEARCH_CASES, "ignore"),
    machine: p.get("machine") || "all",
    state: choose(p.get("state"), SEARCH_STATES, "all"),
    harness: choose(p.get("harness"), SEARCH_HARNESSES, "all"),
  };
}

const sameQuery = (a: Query, b: Query) =>
  `${searchQueryParams(a)}` === `${searchQueryParams(b)}`;

/** The text with each match of `regex` in a <mark>, escaped. */
function highlight(text: string, regex: RegExp | null): string {
  if (!regex) return esc(text);
  let out = "";
  let last = 0;
  // matchAll steps past an empty match by a code point, as the flag "u"
  // asks. A step of lastIndex by one could land inside a surrogate pair,
  // where the same empty match comes again and again.
  for (const m of text.matchAll(regex)) {
    if (m[0] === "") continue;
    out += `${esc(text.slice(last, m.index))}<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}

/**
 * The address of a match's block with the query that found it after the
 * block part, so the conversation puts its cursor on the match
 * (agent-links.ts, blockOfHash). Its copied ama: link stays without it.
 */
function matchAddress(address: string, ran: Query | null): string {
  if (!ran || !address.includes("#block=")) return address;
  const { q, regex, word, case: letters } = ran;
  return `${address}&${searchQueryParams({ q, regex, word, case: letters })}`;
}

/** A snippet's time: the hour on its day, and else the day. */
function snippetTime(time: string | null, now: number): string {
  if (!time) return "";
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return "";
  return now - date.getTime() < 20 * 3_600_000
    ? date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** A session's state: the status of an open agent in its color, or the tag of a closed or outside one. */
function stateMark(r: SearchResultJson): string {
  if (r.state === "closed")
    return `<span class="tag closed" title="A closed agent">closed</span>`;
  if (r.state === "outside")
    return `<span class="tag outside" title="A session that ama did not start">outside</span>`;
  const status = (r.status ?? "idle") as Status;
  const label = STATUS[status]?.label.toLowerCase() ?? r.status ?? "open";
  return `<span class="badge s-${esc(status)}" title="An open agent"><span class="square"></span> ${esc(label)}</span>`;
}

const plural = (n: number, one: string, more = `${one}s`) =>
  `${n} ${n === 1 ? one : more}`;

/** The places in its snippets of the matches that a session shows: all of them when expanded, and else its preview. */
const shownSnippets = (r: SearchResultJson, expanded: boolean): number[] =>
  expanded ? r.snippets.map((_, i) => i) : previewSnippetIndices(r.snippets);

/** The line under a session's matches that shows all of them, or only the preview again, while they are more than the preview. */
function moreHtml(r: SearchResultJson, expanded: boolean): string {
  const shown = r.snippets.length;
  if (shown <= PREVIEW_SNIPPETS) return "";
  const capped = r.matches > shown || r.matchesMore;
  const total = `${shown} of ${r.matches}${r.matchesMore ? "+" : ""}`;
  const hidden = shown - PREVIEW_SNIPPETS;
  const label = expanded
    ? `▾ Show fewer matches${capped ? ` · ${total} shown` : ""}`
    : capped
      ? `▸ Show ${hidden} more (${total} total)`
      : `▸ ${plural(hidden, "more match", "more matches")}`;
  const key = esc(r.key);
  return `<div class="line more" data-key="e:${key}" data-group="${key}"><span class="text">${esc(label)}</span></div>`;
}

/** A session's lines: its heading, unless folded its shown matches and the line that shows the others, and an outside session's resume command. */
function sessionHtml(
  r: SearchResultJson,
  folded: boolean,
  expanded: boolean,
  ran: Query | null,
  regex: RegExp | null,
  now: number,
): string {
  const key = esc(r.key);
  const group = `data-group="${key}"`;
  const tags = [
    r.parentId
      ? `<span class="tag" title="A sub-agent's conversation">subagent</span>`
      : "",
    r.switched
      ? `<span class="tag" title="The conversation moved between harnesses">${esc(r.switched)}</span>`
      : "",
    r.configDir
      ? `<span class="tag" title="The harness's config folder">${esc(r.configDir)}</span>`
      : "",
  ].join("");
  // The labels as the overview shows them, as Org writes tags: ":ama:urgent:".
  const labels = r.labels?.length
    ? `<span class="labels">:${r.labels.map((l) => labelChip(l, r.aiLabels?.includes(l))).join(":")}:</span>`
    : "";
  const matches = `${r.matches}${r.matchesMore ? "+" : ""} ${r.matches === 1 && !r.matchesMore ? "match" : "matches"}`;
  const sub = [
    esc([r.harness, r.model].filter(Boolean).join(" ")),
    esc(r.machine),
    r.workspace && esc(r.workspace),
    // A folder breaks only after a slash.
    r.cwd && esc(r.cwd).replaceAll("/", "/<wbr>"),
    r.closedAt && `closed ${esc(age(Date.parse(r.closedAt), now))}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const head = `<div class="line heading" data-key="s:${key}" data-header ${group}>
      <span class="fold" aria-hidden="true">${folded ? "▸" : "▾"}</span>
      <span class="state">${stateMark(r)}</span>
      <span class="name${r.state === "outside" ? " title" : ""}">${esc(r.name)}${tags}${labels}</span>
      <span class="count">${esc(age(Date.parse(r.modifiedAt), now).replace(" ago", ""))} · ${matches}</span>
      <span class="sub">${sub}</span>
      ${r.work ? `<span class="work">${highlight(r.work, regex)}</span>` : ""}
    </div>`;
  if (folded) return `<section class="ses">${head}</section>`;
  // A match's key names its place in the snippets, which stays when the
  // session expands or collapses, so the selection and a place keep it.
  const lines = shownSnippets(r, expanded).map((i) => {
    const s = r.snippets[i] as SearchSnippetJson;
    const where = [s.stint, s.subagent && `subagent ${s.subagent}`]
      .filter(Boolean)
      .join(", ");
    const body = `<span class="kind k-${esc(s.kind)}">${esc(s.kind)}</span><span class="time">${esc(snippetTime(s.time, now))}</span><span class="text">${s.tool ? `<b>${esc(s.tool)}</b> ` : ""}${where ? `<span class="muted">(${esc(where)})</span> ` : ""}${highlight(snippetExcerpt(s, regex), regex)}</span>`;
    const address = s.address ?? r.address;
    return address
      ? `<a class="line match" href="${esc(matchAddress(address, ran))}" data-key="m:${key}:${i}" ${group}>${body}</a>`
      : `<div class="line match" data-key="m:${key}:${i}" ${group}>${body}</div>`;
  });
  const resume = r.resumeCommand
    ? `<div class="line cmd" data-key="c:${key}" ${group} title="Copy the resume command"><span class="kind">resume</span><span class="time">${esc(r.machine)}</span><span class="text"><code>${esc(r.resumeCommand)}</code></span></div>`
    : "";
  return `<section class="ses">${head}${lines.join("")}${moreHtml(r, expanded)}${resume}</section>`;
}

/** Opens the search buffer, with the query of the address (frame.ts, Open). */
export function openSearch(
  address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  const restored = (saved as SavedBuffer | undefined) ?? lastSearch(address);
  /** The query, with the switches that the next search takes. */
  let query: Query = restored?.query ?? queryOf(address);
  /** The query of the last search, whose matches the lines mark, or null before the first. */
  let ran: Query | null = restored?.ran ?? null;
  /** Each searched machine's request, in the store's order. */
  // The times of the old document's clock mean nothing in this one.
  let machines: MachineRun[] = (restored?.machines ?? []).map((m) => ({
    ...m,
    started: performance.now(),
  }));
  /** The sessions that the machines answered so far, newest first. */
  let results: SearchResultJson[] = restored?.results ?? [];
  /** The keys of the folded sessions. */
  const folded = new Set<string>(restored?.folded ?? []);
  /** The keys of the sessions that show all their matches, not only the preview. */
  const expanded = new Set<string>(restored?.expanded ?? []);
  /** Whether S-TAB folded all sessions: the sessions that a machine answers later fold too, until S-TAB unfolds them all. */
  let foldAll = restored?.foldAll ?? false;
  /** Why the query cannot run, such as a regex that does not compile. */
  let problem = "";
  /** A search that waits for the store to name the machines. */
  let waiting = false;
  /** Ends the requests of the search that runs. */
  let running: AbortController | undefined;
  signal.addEventListener("abort", () => {
    running?.abort();
    // Answers too large for sessionStorage are not kept, nor older ones.
    try {
      sessionStorage.setItem(LAST_SEARCH, JSON.stringify(snapshot()));
    } catch {
      sessionStorage.removeItem(LAST_SEARCH);
    }
  });

  const views = new Set<{
    render(): void;
    changed(change?: Change): void;
  }>();
  const update = () => {
    for (const view of views) view.render();
  };

  const title = () => (query.q ? `Search: ${query.q}` : "Search");

  /** The machines that the query names: all of the store's, or the one that `machine` names. */
  function targets(): string[] {
    const infos = [...store.targets.values()].map((t) => t.info);
    if (query.machine === "all") return infos.map((t) => t.label);
    // A machine that the store does not know goes to the server, which says so.
    return [findMachine(infos, query.machine)?.label ?? query.machine];
  }

  /** Runs the query on each machine, side by side, after the last search's requests ended. */
  function run(): void {
    running?.abort();
    running = undefined;
    problem = "";
    if (query.q.trim() === "") {
      problem = "Type the text to find first.";
      update();
      return;
    }
    const error = query.regex ? searchRegexError(query) : null;
    if (error) {
      problem = error.replace(/^q is/, "The query is");
      update();
      return;
    }
    if (!store.loaded) {
      waiting = true;
      return;
    }
    waiting = false;
    const controller = new AbortController();
    running = controller;
    ran = { ...query };
    results = [];
    expanded.clear();
    const started = performance.now();
    machines = targets().map((label) => ({
      label,
      phase: "searching",
      started,
    }));
    if (shownActive()) showTitle(title());
    update();
    for (const machine of machines) void ask(machine, ran, controller.signal);
  }

  /** Asks one machine, and merges its sessions into the results. */
  async function ask(
    machine: MachineRun,
    asked: Query,
    until: AbortSignal,
  ): Promise<void> {
    const params = searchQueryParams({ ...asked, machine: machine.label });
    // A machine of "all" passes no parameter, so it names its label always.
    params.set("machine", machine.label);
    let answer: SearchAnswerJson | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(`/api/search?${params}`, { signal: until });
      const reply = await res.json().catch(() => undefined);
      if (res.ok) answer = reply;
      else error = reply?.error ?? `HTTP ${res.status}`;
    } catch (err) {
      error = errorMessage(err);
    }
    if (until.aborted) return;
    const status =
      answer?.machines.find((m) => m.label === machine.label) ??
      answer?.machines[0];
    const done: MachineRun = {
      ...machine,
      phase: status?.status ?? "error",
      ...(status ? { status } : {}),
      ...(error || (!status && !answer) ? { error: error ?? "no answer" } : {}),
    };
    machines = machines.map((m) => (m.label === machine.label ? done : m));
    if (answer && foldAll) for (const r of answer.results) folded.add(r.key);
    if (answer)
      results = [...results, ...answer.results].sort(
        (a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt),
      );
    update();
  }

  /** Changes the query, and runs it when it holds text, or with `search` also to say that it holds none. */
  function setQuery(change: Partial<Query>, search = false): void {
    query = { ...query, ...change };
    if (search || query.q.trim()) run();
    else update();
  }

  /** s-k: the buffer as a fresh /search shows it, with the defaults of an empty address. */
  function reset(): void {
    running?.abort();
    running = undefined;
    query = queryOf(new URL("/search", address));
    ran = null;
    machines = [];
    results = [];
    folded.clear();
    expanded.clear();
    foldAll = false;
    problem = "";
    waiting = false;
    if (shownActive()) showTitle(title());
    update();
  }

  function toggleExpanded(key: string): void {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    update();
  }

  function toggleFold(key: string): void {
    if (folded.has(key)) folded.delete(key);
    else folded.add(key);
    update();
  }

  /**
   * The sessions that the page shows: all of them, or, while the server's
   * "Show sub-agents" is off, those of no sub-agent, as on every other page.
   * The answers keep the sub-agents, so the switch shows them at once.
   */
  const shownResults = () =>
    store.settings.showSubAgents
      ? results
      : results.filter((r) => r.parentId === null);

  /**
   * Folds every shown session, and those that machines answer later, or
   * unfolds them all when all are folded.
   */
  function toggleFoldAll(): void {
    const shown = shownResults();
    const all = shown.length ? shown.every((r) => folded.has(r.key)) : foldAll;
    foldAll = !all;
    if (all) folded.clear();
    else for (const r of shown) folded.add(r.key);
    update();
  }

  /** The roots of the views. The tab's title names the query while one of them is in the active window. */
  const roots = new Set<HTMLElement>();
  const shownActive = () => [...roots].some(inActiveWindow);

  // A search of the address runs at once, unless the reload or the tab's last search brought back its answers.
  if (!restored && query.q.trim()) run();
  else if (restored?.machines.some((m) => m.phase === "searching")) run();

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): { snapshot(): SavedView; restored: Promise<void> } {
    root.classList.add("search-page");
    root.innerHTML = MARKUP;
    bindReferences(root);
    roots.add(root);
    signal.addEventListener("abort", () => roots.delete(root));

    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const input = find<HTMLInputElement>("q");
    const machineButton = find<HTMLButtonElement>("machine");
    const stateButton = find<HTMLButtonElement>("state");
    const harnessButton = find<HTMLButtonElement>("harness");
    const tally = find("tally");
    const list = find("results");
    const savedView = start.saved as SavedView | undefined;
    /**
     * The line of the view's place, such as the match that Robert went to a
     * conversation from, while a search that runs may still bring it: the
     * answer of another machine would else move the selection away for good
     * (keepSelection in keys.ts). A move or a click of Robert's ends the wait.
     */
    let awaited = start.place?.selected;
    /** Whether render moves the selection, which ends no wait. */
    let rendering = false;
    /** The query that the field showed last. The field shows a new one, and else keeps what Robert typed. */
    let shownQ = query.q;
    input.value = savedView?.draft ?? query.q;

    /**
     * The one rule of the field: it is no live filter, so what Robert typed
     * waits there as a draft. Each action of the view that searches or
     * changes a switch, by a key, a click, a menu, or the palette, goes
     * through here and takes the draft as the query. An empty field keeps
     * the query that ran.
     */
    function act(change: Partial<Query> = {}, search = false): void {
      const q = input.value.trim() ? input.value : query.q;
      input.value = q;
      setQuery({ ...change, q }, search);
    }

    /**
     * The tally: the counts so far of the shown sessions, each machine's
     * state, the sub-agents that "Show sub-agents" hides, and what a machine
     * that gave no full answer says.
     */
    function tallyHtml(): string {
      if (problem) return `<p class="problem">${esc(problem)}</p>`;
      if (!machines.length) return "";
      const searching = machines.some((m) => m.phase === "searching");
      const shown = shownResults();
      const hidden = results.length - shown.length;
      const matches = shown.reduce((n, r) => n + r.matches, 0);
      const sum =
        searching && !results.length
          ? "Searching…"
          : `${plural(matches, "match", "matches")} in ${plural(shown.length, "session")}${searching ? " so far" : ""}`;
      const hiddenNote = hidden
        ? `<span class="hidden-subs">${plural(hidden, "sub-agent")} hidden <kbd data-key="sub-agents"></kbd></span>`
        : "";
      const now = performance.now();
      const pills = machines.map((m) => {
        if (m.phase === "searching")
          return `<span class="m"><span class="spin"></span> ${esc(m.label)} <span data-elapsed="${m.started}">${((now - m.started) / 1000).toFixed(1)}s</span></span>`;
        if (m.phase === "ok")
          return `<span class="m"><span class="square"></span> ${esc(m.label)} ${shown.filter((r) => r.machine === m.label).length}</span>`;
        return `<span class="m failed"><span class="square off"></span> ${esc(m.label)} ${m.phase === "timeout" ? "timed out" : m.phase}</span>`;
      });
      const retry = ` <button type="button" class="link" data-act="run">Search again <kbd data-key="reload"></kbd></button>`;
      const notes = machines.flatMap((m) => {
        const error = m.error ?? m.status?.error;
        if (m.phase === "offline")
          return [`${m.label}: offline${error ? `. ${error}` : ""}`, retry];
        if (m.phase === "timeout")
          return [
            `${m.label}: no answer in time. Its transcripts may be too many for this query.`,
            retry,
          ];
        if (m.phase === "error")
          return [`${m.label}: ${error ?? "the search failed"}`, retry];
        if (m.status?.unchecked)
          return [
            `${m.label}: ${m.status.unchecked} older candidates not checked. A narrower search reaches them.`,
            "",
          ];
        if (m.status?.partial)
          return [
            `${m.label}: some transcripts could not be read in time, so it may hold more.`,
            "",
          ];
        return [];
      });
      const exporting = shown.length
        ? `<button type="button" class="link" data-act="export" title="Open the sessions as a grep buffer in $EDITOR">Export <kbd data-key="export-results"></kbd></button>`
        : "";
      let html = `<p><b>${sum}</b>${hiddenNote}${pills.join("")}${exporting}</p>`;
      for (let i = 0; i < notes.length; i += 2)
        html += `<p class="note">${esc(notes[i])}${notes[i + 1]}</p>`;
      return html;
    }

    function resultsHtml(): string {
      const shown = shownResults();
      if (shown.length) {
        const regex = ran && buildSearchRegex(ran);
        const now = Date.now();
        return shown
          .map((r) =>
            sessionHtml(
              r,
              folded.has(r.key),
              expanded.has(r.key),
              ran,
              regex,
              now,
            ),
          )
          .join("");
      }
      const hidden = results.length;
      if (hidden)
        return `<p class="empty">${plural(hidden, "matching sub-agent")} hidden. Press <kbd data-key="sub-agents"></kbd> to show them.</p>`;
      if (!ran)
        return `<p class="empty">Type a query and press RET to search open, closed, and outside sessions across all machines.</p>`;
      if (machines.some((m) => m.phase === "searching")) return "";
      if (!machines.some((m) => m.phase === "ok")) return "";
      return `<p class="empty">No session holds “${esc(ran.q)}”. ${
        ran.regex
          ? "Try a looser pattern, or another state or harness."
          : `Try <kbd data-key="toggle-regex"></kbd> for a regex, or a shorter word.`
      }</p>`;
    }

    let ticker: ReturnType<typeof setInterval> | undefined;
    signal.addEventListener("abort", () => clearInterval(ticker));
    /** Counts the seconds of the machines that still search, while any does. */
    function tick(): void {
      const counting = tally.querySelectorAll<HTMLElement>("[data-elapsed]");
      if (!counting.length) {
        clearInterval(ticker);
        ticker = undefined;
        return;
      }
      const now = performance.now();
      for (const el of counting)
        el.textContent = `${((now - Number(el.dataset.elapsed)) / 1000).toFixed(1)}s`;
    }

    /** The lines' HTML that the list holds. */
    let shownHtml: string | undefined;

    function render(): void {
      machineButton.innerHTML = `${query.machine === "all" ? "all machines" : `${esc(query.machine)} only`} <span class="drop">▾</span>`;
      for (const b of root.querySelectorAll<HTMLElement>(
        ".rg-head [data-act]",
      )) {
        const act = b.dataset.act;
        const on =
          act === "literal"
            ? !query.regex
            : act === "regex"
              ? query.regex
              : act === "word"
                ? query.word
                : undefined;
        if (on !== undefined) b.setAttribute("aria-pressed", String(on));
      }
      for (const b of root.querySelectorAll<HTMLElement>("[data-case]"))
        b.setAttribute("aria-pressed", String(b.dataset.case === query.case));
      (stateButton.querySelector(".value") as HTMLElement).textContent =
        query.state;
      (harnessButton.querySelector(".value") as HTMLElement).textContent =
        query.harness;
      // The field shows what Robert types into it, and else the buffer's query.
      if (query.q !== shownQ) input.value = query.q;
      shownQ = query.q;
      const pinned = pinnedLine();
      tally.innerHTML = tallyHtml();
      // The same lines stay, and with them the cursor and a region in them.
      const html = resultsHtml();
      if (html !== shownHtml) list.innerHTML = html;
      shownHtml = html;
      showCommandKeys();
      if (!ticker && tally.querySelector("[data-elapsed]"))
        ticker = setInterval(tick, 100);
      const params = searchQueryParams(query);
      setAddress(root, `/search${params.size ? `?${params}` : ""}`);
      rendering = true;
      updateSelection();
      if (
        awaited &&
        list.querySelector(`[data-key="${CSS.escape(awaited)}"]`)
      ) {
        select(awaited, true);
        awaited = undefined;
      } else if (!machines.some((m) => m.phase === "searching"))
        awaited = undefined;
      point.restore();
      rendering = false;
      const line = list.querySelector<HTMLElement>(".selected");
      if (pinned && line?.dataset.key === pinned.key)
        root.scrollTop += line.getBoundingClientRect().top - pinned.top;
    }

    /**
     * The selected line and its place on screen, while it shows. The render
     * keeps it there, so that the sessions of a late machine, which go above
     * it when they are newer, do not move it away under the pointer.
     */
    function pinnedLine(): { key: string; top: number } | undefined {
      const line = list.querySelector<HTMLElement>(".selected");
      if (!line?.dataset.key) return undefined;
      const box = root.getBoundingClientRect();
      const { top, bottom } = line.getBoundingClientRect();
      if (bottom <= box.top || top >= box.bottom) return undefined;
      return { key: line.dataset.key, top };
    }

    // -----------------------------------------------------------------------
    // Controls

    input.addEventListener(
      "keydown",
      (e) => {
        // A cancel key leaves the field and puts the query that ran back:
        // the field is no live filter, so the shared cancel, which would
        // empty it, does not run.
        if (keysOf("cancel").includes(keyName(e) ?? "")) {
          e.preventDefault();
          input.value = query.q;
          input.blur();
          return;
        }
        if (e.key !== "Enter" || e.altKey || e.ctrlKey || e.metaKey) return;
        // The keys go back to the lines, as RET in any search field does.
        e.preventDefault();
        input.blur();
        act({}, true);
      },
      { signal },
    );

    root.querySelector("main")?.addEventListener(
      "click",
      (event) => {
        const target = event.target as Element;
        const button = target.closest<HTMLElement>("[data-act], [data-case]");
        if (button?.dataset.case) {
          act({ case: button.dataset.case as Query["case"] });
          return;
        }
        const name = button?.dataset.act;
        if (name) {
          if (name === "run") act({}, true);
          else if (name === "export") void exportResults();
          else if (name === "literal") act({ regex: false });
          else if (name === "regex") act({ regex: true });
          else if (name === "word") act({ word: !query.word });
          return;
        }
        const line = target.closest<HTMLElement>(".results .line");
        if (!line) return;
        select(line.dataset.key);
        if (target.closest(".fold")) {
          event.preventDefault();
          toggleFold(line.dataset.group ?? "");
        } else if (line.matches(".cmd")) copyResume(line.dataset.group ?? "");
        else if (line.matches(".more")) toggleMore(line.dataset.group ?? "");
        else if (line.matches("div.match")) open(false);
        // A match's link goes through the frame, as any link does.
      },
      { signal },
    );

    /** Opens a menu of choices under its button, or closes it when it is open. */
    function menu(button: HTMLElement, items: () => MenuItem[]): void {
      button.addEventListener(
        "click",
        () => {
          if (menuAnchor() === button) return closeMenu();
          showMenu(button, items());
        },
        { signal },
      );
    }
    const choices = <T extends string>(
      all: readonly T[],
      now: T,
      pick: (value: T) => void,
      word: string,
    ): MenuItem[] =>
      all.map((value) => ({
        label: value === "all" ? `all ${word}` : value,
        checked: value === now,
        run: () => pick(value),
      }));
    const machineChoices = () => [
      "all",
      ...[...store.targets.values()].map((t) => t.info.label),
    ];
    menu(machineButton, () =>
      choices(
        machineChoices(),
        query.machine,
        (machine) => act({ machine }),
        "machines",
      ),
    );
    menu(stateButton, () =>
      choices(SEARCH_STATES, query.state, (state) => act({ state }), "states"),
    );
    menu(harnessButton, () =>
      choices(
        SEARCH_HARNESSES,
        query.harness,
        (harness) => act({ harness }),
        "harnesses",
      ),
    );
    // The menu hangs from the document, so it goes with the view.
    signal.addEventListener("abort", () => {
      if (
        [machineButton, stateButton, harnessButton].includes(
          menuAnchor() as HTMLButtonElement,
        )
      )
        closeMenu(false);
    });

    // -----------------------------------------------------------------------
    // Actions on the selected line

    /** The session and the match of the selected line. The other lines of a session stand for its first shown match. */
    function selectedLine():
      | {
          result: SearchResultJson;
          snippet: SearchSnippetJson | undefined;
          kind: string;
        }
      | undefined {
      const item = selectedItem();
      const result = shownResults().find((r) => r.key === item?.group);
      if (!item || !result) return undefined;
      const kind = item.key.slice(0, 1);
      const n =
        kind === "m"
          ? Number(item.key.slice(item.key.lastIndexOf(":") + 1))
          : (shownSnippets(result, expanded.has(result.key))[0] ?? 0);
      return { result, snippet: result.snippets[n], kind };
    }

    /**
     * Shows all of a session's matches, with the first that the preview
     * left out selected, or only the preview again, with the line that
     * shows them all selected.
     */
    function toggleMore(key: string): void {
      const result = results.find((r) => r.key === key);
      if (!result) return;
      const opening = !expanded.has(key);
      toggleExpanded(key);
      const preview = previewSnippetIndices(result.snippets);
      const first = result.snippets.findIndex((_, i) => !preview.includes(i));
      select(opening && first >= 0 ? `m:${key}:${first}` : `e:${key}`);
    }

    async function copy(text: string, said: string): Promise<void> {
      try {
        await copyToClipboard(text);
        echo(said, false, signal);
      } catch (err) {
        echo(`Could not copy: ${errorMessage(err)}`, false, signal);
      }
    }

    function copyResume(key: string): void {
      const result = results.find((r) => r.key === key);
      if (result?.resumeCommand)
        void copy(
          result.resumeCommand,
          `Copied resume command (run on ${result.machine})`,
        );
      else echo("This session has no resume command", false, signal);
    }

    /**
     * RET and C-o: the session's page at the match. An outside session has
     * no page, so its resume command is copied. On the line under a
     * session's matches, they show all, or only the preview again.
     */
    function open(other: boolean, focus = false) {
      const line = selectedLine();
      if (!line) return echo("No line selected", false, signal);
      const { result, snippet } = line;
      if (line.kind === "e") return toggleMore(result.key);
      if (result.state === "outside" || line.kind === "c")
        return copyResume(result.key);
      const found = snippet?.address ?? result.address;
      if (!found) return echo("This session has no page", false, signal);
      const address = matchAddress(found, ran);
      if (other) displayOtherWindow(root, address, focus);
      else go(root, address);
    }

    /**
     * The transcript file of the selected line, the match's own or else
     * the session's, and the match's line in it: the text that w l copies
     * and o opens.
     */
    function fileOf(line: {
      result: SearchResultJson;
      snippet: SearchSnippetJson | undefined;
    }): { file: string; line: number | null } | null {
      const file = line.snippet?.file ?? line.result.file;
      if (!file) return null;
      return { file, line: line.snippet?.line ?? null };
    }

    /** w f and w l: the session file's path, without or with the match's line. */
    function copyFile(withLine: boolean) {
      const line = selectedLine();
      if (!line) return echo("No line selected", false, signal);
      const found = fileOf(line);
      if (!found) return echo("This session has no file path", false, signal);
      const text =
        withLine && found.line ? `${found.file}:${found.line}` : found.file;
      void copy(text, `Copied ${text}`);
    }

    /** w m and w a: the ama: link to the match, or to its agent. */
    function copyLink(toMatch: boolean) {
      const line = selectedLine();
      if (!line) return echo("No line selected", false, signal);
      const { result, snippet } = line;
      const link = toMatch
        ? (snippet?.amaLink ?? result.amaLink)
        : result.amaLink;
      if (link) void copy(link, `Copied ${link}`);
      else echo("This session has no ama: link", false, signal);
    }

    /**
     * o: the palette with the session file, which opens with config.yaml's
     * file-opener at the match's line, and the match, which opens in the
     * other window.
     */
    function openChoice() {
      const line = selectedLine();
      if (!line) return echo("No line selected", false, signal);
      const { result, snippet } = line;
      const found = fileOf(line);
      const address = snippet?.address ?? result.address;
      const entries: { label: string; text: string; open: () => void }[] = [];
      if (found && savedOpenFiles()) {
        const at = found.line ? `${found.file}:${found.line}` : found.file;
        entries.push({
          label: `Open the session file: ${at}`,
          text: at,
          open: () =>
            void openFileOnServer(
              result.machine,
              found.file,
              found.line ?? undefined,
            ),
        });
      }
      if (result.state !== "outside" && address)
        entries.push({
          label: `Open the match in the other window: ${result.name}`,
          text: snippet?.amaLink ?? result.amaLink ?? address,
          open: () => displayOtherWindow(root, matchAddress(address, ran)),
        });
      if (!entries.length) return echo("Nothing to open", false, signal);
      openActions(
        entries,
        "Open",
        [
          {
            label: "Open",
            run: (chosen) => {
              for (const entry of chosen) entry.open();
            },
          },
          {
            label: "Copy",
            command: "copy-entry",
            run: (chosen) =>
              void copy(
                chosen.map((e) => e.text).join("\n"),
                `Copied ${chosen.map((e) => e.text).join(", ")}`,
              ),
          },
        ],
        { resume: () => openChoice(), signal },
      );
    }

    /** E: the shown sessions with all their matches, as a grep buffer in $EDITOR (POST /api/search/export). */
    async function exportResults(): Promise<void> {
      const shown = shownResults();
      if (!ran || !shown.length)
        return echo("No sessions to export", false, signal);
      try {
        const res = await fetch("/api/search/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `${searchQueryParams(ran)}`,
            results: shown,
          }),
        });
        const reply = await res.json().catch(() => undefined);
        if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
        echo(`Opened ${reply.file} in $EDITOR`, false, signal);
      } catch (err) {
        echo(`Could not export: ${errorMessage(err)}`, false, signal);
      }
    }

    const screen = () =>
      root.clientHeight -
      (root.querySelector<HTMLElement>(".top")?.offsetHeight ?? 0);

    /** Runs a move of the selection, which takes the cursor along (point.ts, follow). */
    function hold(action: () => void, follow = true): void {
      action();
      if (follow) point.follow();
    }

    const RUN: Run<typeof SEARCH> = {
      "next-row": (arg) => hold(() => moveSelection("next-row", arg)),
      "previous-row": (arg) => hold(() => moveSelection("previous-row", arg)),
      "next-group": (arg) => hold(() => moveSelection("next-group", arg)),
      "previous-group": (arg) =>
        hold(() => moveSelection("previous-group", arg)),
      "group-header": () => hold(() => moveSelection("group-header")),
      // The page's top too, so the query and the tally show.
      "first-row": () => {
        hold(() => moveSelection("first-row"));
        root.scrollTop = 0;
      },
      "last-row": () => hold(() => moveSelection("last-row")),
      // As the wheel does: the selection stays. A screen is the root's
      // height under the sticky mode line.
      "page-down": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop += n * screen();
      },
      "page-up": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop -= n * screen();
      },
      // The cursor's line, or else the selected line.
      recenter: () => {
        if (!point.recenter()) recenter();
      },

      "toggle-fold": () => {
        const key = selectedItem()?.group;
        if (!key) return;
        hold(() => {
          select(`s:${key}`);
          toggleFold(key);
        });
      },
      "toggle-fold-all": () =>
        hold(() => {
          const key = selectedItem()?.group;
          if (key) select(`s:${key}`);
          toggleFoldAll();
        }),
      conversation: () => open(false),
      "conversation-other-window": () => open(true, true),
      "display-other-window": () => open(true),
      "open-link": () => openChoice(),
      "copy-file": () => copyFile(false),
      "copy-file-line": () => copyFile(true),
      "copy-match": () => copyLink(true),
      "copy-agent": () => copyLink(false),
      "copy-resume": () => {
        const key = selectedItem()?.group;
        if (key) copyResume(key);
        else echo("No line selected", false, signal);
      },

      "avy-goto-char-timer": () => startAvy("timer", [point.text()]),
      "avy-goto-char-2-above": () => startAvy("above", [point.text()]),
      "avy-goto-char-2-below": () => startAvy("below", [point.text()]),
      reload: () => act({}, true),
      "export-results": () => void exportResults(),
      search: () => {
        input.focus();
        input.select();
      },
      "toggle-regex": () => {
        act({ regex: !query.regex });
        echo(query.regex ? "Regex" : "Literal", false, signal);
      },
      "toggle-word": () => {
        act({ word: !query.word });
        echo(query.word ? "Whole words" : "Any part of a word", false, signal);
      },
      "cycle-case": () => {
        const next =
          SEARCH_CASES[
            (SEARCH_CASES.indexOf(query.case) + 1) % SEARCH_CASES.length
          ];
        act({ case: next ?? "ignore" });
        echo(`Case: ${query.case}`, false, signal);
      },
      "cycle-state": () => {
        const next =
          SEARCH_STATES[
            (SEARCH_STATES.indexOf(query.state) + 1) % SEARCH_STATES.length
          ];
        act({ state: next ?? "all" });
        echo(`State: ${query.state}`, false, signal);
      },
      // The draft goes too, and the field waits for the next query.
      "reset-search": () => {
        input.value = "";
        reset();
        root.scrollTop = 0;
        input.focus();
      },
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    /** The palette's entries after the commands: the scope's choices. */
    function paletteEntries(): PaletteEntry[] {
      return [
        ...machineChoices().map((machine) => ({
          label:
            machine === "all"
              ? "search-machine-all"
              : `search-machine-${commandSlug(machine)}`,
          doc:
            machine === "all"
              ? "Search all machines"
              : `Search machine ${machine}`,
          section: "Settings & Quick Filters",
          run: () => act({ machine }),
        })),
        ...SEARCH_STATES.map((state) => ({
          label: `search-state-${state}`,
          doc: `Set state filter to ${state}`,
          section: "Settings & Quick Filters",
          run: () => act({ state }),
        })),
        ...SEARCH_HARNESSES.map((harness) => ({
          label: `search-harness-${harness}`,
          doc: `Set harness filter to ${harness}`,
          section: "Settings & Quick Filters",
          run: () => act({ harness }),
        })),
        ...SEARCH_CASES.map((c) => ({
          label: `search-case-${c}`,
          doc: `Set case sensitivity to ${c}`,
          section: "Settings & Quick Filters",
          run: () => act({ case: c }),
        })),
      ];
    }

    /** The top of the reading area, under the sticky mode line. */
    const areaTop = () =>
      Math.max(
        root.getBoundingClientRect().top,
        root.querySelector<HTMLElement>(".top")?.getBoundingClientRect()
          .bottom ?? 0,
      );

    /** The cursor in the lines' text, which the editing keys move while the lines have the keys (point.ts). */
    const point = createPoint({
      view: root,
      blocks: LINES,
      block: () => list.querySelector<HTMLElement>(`${LINES}.selected`) ?? null,
      // The fold's mark is no text of the line.
      skip: ".fold",
      select: (key) => select(key),
      moveBlock: (direction) =>
        moveSelection(direction === "forward" ? "next-row" : "previous-row"),
      selectEdge: (edge) => moveSelection(`${edge}-row`),
      part: () => "results",
      below: () => {},
      area: () => ({
        top: areaTop(),
        bottom: root.getBoundingClientRect().bottom,
        scroller: root,
      }),
      hold,
      saved: start.place?.text,
      copy: (text) => void copy(text, "Copied"),
      echo: (text) => echo(text, false, signal),
      signal,
    });

    const {
      bindKeys,
      keysOf,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: SEARCH,
        place: start.place,
        run: RUN,
        // The lines alone: a key of the notes, kbd[data-key], is no line.
        items: LINES,
        point: {
          commands: point.commands,
          drop: point.drop,
          fromPanel: point.fromPanel,
        },
        texts: () => [point.text()],
        placeState: () => ({ text: point.save() }),
        paletteEntries,
        onSelect: () => {
          if (!rendering) awaited = undefined;
        },
      },
      signal,
    );
    bindKeys(savedKeys("search"), savedKeys("palette"));

    const hooks = {
      render,
      changed(change?: Change) {
        if (change?.type === "config")
          bindKeys(change.config.keys.search, change.config.keys.palette);
        // "Show sub-agents" changed, or may have, with a new state.
        if (change?.type === "settings" || change?.type === "state") render();
        // A search of the address waited for the machines.
        if (waiting && store.loaded) run();
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));

    // A window that goes to an address with another query, such as the
    // Recently closed page's hand-off while another window shows the
    // buffer, runs it.
    const asked = queryOf(start.address);
    if (start.address.search && !sameQuery(asked, query)) {
      input.value = asked.q;
      setQuery(asked);
    }
    render();
    // An empty search waits for its text.
    if (!query.q && inActiveWindow(root)) input.focus();

    const scrollY = savedView?.scrollY;
    if (typeof scrollY === "number") root.scrollTop = scrollY;
    return {
      snapshot: () => ({ scrollY: root.scrollTop, draft: input.value }),
      restored: Promise.resolve(),
    };
  }

  function snapshot(): SavedBuffer {
    return {
      query,
      ran,
      machines,
      results,
      folded: [...folded],
      expanded: [...expanded],
      foldAll,
    };
  }

  return {
    title,
    view,
    live: () => ({
      query,
      ran,
      machines,
      results,
      folded,
      expanded,
      foldAll,
    }),
    snapshot,
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
  };
}
