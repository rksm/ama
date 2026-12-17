// The stats page, the frame's buffer at /stats (frame.ts): numbers about the
// agents' turns, as a ledger of stats (BRIEF.org, "Stats"). Each stat is a
// row with its value, its change against the span before, and a small chart
// over time, and opens into a chart with the splits by each dimension. Below
// come the week, the prompts by weekday and hour, and the agents of the span
// with their turns on one time axis.
//
// The server sends every turn (GET /api/stats, src/view/stats.ts), and the
// page counts: a filter changes the numbers without a request. The filter
// lives in the address's query. Keys drive the page as BRIEF.org's "Keyboard"
// says; the selected item is a stat's row or an agent's row.
//
// It is a page module as frame.ts says. openStats opens the tab's one buffer
// of the page, which holds the turns, the filter, the open stats, and the
// share of the agents that show. Each window on it builds a view with its
// own DOM, selection, and scroll.

import type { Cause } from "../conversation/cache.ts";
import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import { routineAddress } from "../view/routines.ts";
import {
  agentAgeByDimension,
  agentAgeInSpan,
  agentAgeOver,
  agentAgeSeries,
  agentAgeStats,
  agentsOf,
  aliveByDimension,
  aliveIntervals,
  aliveNow,
  buckets,
  CAUSES,
  type CommandGroup,
  commandBreakdown,
  concurrencyOver,
  DEFAULT_FILTER,
  DIMENSION_IDS,
  DIMENSIONS,
  type Dimension,
  type DimensionTopTools,
  fmt,
  groupBy,
  intervalStats,
  lostOf,
  MEASURES,
  type Measure,
  type MeasureId,
  missesOf,
  OTHER,
  openAgentAgeStats,
  own,
  parseStatsQuery,
  perBucket,
  RANGES,
  readTurns,
  type Span,
  type StatsAgentJson,
  type StatsFilter,
  type StatsJson,
  type StatTurn,
  select,
  selectAgents,
  series,
  solo,
  spanLabel,
  spanOf,
  statsQuery,
  type ToolBreakdown,
  toggled,
  toolBreakdown,
  topCommandsByDimension,
  topToolsByDimension,
  unitFor,
  week,
  weekdayName,
  workingByDimension,
  workingIntervals,
  workingSeries,
} from "../view/stats.ts";
import {
  failedShare,
  ROUTINE_FACTS,
  ROUTINE_MEASURES,
  type RoutineFactId,
  type RoutineMeasure,
  type RoutineMeasureId,
  type RoutineRows,
  type RoutinesStatsJson,
  type RunEnd,
  readRoutineRows,
  routineLines,
  type SplitId,
  selectRoutineRows,
  splitOf,
  unpricedCalls,
} from "../view/stats-routines.ts";
import { selectSummaries, summaryTotals } from "../view/stats-summaries.ts";
import { commandSlug } from "./commands.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  openAllNotes,
  openAllPins,
  setAddress,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { echo, type Run, registerKeys } from "./keyboard.ts";
import { STATS } from "./keys.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import type { PaletteEntry } from "./palette.ts";
import { savedKeys, showSavedMaxWidth } from "./start.ts";
import {
  barsHtml,
  type ChartGroup,
  spark,
  type TipRow,
  timeChart,
  tooltip,
} from "./stats-charts.ts";
import { drawSummaries, summaryCost } from "./stats-summaries.ts";

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Stats">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Stats</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment toggle" id="subs" aria-pressed="true" title="Count the turns of sub-agents too: of the agents that other agents started, and of the harnesses' own subagents">sub-agents</button>
      <button type="button" class="segment" id="scan" title="Read the transcripts again"></button>
    </span>
  </nav>
  <search class="chip-line">
    <span class="chips" id="chips"></span>
    <span class="tools">
      <button type="button" class="tool" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="tool" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </search>
</header>
<main>
  <p class="sub"><span id="lede"></span> <button type="button" id="summary-jump" hidden></button></p>
  <p id="notice" class="notice" role="status"></p>
  <div class="cols" aria-hidden="true"><span>Stat</span><span class="value">Value</span><span class="change">Change</span><span>Over time</span><span class="by">By harness</span></div>
  <div id="rows"></div>
  <section>
    <h2 class="section">Prices <span class="what" id="prices-note"></span>
      <button type="button" class="tool" id="fetch-prices" title="Get the public price list anew">Fetch prices</button>
    </h2>
    <div class="price cols" aria-hidden="true"><span>Model</span><span class="n">Input</span><span class="n cache">Cache read</span><span class="n cache">Cache write</span><span class="n">Output</span><span class="from">From</span><span class="n">Tokens</span><span class="n">Cost</span></div>
    <div id="prices"></div>
  </section>
  <section>
    <h2 class="section">Your week <span class="what" id="week-note"></span></h2>
    <div id="week"></div>
  </section>
  <section>
    <h2 class="section">Agents in this span <span class="what" id="agents-note"></span>
      <label class="share">show <input type="range" id="share" min="1" max="100" step="1" aria-label="The share of the agents that show, in percent" /> <output id="share-value"></output></label>
      <button type="button" class="tool" id="share-all">all</button>
    </h2>
    <div class="agent-row axis"><span></span><div id="axis"></div></div>
    <div id="agents"></div>
  </section>
  <section>
    <h2 class="section">Routines in this span <span class="what" id="routines-note"></span></h2>
    <div class="routine-line cols" aria-hidden="true"><span>Routine</span><span class="state">State</span><span>Runs</span><span class="n checks">Failed checks</span><span class="n events">Events</span><span class="n">Cost</span><span class="n total">Since start</span><span class="n per">Per run</span><span class="n last">Last run</span></div>
    <div id="routine-lines"></div>
  </section>
</main>`;

/** A row that states a fact about the turns: a value and a note. */
interface Fact {
  label: string;
  of: (turns: readonly StatTurn[]) => [value: string, note: string];
}

const biggest = <T>(xs: readonly T[], of: (x: T) => number): T | undefined =>
  xs.reduce<T | undefined>(
    (best, x) => (best === undefined || of(x) > of(best) ? x : best),
    undefined,
  );

const FACTS = {
  perDay: {
    label: "Prompts per active day",
    of: (turns) => {
      const mine = own(turns);
      const days = new Set(mine.map((t) => new Date(t.at).toDateString()));
      return [
        days.size ? fmt.num(mine.length / days.size) : "–",
        `${days.size} ${days.size === 1 ? "day" : "days"} with a prompt`,
      ];
    },
  },
  busiest: {
    label: "Busiest hour of the day",
    of: (turns) => {
      const top = groupBy(own(turns), (t) => t.hour)[0];
      return top
        ? [
            `${String(top.key).padStart(2, "0")}:00`,
            `${fmt.num(top.turns.length)} prompts between ${top.key}:00 and ${top.key + 1}:00`,
          ]
        : ["–", ""];
    },
  },
  longest: {
    label: "Longest turn",
    of: (turns) => {
      const turn = biggest(own(turns), (t) => t.took);
      return turn
        ? [
            fmt.span(turn.took),
            `${turn.agent.name}, ${turn.agent.project}, ${fmt.time(turn.at)}`,
          ]
        : ["–", ""];
    },
  },
  perPrompt: {
    label: "Tokens per prompt",
    of: (turns) => {
      const prompts = MEASURES.prompts.of(turns);
      return [
        prompts ? fmt.num(MEASURES.tokens.of(turns) / prompts) : "–",
        "the input, the cache, and the output of a whole turn",
      ];
    },
  },
  statuses: {
    label: "Most frequent API error",
    of: (turns) => {
      const by = new Map<number, number>();
      for (const status of turns.flatMap((t) => t.errors))
        by.set(status, (by.get(status) ?? 0) + 1);
      const name = (status: number) => (status ? String(status) : "no status");
      const top = [...by].sort((a, b) => b[1] - a[1]);
      return top[0]
        ? [
            name(top[0][0]),
            top.map(([status, n]) => `${name(status)}: ${n}`).join("   "),
          ]
        : ["–", "none"];
    },
  },
  callsPerPrompt: {
    label: "Tool calls per prompt",
    of: (turns) => {
      const prompts = MEASURES.prompts.of(turns);
      return [
        prompts ? (MEASURES.calls.of(turns) / prompts).toFixed(1) : "–",
        "",
      ];
    },
  },
} satisfies Record<string, Fact>;

type AgentStatId = "alive" | "working" | "agentAge";
type StatId =
  | MeasureId
  | AgentStatId
  | "tools"
  | "commands"
  | "summaries"
  | RoutineMeasureId;
type AgentFactId = "aliveNow" | "peakConcurrent" | "openAge" | "longestLived";
type RowId = StatId | keyof typeof FACTS | AgentFactId | RoutineFactId;

/** The ledger: each section's rows, a stat or a fact. */
const LEDGER: [string, RowId[]][] = [
  [
    "Agents",
    [
      "aliveNow",
      "alive",
      "working",
      "peakConcurrent",
      "agentAge",
      "openAge",
      "longestLived",
    ],
  ],
  [
    "Your prompts",
    [
      "prompts",
      "agents",
      "perDay",
      "busiest",
      "chars",
      "waited",
      "interrupted",
    ],
  ],
  ["Speed", ["took", "took90", "first", "longest"]],
  [
    "Tokens and cost",
    [
      "tokens",
      "output",
      "subTokens",
      "cache",
      "lost",
      "cost",
      "piCost",
      "perPrompt",
      "summaries",
    ],
  ],
  ["Errors", ["errors", "failed", "statuses"]],
  ["Tools", ["calls", "callsPerPrompt", "tools", "commands"]],
  [
    "Routines",
    [
      "routineCost",
      "routineRuns",
      "routineFailed",
      "routineQuiet",
      "routineFunnel",
      "routineChecks",
      "routinePerRun",
      "routineTime",
      "routineWaited",
      "routineCorrections",
      "routineMessages",
    ],
  ],
];
/** A section's note beside its title. */
const SECTION_NOTES: Record<string, string> = {
  Routines:
    "from the routines' own records, so their runs' turns above do not count twice here. The range and the machine apply, the model only to the calls' cost (not to a run's).",
};
const isMeasure = (id: string): id is MeasureId => Object.hasOwn(MEASURES, id);
const isRoutineMeasure = (id: string): id is RoutineMeasureId =>
  Object.hasOwn(ROUTINE_MEASURES, id);
const isRoutineFact = (id: string): id is RoutineFactId =>
  Object.hasOwn(ROUTINE_FACTS, id);
const isAgentStat = (id: string): id is AgentStatId =>
  id === "alive" || id === "working" || id === "agentAge";
const isStat = (id: string): id is StatId =>
  isMeasure(id) ||
  id === "summaries" ||
  isAgentStat(id) ||
  id === "tools" ||
  id === "commands" ||
  isRoutineMeasure(id);
const isCommandGroup = (
  value: string | null | undefined,
): value is CommandGroup => value === "subcommand" || value === "program";
const isDimension = (value: string | null | undefined): value is Dimension =>
  Boolean(value && (DIMENSION_IDS as readonly string[]).includes(value));
const STATS_IDS = LEDGER.flatMap(([, rows]) => rows).filter(isStat);

const SERIES_COLORS = [
  "var(--s1)",
  "var(--s2)",
  "var(--s3)",
  "var(--s4)",
  "var(--s5)",
] as const;

/** Each harness's name and the color of its marks, in a fixed order. */
const HARNESSES: Record<string, [name: string, color: string]> = {
  claude: ["Claude Code", "var(--s1)"],
  codex: ["Codex", "var(--s2)"],
  pi: ["Pi", "var(--s3)"],
  antigravity: ["Antigravity", "var(--s4)"],
  grok: ["Grok", "var(--s5)"],
};
const harnessName = (id: string) => HARNESSES[id]?.[0] ?? id;
const harnessColor = (id: string) => HARNESSES[id]?.[1] ?? "var(--other)";
const valueName = (dimension: Dimension, value: string) =>
  dimension === "harness" ? harnessName(value) : value;
const groupColor = (
  dimension: Dimension,
  key: string,
  index: number,
): string =>
  key === OTHER
    ? "var(--other)"
    : dimension === "harness"
      ? harnessColor(key)
      : (SERIES_COLORS[index % SERIES_COLORS.length] ?? "var(--other)");

/** Each cause of a cache miss: its name in the legend and its color. */
const CAUSE_NAMES: Record<Cause, string> = {
  pause: "pause longer than the cache's life",
  branch: "branch start",
  unexplained: "unexplained",
};
const CAUSE_COLORS: Record<Cause, string> = {
  pause: "var(--pause)",
  branch: "var(--branch)",
  unexplained: "var(--blocked)",
};
/** How a routine's run ended: its name in a legend, and its color. */
const RUN_END_NAMES: Partial<Record<RunEnd, string>> = { open: "still open" };
const RUN_END_COLORS: Record<RunEnd, string> = {
  done: "var(--s3)",
  quiet: "var(--other)",
  "needs-you": "var(--s4)",
  failed: "var(--blocked)",
  unknown: "var(--s5)",
  open: "var(--s1)",
};
/** Each kind of a routine's call: the color of its marks. */
const CALL_COLORS: Record<string, string> = {
  run: "var(--s1)",
  triage: "var(--s2)",
  approver: "var(--s3)",
  tidy: "var(--s4)",
};

/**
 * When Claude agents began to keep their prompt cache for an hour (commit
 * 02641390), which the chart of the misses marks.
 */
const HOUR_CACHE = {
  at: Date.parse("2026-12-05T21:13:53+01:00"),
  label: "1h cache",
};

/** The stats whose chart shows when the page opens. */
const OPEN_AT_FIRST: StatId[] = ["alive"];

/** What a reload keeps of the buffer: the stats that are open, and the tool/command breakdown state. */
interface SavedBuffer {
  open: string[];
  toolsBy?: Dimension | null;
  commandsBy?: Dimension | null;
  cmdGroup?: CommandGroup;
}

/** What a reload keeps of a view: its scroll position. */
interface SavedView {
  scrollY: number;
}

/** How often the page asks again while the server reads the transcripts. */
const POLL_MS = 1500;

/** Opens the stats buffer, with the filter of the address's query (frame.ts, Open). */
export function openStats(
  address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  let filter: StatsFilter = parseStatsQuery(address.searchParams);
  /** The share of the span's agents that "Agents in this span" shows, in percent. */
  let share = Math.max(
    1,
    Math.min(100, Number(address.searchParams.get("agents")) || 10),
  );
  let json: StatsJson | null = null;
  let turns: StatTurn[] = [];
  /** The routines' rows (GET /api/routines/stats), or null before their first load ended. */
  let routinesJson: RoutinesStatsJson | null = null;
  let routineRows: RoutineRows = readRoutineRows([]);
  /** The routines' keys, the costliest of all time first, which picks their colors. */
  let routineOrder: string[] = [];
  /** Why the routines' rows did not come, or empty. */
  let routinesError = "";
  /** When the turns loaded: the end of a range such as "last 30 days". */
  let now = Date.now();
  /** The stats whose chart shows. */
  const open = new Set<StatId>(
    (
      address.searchParams.get("open")?.split(",") ??
      (saved as SavedBuffer | undefined)?.open ??
      OPEN_AT_FIRST
    ).filter(isStat),
  );
  const paramToolsBy = address.searchParams.get("toolsBy");
  const savedToolsBy = (saved as SavedBuffer | undefined)?.toolsBy;
  /** The dimension that "Most used tool" breaks its top 30 bars down by, or null for totals. */
  let toolsBy: Dimension | null = isDimension(paramToolsBy)
    ? paramToolsBy
    : isDimension(savedToolsBy)
      ? savedToolsBy
      : null;
  const paramCommandsBy = address.searchParams.get("commandsBy");
  const savedCommandsBy = (saved as SavedBuffer | undefined)?.commandsBy;
  /** The dimension that "Most used shell command" breaks its top 30 bars down by, or null for totals. */
  let commandsBy: Dimension | null = isDimension(paramCommandsBy)
    ? paramCommandsBy
    : isDimension(savedCommandsBy)
      ? savedCommandsBy
      : null;
  const paramCmdGroup = address.searchParams.get("cmdGroup");
  const savedCmdGroup = (saved as SavedBuffer | undefined)?.cmdGroup;
  /** Whether shell commands group by subcommand (`git status`) or program (`git`). */
  let cmdGroup: CommandGroup = isCommandGroup(paramCmdGroup)
    ? paramCmdGroup
    : isCommandGroup(savedCmdGroup)
      ? savedCmdGroup
      : "subcommand";
  let notice = "";
  /** A fetch of the price list runs. */
  let fetching = false;
  /** Counts loads. An answer that arrives after a newer load is dropped. */
  let loads = 0;
  /** Counts the routines' loads, as `loads` does the turns'. */
  let routineLoads = 0;
  /** Debounces lightweight live reloads when agents open, close, or change status. */
  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  signal.addEventListener("abort", () => {
    if (liveTimer) clearTimeout(liveTimer);
  });

  const views = new Set<{
    render(part?: "agents"): void;
    changed(change?: Change): void;
  }>();
  /** Renders every view: all of it, or only the agents of the span. */
  const update = (part?: "agents") => {
    for (const view of views) view.render(part);
  };

  /**
   * Loads the turns. With `refresh`, the server reads the transcripts again,
   * and the page asks until it has. `done` then hears how it went: the error,
   * or nothing.
   */
  async function load(
    refresh: boolean,
    done?: (error: string) => void,
  ): Promise<void> {
    const request = ++loads;
    let error = "";
    try {
      const res = await fetch(`/api/stats${refresh ? "?refresh" : ""}`, {
        signal,
      });
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
      if (request !== loads) return;
      json = reply as StatsJson;
      turns = readTurns(json);
      now = Date.now();
    } catch (err) {
      if (signal.aborted || request !== loads) return;
      error = `Could not load the stats: ${errorMessage(err)}`;
    }
    notice = error || (json?.scan.errors[0] ?? "");
    update();
    if (!json?.scan.running || error) return done?.(notice);
    const timer = setTimeout(() => {
      if (request === loads) void load(false, done);
    }, POLL_MS);
    signal.addEventListener("abort", () => clearTimeout(timer));
  }

  /** Loads the routines' rows, which the machines read anew at each load. */
  async function loadRoutines(): Promise<void> {
    const request = ++routineLoads;
    try {
      const res = await fetch("/api/routines/stats", { signal });
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error ?? `HTTP ${res.status}`);
      if (request !== routineLoads) return;
      routinesJson = reply as RoutinesStatsJson;
      routineRows = readRoutineRows(routinesJson.routines);
      const cost = new Map<string, number>();
      for (const c of routineRows.calls)
        cost.set(c.routine, (cost.get(c.routine) ?? 0) + (c.dollars ?? 0));
      routineOrder = routinesJson.routines
        .map((r) => `${r.machine}/${r.name}`)
        .sort((a, b) => (cost.get(b) ?? 0) - (cost.get(a) ?? 0));
      routinesError = routinesJson.errors
        .map((e) => `${e.machine}: ${e.error}`)
        .join(". ");
    } catch (err) {
      if (signal.aborted || request !== routineLoads) return;
      routinesError = `Could not load the routines: ${errorMessage(err)}`;
      // The rows wait for this load to end, as it may: without routines.
      routinesJson ??= { routines: [], errors: [] };
    }
    update();
  }

  function setFilter(next: StatsFilter): void {
    filter = next;
    update();
  }

  /** Has the server get the public price list anew, and loads the turns with their new cost. */
  async function fetchPrices(): Promise<void> {
    if (fetching) return;
    fetching = true;
    update();
    let error = "";
    try {
      const res = await fetch("/api/stats/prices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal,
      });
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) error = reply?.error ?? `HTTP ${res.status}`;
    } catch (err) {
      error = `Could not fetch the prices: ${errorMessage(err)}`;
    }
    if (signal.aborted) return;
    fetching = false;
    if (error) {
      notice = error;
      update();
    } else await load(false);
  }

  function setShare(percent: number): void {
    share = Math.max(1, Math.min(100, Math.round(percent)));
    update("agents");
  }

  function setToolsBy(next: Dimension | null): void {
    if (toolsBy === next) return;
    toolsBy = next;
    update();
  }

  function setCommandsBy(next: Dimension | null): void {
    if (commandsBy === next) return;
    commandsBy = next;
    update();
  }

  function setCmdGroup(next: CommandGroup): void {
    if (cmdGroup === next) return;
    cmdGroup = next;
    update();
  }

  /** The span that the filter names, anchored on the oldest turn or agent, or routine row when that is older, for all time. */
  const span = (): Span => {
    const firstRoutine = Math.min(
      ...Object.values(routineRows).map((list) => list[0]?.at ?? Infinity),
    );
    const firstTurn = turns[0]?.at;
    const firstAgent = (json?.agents ?? []).reduce<number | undefined>(
      (min, a) =>
        a.createdAt !== null && (min === undefined || a.createdAt < min)
          ? a.createdAt
          : min,
      undefined,
    );
    return spanOf(
      filter,
      now,
      Math.min(
        firstTurn ?? firstAgent ?? now,
        firstRoutine,
        json?.summaries[0]?.at ?? now,
      ),
    );
  };

  /**
   * The address's query: the filter, and the agents' share and the open stats
   * unless they are the defaults. So a window that comes back to the page, as
   * after a look at an agent, shows it as it left it.
   */
  function query(): string {
    const params = new URLSearchParams(statsQuery(filter));
    if (share !== 10) params.set("agents", String(share));
    if ([...open].join() !== OPEN_AT_FIRST.join())
      params.set("open", [...open].join(","));
    if (toolsBy) params.set("toolsBy", toolsBy);
    if (commandsBy) params.set("commandsBy", commandsBy);
    if (cmdGroup !== "subcommand") params.set("cmdGroup", cmdGroup);
    return params.toString();
  }

  void load(true);
  void loadRoutines();

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): { snapshot(): SavedView; restored: Promise<void> } {
    root.classList.add("stats");
    root.innerHTML = MARKUP;
    bindReferences(root);
    showSavedMaxWidth(root, "overview");
    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const rows = find("rows");
    const chips = find("chips");
    const shareBox = find<HTMLInputElement>("share");
    const summaryJump = find<HTMLButtonElement>("summary-jump");
    const tip = tooltip(root);
    /** Ends the listeners of the charts that the last render drew: the stats' charts, and the agents' axis. */
    let drawn = new AbortController();
    let axis = new AbortController();
    signal.addEventListener("abort", () => {
      drawn.abort();
      axis.abort();
    });

    function render(part?: "agents"): void {
      const range = span();
      const shown = select(turns, filter, range);
      if (part !== "agents") {
        drawn.abort();
        drawn = new AbortController();
        renderChrome(shown);
        // The rows come with the turns and the routines, all at once: the
        // selection and the scroll then go back to the place where the window
        // left the page (keyboard.ts, updateSelection).
        if (!json || !routinesJson) return;
        renderLedger(range, shown);
        renderPrices(shown);
        renderWeek(shown);
        renderRoutines(range);
      }
      renderAgents(range, shown);
      const q = query();
      setAddress(root, `${address.pathname}${q ? `?${q}` : ""}`);
      updateSelection();
    }

    function renderChrome(shown: readonly StatTurn[]): void {
      const scan = json?.scan;
      find("subs").setAttribute("aria-pressed", String(filter.subs));
      find("scan").textContent = !json
        ? "loading"
        : scan?.running
          ? `reading ${scan.done} of ${scan.total} agents`
          : `${fmt.num(json.agents.length)} agents, ${fmt.num(turns.length)} turns`;
      const chip = (word: string, value: string, name: string, remove = true) =>
        `<span class="filter-chip"><button type="button" data-chip="${name}" aria-haspopup="menu" aria-expanded="false"><span class="word">${esc(word)}</span>${esc(value)}<span class="drop">▾</span></button>${remove ? `<button type="button" class="remove" data-remove="${name}" title="Remove this filter">×</button>` : ""}</span>`;
      chips.innerHTML =
        chip("range", spanLabel(filter), "range", filter.span !== null) +
        DIMENSION_IDS.map((id) => {
          const values = (filter.only[id] ?? []).map((v) => valueName(id, v));
          if (!values.length) return "";
          const text =
            values.length > 2
              ? `${values[0]} +${values.length - 1}`
              : values.join(", ");
          return chip(DIMENSIONS[id].label, text, id);
        }).join("") +
        `<span class="filter-chip add"><button type="button" data-chip="add" aria-haspopup="menu" aria-expanded="false">+ filter</button></span>`;
      const live = json ? aliveNow(selectAgents(json.agents, filter)) : null;
      find("lede").textContent =
        !json || !live
          ? "Loading the stats…"
          : `${fmt.num(live.alive)} ${live.alive === 1 ? "agent" : "agents"} alive now${live.alive ? ` (${fmt.num(live.working)} working)` : ""} · ${fmt.num(MEASURES.prompts.of(shown))} prompts to ${fmt.num(MEASURES.agents.of(shown))} agents, ${spanLabel(filter)}.${filter.span || filter.days ? " Change compares with the same span before." : ""}`;
      find("notice").textContent = notice || json?.summaryError || "";
    }

    /** A thin proportional bar of harness shares, with a tooltip listing each harness's value. */
    function byHarnessParts(
      groups: readonly { key: string; value: number }[],
      format: (n: number | null) => string,
    ): string {
      const title = esc(
        groups
          .map((g) => `${harnessName(g.key)} ${format(g.value)}`)
          .join(", "),
      );
      return `<span class="parts" title="${title}">${groups.map((g) => `<i style="--c:${harnessColor(g.key)};flex:${Math.max(g.value, 0)}"></i>`).join("")}</span>`;
    }

    /** A stat's cell "By harness": the shares as one thin bar, or each harness's value. */
    function byHarness(measure: Measure, shown: readonly StatTurn[]): string {
      const rows = measure.scope ? shown.filter(measure.scope) : shown;
      const by = groupBy(rows, (t) => t.harness);
      if (measure.adds) {
        return byHarnessParts(
          by.map((g) => ({ key: g.key, value: measure.of(g.turns) ?? 0 })),
          measure.format,
        );
      }
      const title = esc(
        by
          .map(
            (g) =>
              `${harnessName(g.key)} ${measure.format(measure.of(g.turns))}`,
          )
          .join(", "),
      );
      const short = (n: number | null) =>
        measure.format === fmt.span ? fmt.short(n) : measure.format(n);
      return `<span class="each" title="${title}">${by
        .slice(0, 3)
        .map(
          (g) =>
            `<span><i class="key" style="--c:${harnessColor(g.key)}"></i>${esc(short(measure.of(g.turns)))}</span>`,
        )
        .join("")}</span>`;
    }

    /** Formats a live count's breakdown: working/blocked/idle and harness counts. */
    function aliveNowNote(filteredAgents: readonly StatsAgentJson[]): string {
      const openAgents = filteredAgents.filter((a) => a.closedAt === null);
      if (!openAgents.length) return "none";
      const live = aliveNow(openAgents);
      const status = [
        `${fmt.num(live.working)} actively working`,
        ...(live.blocked ? [`${fmt.num(live.blocked)} blocked`] : []),
        `${fmt.num(live.idle)} idle`,
      ].join(", ");
      const by = new Map<string, number>();
      for (const a of openAgents)
        by.set(a.harness, (by.get(a.harness) ?? 0) + 1);
      const harnesses = [...by]
        .sort((a, b) => b[1] - a[1])
        .map(([h, n]) => `${harnessName(h)} ${fmt.num(n)}`)
        .join(", ");
      return `${status} · ${harnesses}`;
    }

    function statRowHtml(
      id: StatId,
      label: string,
      value: string,
      change: number | null,
      tone: string,
      sparkHtml: string,
      byHtml: string,
      second = "",
    ): string {
      const html = `<div class="stat" data-key="${id}" role="button" aria-expanded="${open.has(id)}"><span class="name"><span class="fold">${open.has(id) ? "▾" : "▸"}</span>${esc(label)}</span><span class="value">${esc(value)}${second && `<span class="second">${esc(second)}</span>`}</span><span class="change${tone}">${change === null ? "" : `${change > 0 ? "▲" : "▼"} ${fmt.pct(Math.abs(change))}`}</span><span class="over">${sparkHtml}</span><span class="by">${byHtml}</span></div>`;
      if (!open.has(id)) return html;
      if (id === "summaries")
        return `${html}<div class="detail" data-detail="summaries"></div>`;
      // A routine's stat splits by its own keys, of which a dimension filters.
      const splits = isRoutineMeasure(id)
        ? ROUTINE_MEASURES[id].splits
            .map((s) => {
              const { label, dimension } = splitOf(s);
              return `<div><h3>By ${label}</h3><div class="bars" data-split="${s}"${dimension ? ` data-dimension="${dimension}"` : ""}></div></div>`;
            })
            .join("")
        : `${id === "lost" ? `<div><h3>By cause</h3><div class="bars" data-causes></div></div>` : ""}${DIMENSION_IDS.map((d) => `<div><h3>By ${DIMENSIONS[d].label}</h3><div class="bars" data-dimension="${d}"></div></div>`).join("")}`;
      return (
        html +
        `<div class="detail" data-detail="${id}"><div class="legend"></div><div class="time"></div><div class="splits">${splits}</div></div>`
      );
    }

    /** A routine's name, with its machine when the routines are on more than one. */
    function routineName(key: string): string {
      const machines = new Set(routinesJson?.routines.map((r) => r.machine));
      return machines.size > 1 ? key : key.slice(key.indexOf("/") + 1);
    }
    const routineColor = (key: string) =>
      // The costliest routines keep the series colors, the rest is quiet.
      // lessismore: a chart's sixth routine, or one past the fifth costliest
      // of all time, is as grey as "other". Revisit when Robert runs more
      // than five routines.
      SERIES_COLORS[routineOrder.indexOf(key)] ?? "var(--other)";
    /** A value of a routine's split: its name in a legend, and its color. */
    function splitValue(
      by: SplitId,
      key: string,
    ): { label: string; color?: string } {
      if (key === OTHER) return { label: "other", color: "var(--other)" };
      if (by === "routine")
        return { label: routineName(key), color: routineColor(key) };
      if (by === "verdict")
        return {
          label: RUN_END_NAMES[key as RunEnd] ?? key,
          color: RUN_END_COLORS[key as RunEnd],
        };
      if (by === "kind")
        return {
          label: key,
          ...(CALL_COLORS[key] && { color: CALL_COLORS[key] }),
        };
      return { label: key };
    }

    /** The color of a change: worse or better, when it is large enough and the stat says which way is better. */
    const toneOf = (change: number | null, less: boolean | undefined) =>
      change === null || Math.abs(change) < 0.05 || less === undefined
        ? ""
        : change > 0 === less
          ? " worse"
          : " better";

    /** A routine's stat as a ledger row, its split by routine as its last cell. */
    function routineStatHtml(
      id: RoutineMeasureId,
      rows: RoutineRows,
      before: RoutineRows | null,
      range: Span,
    ): string {
      const m: RoutineMeasure = ROUTINE_MEASURES[id];
      const value = m.value(rows);
      const was = before ? m.value(before) : null;
      const change = value !== null && was ? (value - was) / was : null;
      const by = m.split(rows, "routine");
      const title = esc(
        by.map((g) => `${routineName(g.key)} ${m.format(g.value)}`).join(", "),
      );
      const byHtml = m.adds
        ? `<span class="parts" title="${title}">${by.map((g) => `<i style="--c:${routineColor(g.key)};flex:${Math.max(g.value ?? 0, 0)}"></i>`).join("")}</span>`
        : `<span class="each" title="${title}">${by
            .slice(0, 3)
            .map(
              (g) =>
                `<span><i class="key" style="--c:${routineColor(g.key)}"></i>${esc(m.format === fmt.span ? fmt.short(g.value) : m.format(g.value))}</span>`,
            )
            .join("")}</span>`;
      const share = failedShare(rows);
      const second =
        id === "routineFailed" && share !== null
          ? `${fmt.pct(share)} of runs`
          : "";
      return statRowHtml(
        id,
        m.label,
        m.format(value),
        change,
        toneOf(change, m.less),
        spark(m.over(rows, range, unitFor(range)), !m.adds),
        byHtml,
        second,
      );
    }

    function renderLedger(range: Span, shown: readonly StatTurn[]): void {
      if (!json) return;
      const unit = unitFor(range);
      const hasBefore = Boolean(filter.span || filter.days);
      const beforeRange: Span = [range[0] - (range[1] - range[0]), range[0]];
      // The same span right before, for the change. All time has none.
      const before = hasBefore ? select(turns, filter, beforeRange) : [];
      const rangeEnd = Math.min(range[1], now);
      const beforeEnd = Math.min(beforeRange[1], now);

      const filteredAgents = selectAgents(json.agents, filter);
      const live = aliveNow(filteredAgents);
      const aliveIvs = aliveIntervals(filteredAgents, now);
      const aliveSpan = intervalStats(aliveIvs, range[0], rangeEnd);
      const aliveBefore = hasBefore
        ? intervalStats(aliveIvs, beforeRange[0], beforeEnd).avg
        : null;
      const aliveOver = concurrencyOver(aliveIvs, range, unit, now);

      const workingIvs = workingIntervals(turns, filter, range, now);
      const workingSpan = intervalStats(workingIvs, range[0], rangeEnd);
      const workingBefore = hasBefore
        ? intervalStats(
            workingIntervals(turns, filter, beforeRange, now),
            beforeRange[0],
            beforeEnd,
          ).avg
        : null;
      const workingOver = concurrencyOver(workingIvs, range, unit, now);
      const ageSpan = agentAgeStats(filteredAgents, range[0], rangeEnd, now);
      const ageBefore = hasBefore
        ? agentAgeStats(filteredAgents, beforeRange[0], beforeEnd, now).median
        : null;
      const ageOver = agentAgeOver(filteredAgents, range, unit, now);
      const openAges = openAgentAgeStats(filteredAgents, now);
      const routinesNow = selectRoutineRows(routineRows, filter, range);
      const routinesAll = selectRoutineRows(routineRows, filter, null);
      const routinesBefore = hasBefore
        ? selectRoutineRows(routineRows, filter, beforeRange)
        : null;

      let html = "";
      for (const [title, ids] of LEDGER) {
        const note = SECTION_NOTES[title];
        html += `<h2 class="section">${esc(title)}${note ? ` <span class="what">${esc(note)}</span>` : ""}</h2>`;
        for (const id of ids) {
          if (id === "summaries") {
            const calls = selectSummaries(json.summaries, filter, range);
            const total = summaryTotals(calls);
            const was = hasBefore
              ? summaryTotals(
                  selectSummaries(json.summaries, filter, beforeRange),
                )
              : null;
            const change =
              was?.cost &&
              was.priced === was.calls &&
              total.cost !== null &&
              total.priced === total.calls
                ? (total.cost - was.cost) / was.cost
                : null;
            const over = perBucket(calls, buckets(range, unit)).map((b) =>
              total.priced ? summaryTotals(b).cost : b.length,
            );
            const tokens =
              total.calls === total.missing
                ? ""
                : ` · ${total.missing ? "≥" : ""}${fmt.num(total.tokens)} tokens`;
            const count = `${fmt.num(total.calls)} ${total.calls === 1 ? "call" : "calls"}`;
            summaryJump.hidden = false;
            summaryJump.textContent = `Dashboard summaries · ${count} · ${summaryCost(total)}`;
            html += statRowHtml(
              id,
              "Dashboard summaries",
              summaryCost(total),
              change,
              toneOf(change, true),
              spark(over, false),
              `<span class="each">Codex${tokens}</span>`,
              count,
            );
            continue;
          }
          if (isRoutineMeasure(id)) {
            html += routineStatHtml(id, routinesNow, routinesBefore, range);
            continue;
          }
          if (isRoutineFact(id)) {
            const fact = ROUTINE_FACTS[id];
            const [value, note] = fact.of(routinesNow, now, routinesAll);
            html += `<div class="fact" data-fact="${id}"><span class="name">${esc(fact.label)}</span><span class="value">${esc(value)}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          if (id === "aliveNow") {
            const note = aliveNowNote(filteredAgents);
            html += `<div class="fact" data-fact="aliveNow"><span class="name">Agents alive now</span><span class="value">${esc(fmt.num(live.alive))}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          if (id === "peakConcurrent") {
            const note = `peak ${fmt.num(workingSpan.peak)} actively working · ${fmt.num(aliveSpan.count)} ${aliveSpan.count === 1 ? "agent" : "agents"} existed in this span`;
            html += `<div class="fact" data-fact="peakConcurrent"><span class="name">Peak concurrent agents</span><span class="value">${esc(fmt.num(aliveSpan.peak))}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          if (id === "openAge") {
            const note =
              openAges.count === 0 || !openAges.oldest
                ? "none"
                : openAges.count === 1
                  ? `${openAges.oldest.agent.name}, ${openAges.oldest.agent.project}`
                  : `oldest ${fmt.span(openAges.oldest.age)} (${openAges.oldest.agent.name}, ${openAges.oldest.agent.project}) · p90 ${fmt.span(openAges.p90)}`;
            html += `<div class="fact" data-fact="openAge"><span class="name">Age of open agents</span><span class="value">${esc(fmt.span(openAges.median))}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          if (id === "longestLived") {
            const top = ageSpan.oldest;
            let note = "";
            if (top) {
              const a = top.agent;
              const state =
                a.closedAt === null || a.closedAt > rangeEnd
                  ? "open"
                  : "closed";
              const started =
                a.createdAt !== null
                  ? `started ${fmt.time(a.createdAt)} (${state})`
                  : state;
              const p90 =
                ageSpan.count > 1 && ageSpan.p90 !== null
                  ? ` · p90 ${fmt.span(ageSpan.p90)}`
                  : "";
              note = `${a.name}, ${a.project}, ${started}${p90}`;
            }
            html += `<div class="fact" data-fact="longestLived"><span class="name">Longest-lived agent</span><span class="value">${esc(fmt.span(top?.age ?? null))}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          if (id === "agentAge") {
            const value = ageSpan.median;
            const change =
              value !== null && ageBefore
                ? (value - ageBefore) / ageBefore
                : null;
            const by = agentAgeByDimension(
              json.agents,
              filter,
              range,
              now,
              "harness",
            );
            const title = esc(
              by
                .map((g) => `${harnessName(g.key)} ${fmt.span(g.value)}`)
                .join(", "),
            );
            const byHtml = `<span class="each" title="${title}">${by
              .slice(0, 3)
              .map(
                (g) =>
                  `<span><i class="key" style="--c:${harnessColor(g.key)}"></i>${esc(fmt.short(g.value))}</span>`,
              )
              .join("")}</span>`;
            html += statRowHtml(
              "agentAge",
              "Median agent age",
              fmt.span(value),
              change,
              "",
              spark(ageOver.median, true),
              byHtml,
            );
            continue;
          }
          if (id === "alive") {
            const value = aliveSpan.avg;
            const change =
              value !== null && aliveBefore
                ? (value - aliveBefore) / aliveBefore
                : null;
            html += statRowHtml(
              "alive",
              "Agents alive",
              fmt.avg(value),
              change,
              "",
              spark(aliveOver.avg, true, "var(--mark)", {
                values: workingOver.avg,
                color: "var(--working)",
              }),
              byHarnessParts(
                aliveByDimension(json.agents, filter, range, now, "harness"),
                fmt.avg,
              ),
            );
            continue;
          }
          if (id === "working") {
            const value = workingSpan.avg;
            const change =
              value !== null && workingBefore
                ? (value - workingBefore) / workingBefore
                : null;
            html += statRowHtml(
              "working",
              "Agents actively working",
              fmt.avg(value),
              change,
              "",
              spark(workingOver.avg, false, "var(--working)"),
              byHarnessParts(
                workingByDimension(turns, filter, range, now, "harness"),
                fmt.avg,
              ),
            );
            continue;
          }
          if (id === "tools" || id === "commands") {
            const isCommands = id === "commands";
            const bd = isCommands
              ? commandBreakdown(shown, null, cmdGroup, 6)
              : toolBreakdown(shown, null, 6);
            const first = bd.tools[0];
            const value = first ? first.tool : "–";
            const second = first ? `${fmt.num(first.total)} calls` : "";
            const note = bd.tools
              .slice(1, 6)
              .map((t) => `${t.tool} ${fmt.num(t.total)}`)
              .join("   ");
            const label = isCommands
              ? "Most used shell command"
              : "Most used tool";
            const byAttr = isCommands ? "data-commands-by" : "data-tools-by";
            const activeDim = isCommands ? commandsBy : toolsBy;
            const groupControl = isCommands
              ? `<span class="tools-by" role="group" aria-label="Group commands by"><span class="label">Group</span><button type="button" class="seg" data-cmd-group="subcommand" aria-pressed="${cmdGroup === "subcommand"}">subcommands</button><button type="button" class="seg" data-cmd-group="program" aria-pressed="${cmdGroup === "program"}">programs</button></span>`
              : "";
            html += `<div class="stat fact-stat" data-key="${id}" role="button" aria-expanded="${open.has(id)}"><span class="name"><span class="fold">${open.has(id) ? "▾" : "▸"}</span>${label}</span><span class="value" title="${esc(value)}">${esc(value)}${second && `<span class="second">${esc(second)}</span>`}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            if (open.has(id)) {
              html += `<div class="detail tools-detail" data-detail="${id}"><div class="tools-head"><span class="what"></span><span class="tools-controls">${groupControl}<span class="tools-by" role="group" aria-label="Break down ${isCommands ? "shell commands" : "tools"} by"><span class="label">Break down by</span><button type="button" class="seg" ${byAttr}="" aria-pressed="${activeDim === null}">total</button>${DIMENSION_IDS.map((d) => `<button type="button" class="seg" ${byAttr}="${d}" aria-pressed="${activeDim === d}">${esc(DIMENSIONS[d].label)}</button>`).join("")}</span></span></div><div class="legend"></div><div class="tool-bars"></div><div class="splits">${DIMENSION_IDS.map((d) => `<div><h3>By ${DIMENSIONS[d].label}</h3><div class="bars" data-dimension="${d}"></div></div>`).join("")}</div></div>`;
            }
            continue;
          }
          if (!isMeasure(id)) {
            const fact: Fact = FACTS[id];
            const [value, note] = fact.of(shown);
            html += `<div class="fact"><span class="name">${esc(fact.label)}</span><span class="value">${esc(value)}</span><span class="note" title="${esc(note)}">${esc(note)}</span></div>`;
            continue;
          }
          const measure: Measure = MEASURES[id];
          const value = measure.of(shown);
          const was = measure.of(before);
          const change = value !== null && was ? (value - was) / was : null;
          const tone = toneOf(change, measure.less);
          const over = series(shown, range, unit, id).groups[0]?.values ?? [];
          // The hit rate names what was possible, as a dashed line too, and
          // the misses their count (cache.ts).
          const possible =
            id === "cache"
              ? series(shown, range, unit, "possible").groups[0]?.values
              : undefined;
          let second = "";
          if (id === "cache")
            second = `of ${MEASURES.possible.format(MEASURES.possible.of(shown))} possible`;
          if (id === "lost") {
            const misses = missesOf(shown);
            second = `${fmt.num(misses)} ${misses === 1 ? "miss" : "misses"}`;
          }
          html += statRowHtml(
            id,
            measure.label,
            measure.format(value),
            change,
            tone,
            spark(
              over,
              !measure.adds,
              id === "lost" ? CAUSE_COLORS.pause : undefined,
              possible && {
                values: possible,
                color: "var(--mark)",
                dash: true,
              },
            ),
            byHarness(measure, shown),
            second,
          );
        }
        // The models without a price close the turns' sections, and the routines' own.
        const unpriced =
          title === "Tools"
            ? json.unpriced
            : title === "Routines"
              ? unpricedCalls(routinesNow)
              : [];
        if (unpriced.length)
          html += `<div class="fact"><span class="name">Models without a price</span><span class="value">${unpriced.length}</span><span class="note" title="${esc(unpriced.join(", "))}">${esc(unpriced.join(", "))}. ${title === "Tools" ? "Fetch prices, under Prices, gets a list." : "Their calls' dollars are unknown: the machine's quota snapshot has no price for them."}</span></div>`;
      }
      rows.innerHTML = html;
      for (const detail of rows.querySelectorAll<HTMLElement>("[data-detail]"))
        drawDetail(detail, range, shown, aliveOver, workingOver, ageOver);
    }

    /** Draws an open stat: its chart over time, and its split by each dimension. */
    function drawDetail(
      detail: HTMLElement,
      range: Span,
      shown: readonly StatTurn[],
      aliveOver: ReturnType<typeof concurrencyOver>,
      workingOver: ReturnType<typeof concurrencyOver>,
      ageOver: ReturnType<typeof agentAgeOver>,
    ): void {
      if (!json) return;
      const id = detail.dataset.detail as StatId;
      const unit = unitFor(range);
      const legend = detail.querySelector(".legend") as HTMLElement;
      const chartBox = detail.querySelector(".time") as HTMLElement;
      const onBrush = (from: number, to: number) =>
        setFilter({ ...filter, span: [from, to] });

      if (id === "summaries") {
        drawSummaries(
          detail,
          selectSummaries(json.summaries, filter, range),
          range,
          json.summaries[0]?.at,
          tip,
          onBrush,
          drawn.signal,
        );
        return;
      }

      if (isRoutineMeasure(id)) {
        const m: RoutineMeasure = ROUTINE_MEASURES[id];
        const shownRows = selectRoutineRows(routineRows, filter, range);
        const { buckets: all, groups } = m.series(
          shownRows,
          range,
          unit,
          m.stack,
        );
        const marks: ChartGroup[] = groups.map((g) => {
          const { label, color } = splitValue(m.stack, g.key);
          return { label, color: color ?? "var(--mark)", values: g.values };
        });
        const how = splitOf(m.stack).label;
        legend.innerHTML = `${marks.map((g) => `<span><i class="key${m.adds ? "" : " stroke"}" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">${esc(m.label)} per ${unit}, by ${how}. Drag over the chart to pick a span.</span>`;
        timeChart(
          chartBox,
          all,
          marks,
          {
            format: m.format,
            height: 170,
            lines: !m.adds,
            name: `${m.label} per ${unit}, by ${how}`,
            tip,
            onBrush,
          },
          drawn.signal,
        );
        for (const box of detail.querySelectorAll<HTMLElement>(
          "[data-split]",
        )) {
          const by = box.dataset.split as SplitId;
          const { dimension } = splitOf(by);
          // A dimension's split shows what the other filters leave, so its own filter can widen again.
          const pool = dimension
            ? selectRoutineRows(routineRows, filter, range, dimension)
            : shownRows;
          const only = dimension ? (filter.only[dimension] ?? []) : [];
          box.innerHTML = barsHtml(
            m
              .split(pool, by)
              .slice(0, 6)
              .map((g) => {
                const { label, color } = splitValue(by, g.key);
                return {
                  key: g.key,
                  label,
                  value: g.value,
                  off: only.length > 0 && !only.includes(g.key),
                  ...(color && { color }),
                };
              }),
            m.format,
          );
        }
        return;
      }

      if (id === "alive") {
        const marks = [
          {
            label: "Alive",
            color: "var(--mark)",
            values: aliveOver.avg,
            area: true,
          },
          {
            label: "Actively working",
            color: "var(--working)",
            values: workingOver.avg,
            area: true,
          },
        ];
        legend.innerHTML = `${marks.map((g) => `<span><i class="key stroke" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">Average concurrent agents per ${unit}. Drag over the chart to pick a span.</span>`;
        timeChart(
          chartBox,
          aliveOver.buckets,
          marks,
          {
            format: fmt.avg,
            height: 170,
            lines: true,
            name: `Agents alive and actively working per ${unit}`,
            tip,
            tipRows: (i): TipRow[] => {
              const a = aliveOver.avg[i];
              const w = workingOver.avg[i];
              if (a === null && w === null) return [];
              const list: TipRow[] = [
                {
                  name: "Alive",
                  value: `${fmt.avg(a ?? 0)} (peak ${fmt.num(aliveOver.peak[i] ?? 0)})`,
                  color: "var(--mark)",
                },
                {
                  name: "Actively working",
                  value: `${fmt.avg(w ?? 0)} (peak ${fmt.num(workingOver.peak[i] ?? 0)})`,
                  color: "var(--working)",
                },
              ];
              if (a && a > 0) {
                list.push({
                  name: "Working share",
                  value: fmt.pct(Math.min(1, (w ?? 0) / a)),
                });
              }
              return list;
            },
            onBrush,
          },
          drawn.signal,
        );
        for (const box of detail.querySelectorAll<HTMLElement>(
          "[data-dimension]",
        )) {
          const dimension = box.dataset.dimension as Dimension;
          const only = filter.only[dimension] ?? [];
          const by = aliveByDimension(
            json.agents,
            filter,
            range,
            now,
            dimension,
          );
          box.innerHTML = barsHtml(
            by.slice(0, 6).map((g) => ({
              key: g.key,
              label: valueName(dimension, g.key),
              value: g.value,
              off: only.length > 0 && !only.includes(g.key),
              ...(dimension === "harness" && { color: harnessColor(g.key) }),
            })),
            fmt.avg,
          );
        }
        return;
      }

      if (id === "working") {
        const {
          buckets: all,
          groups,
          peaks,
        } = workingSeries(turns, filter, range, unit, now, "harness");
        const marks = groups.map((g) => ({
          label: g.key === OTHER ? "other" : harnessName(g.key),
          color: g.key === OTHER ? "var(--other)" : harnessColor(g.key),
          values: g.values,
        }));
        legend.innerHTML = `${marks.map((g) => `<span><i class="key" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">Average concurrent working agents per ${unit}. Drag over the chart to pick a span.</span>`;
        timeChart(
          chartBox,
          all,
          marks,
          {
            format: fmt.avg,
            height: 170,
            lines: false,
            name: `Agents actively working per ${unit}, by harness`,
            tip,
            tipRows: (i): TipRow[] => {
              const list: TipRow[] = marks
                .filter((g) => (g.values[i] ?? 0) > 0)
                .map((g) => ({
                  name: g.label,
                  value: fmt.avg(g.values[i] ?? null),
                  ...(marks.length > 1 && { color: g.color }),
                }));
              const total = workingOver.avg[i];
              if (
                total !== null &&
                total !== undefined &&
                (total > 0 || list.length)
              ) {
                list.push({
                  name: "total",
                  value: `${fmt.avg(total)} (peak ${fmt.num(peaks[i] ?? 0)})`,
                });
              }
              return list;
            },
            onBrush,
          },
          drawn.signal,
        );
        for (const box of detail.querySelectorAll<HTMLElement>(
          "[data-dimension]",
        )) {
          const dimension = box.dataset.dimension as Dimension;
          const only = filter.only[dimension] ?? [];
          const by = workingByDimension(turns, filter, range, now, dimension);
          box.innerHTML = barsHtml(
            by.slice(0, 6).map((g) => ({
              key: g.key,
              label: valueName(dimension, g.key),
              value: g.value,
              off: only.length > 0 && !only.includes(g.key),
              ...(dimension === "harness" && { color: harnessColor(g.key) }),
            })),
            fmt.avg,
          );
        }
        return;
      }

      if (id === "agentAge") {
        const { buckets: all, groups } = agentAgeSeries(
          json.agents,
          filter,
          range,
          unit,
          now,
          "harness",
        );
        const marks = groups.map((g) => ({
          label: g.key === OTHER ? "other" : harnessName(g.key),
          color: g.key === OTHER ? "var(--other)" : harnessColor(g.key),
          values: g.values,
        }));
        legend.innerHTML = `${marks.map((g) => `<span><i class="key stroke" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">Median agent age per ${unit}. Drag over the chart to pick a span.</span>`;
        timeChart(
          chartBox,
          all,
          marks,
          {
            format: fmt.span,
            height: 170,
            lines: true,
            name: `Median agent age per ${unit}, by harness`,
            tip,
            tipRows: (i): TipRow[] => {
              const list: TipRow[] = marks
                .filter(
                  (g) => g.values[i] !== null && g.values[i] !== undefined,
                )
                .map((g) => ({
                  name: g.label,
                  value: fmt.span(g.values[i] ?? null),
                  ...(marks.length > 1 && { color: g.color }),
                }));
              const med = ageOver.median[i];
              const p90 = ageOver.p90[i];
              if (med !== null && med !== undefined) {
                if (marks.length > 1)
                  list.push({ name: "All agents", value: fmt.span(med) });
                if (p90 !== null && p90 !== undefined)
                  list.push({ name: "90th percentile", value: fmt.span(p90) });
              }
              return list;
            },
            onBrush,
          },
          drawn.signal,
        );
        for (const box of detail.querySelectorAll<HTMLElement>(
          "[data-dimension]",
        )) {
          const dimension = box.dataset.dimension as Dimension;
          const only = filter.only[dimension] ?? [];
          const by = agentAgeByDimension(
            json.agents,
            filter,
            range,
            now,
            dimension,
          );
          box.innerHTML = barsHtml(
            by.slice(0, 6).map((g) => ({
              key: g.key,
              label: valueName(dimension, g.key),
              value: g.value,
              off: only.length > 0 && !only.includes(g.key),
              ...(dimension === "harness" && { color: harnessColor(g.key) }),
            })),
            fmt.span,
          );
        }
        return;
      }

      if (id === "tools") {
        drawRankedBreakdown(
          detail,
          toolsBy,
          toolBreakdown(shown, toolsBy, 30, 5),
          (dimension) =>
            topToolsByDimension(turns, filter, range, dimension, 5),
          "tool",
          "tools",
          "No tool calls in this span.",
        );
        return;
      }

      if (id === "commands") {
        drawRankedBreakdown(
          detail,
          commandsBy,
          commandBreakdown(shown, commandsBy, cmdGroup, 30, 5),
          (dimension) =>
            topCommandsByDimension(
              turns,
              filter,
              range,
              dimension,
              cmdGroup,
              5,
            ),
          "command",
          "commands",
          "No shell commands in this span.",
          "Extracted from Bash, shell, run_command, bash, run_terminal_command, !, and legacy Codex exec calls.",
        );
        return;
      }

      const measure: Measure = MEASURES[id];
      if (id === "lost") {
        drawLost(detail, legend, chartBox, range, shown, onBrush);
      } else {
        const { buckets: all, groups } = series(
          shown,
          range,
          unit,
          id,
          "harness",
        );
        const marks: ChartGroup[] = groups.map((g) => ({
          label: g.key === OTHER ? "other" : harnessName(g.key),
          color: g.key === OTHER ? "var(--other)" : harnessColor(g.key),
          values: g.values,
        }));
        if (id === "cache")
          marks.push({
            label: "possible",
            color: "var(--mark)",
            values:
              series(shown, range, unit, "possible").groups[0]?.values ?? [],
            dash: true,
          });
        legend.innerHTML = `${marks.map((g) => `<span><i class="key${measure.adds ? "" : " stroke"}${g.dash ? " dash" : ""}" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">${esc(measure.label)} per ${unit}. Drag over the chart to pick a span.</span>`;
        timeChart(
          chartBox,
          all,
          marks,
          {
            format: measure.format,
            height: 170,
            lines: !measure.adds,
            name: `${measure.label} per ${unit}, by harness`,
            tip,
            onBrush,
          },
          drawn.signal,
        );
      }
      for (const box of detail.querySelectorAll<HTMLElement>(
        "[data-dimension]",
      )) {
        const dimension = box.dataset.dimension as Dimension;
        const only = filter.only[dimension] ?? [];
        // The chart of a dimension shows what the other filters leave, so its own filter can widen again.
        const pool = select(turns, filter, range, dimension);
        const scoped = measure.scope ? pool.filter(measure.scope) : pool;
        const by = groupBy(scoped, DIMENSIONS[dimension].of);
        if (measure.scope) {
          by.sort(
            (a, b) => (measure.of(b.turns) ?? 0) - (measure.of(a.turns) ?? 0),
          );
        }
        box.innerHTML = barsHtml(
          by.slice(0, 6).map((g) => ({
            key: g.key,
            label: valueName(dimension, g.key),
            value: measure.of(g.turns),
            off: only.length > 0 && !only.includes(g.key),
            ...(dimension === "harness" && { color: harnessColor(g.key) }),
          })),
          measure.format,
        );
      }
    }

    /**
     * Draws the chart of "Lost to cache misses": the dollars per bucket in
     * stacked columns by cause, with a mark where the 1-hour cache began, and
     * the split by cause.
     */
    function drawLost(
      detail: HTMLElement,
      legend: HTMLElement,
      chartBox: HTMLElement,
      range: Span,
      shown: readonly StatTurn[],
      onBrush: (from: number, to: number) => void,
    ): void {
      const unit = unitFor(range);
      const all = buckets(range, unit);
      const per = perBucket(shown, all);
      const marks = CAUSES.map((cause) => ({
        label: CAUSE_NAMES[cause],
        color: CAUSE_COLORS[cause],
        values: per.map((x) => lostOf(x, cause)),
      }));
      legend.innerHTML = `${marks.map((g) => `<span><i class="key" style="--c:${g.color}"></i>${esc(g.label)}</span>`).join("")}<span class="what">Dollars lost to cache misses per ${unit}, by cause. Drag over the chart to pick a span.</span>`;
      const each = (turns: readonly StatTurn[], cause: Cause) =>
        `${fmt.num(missesOf(turns, cause))} × ${fmt.usd(lostOf(turns, cause))}`;
      timeChart(
        chartBox,
        all,
        marks,
        {
          format: fmt.usd,
          height: 170,
          name: `Dollars lost to cache misses per ${unit}, by cause`,
          tip,
          tipRows: (i): TipRow[] => {
            const turns = per[i] ?? [];
            return CAUSES.filter((cause) => missesOf(turns, cause) > 0).map(
              (cause) => ({
                name: CAUSE_NAMES[cause],
                value: each(turns, cause),
                color: CAUSE_COLORS[cause],
              }),
            );
          },
          marker: HOUR_CACHE,
          onBrush,
        },
        drawn.signal,
      );
      const box = detail.querySelector("[data-causes]");
      if (!box) return;
      const max = Math.max(...CAUSES.map((c) => lostOf(shown, c)), 1e-9);
      box.innerHTML = CAUSES.filter((c) => missesOf(shown, c) > 0)
        .map(
          (c) =>
            `<div class="bar-row"><span class="name">${esc(c === "branch" ? "branch start" : c)}</span><span class="track"><i style="width:${((lostOf(shown, c) / max) * 100).toFixed(1)}%;--c:${CAUSE_COLORS[c]}"></i></span><span class="val">${esc(each(shown, c))}</span></div>`,
        )
        .join("");
    }

    /** Draws an expanded ranked breakdown ("Most used tool" or "Most used shell command"). */
    function drawRankedBreakdown(
      detail: HTMLElement,
      dim: Dimension | null,
      bd: ToolBreakdown,
      byDimension: (dimension: Dimension) => DimensionTopTools[],
      singular: string,
      plural: string,
      emptyText: string,
      summaryTitle?: string,
    ): void {
      const what = detail.querySelector(".tools-head .what") as HTMLElement;
      what.textContent =
        bd.totalCalls === 0
          ? emptyText
          : bd.totalTools > bd.tools.length
            ? `Top ${bd.tools.length} of ${fmt.num(bd.totalTools)} ${plural} · ${fmt.num(bd.totalCalls)} calls`
            : `${fmt.num(bd.totalTools)} ${bd.totalTools === 1 ? singular : plural} · ${fmt.num(bd.totalCalls)} calls`;
      if (summaryTitle) what.title = summaryTitle;

      const legend = detail.querySelector(".legend") as HTMLElement;
      const groupColors = new Map<string, string>();
      if (dim && bd.groups.length > 0) {
        const only = filter.only[dim] ?? [];
        bd.groups.forEach((g, i) => {
          groupColors.set(g, groupColor(dim, g, i));
        });
        legend.hidden = false;
        legend.dataset.dimension = dim;
        legend.innerHTML =
          bd.groups
            .map((g) => {
              const color = groupColors.get(g) ?? "var(--other)";
              if (g === OTHER)
                return `<span><i class="key" style="--c:${color}"></i>other</span>`;
              const off = only.length > 0 && !only.includes(g);
              return `<button type="button" class="legend-pick${off ? " off" : ""}" data-pick="${esc(g)}" aria-pressed="${!off}"><i class="key" style="--c:${color}"></i>${esc(valueName(dim, g))}</button>`;
            })
            .join("") +
          `<span class="what">Hover a bar for the split. Click a group to filter.</span>`;
      } else {
        legend.hidden = true;
        delete legend.dataset.dimension;
        legend.innerHTML = "";
      }

      const list = detail.querySelector(".tool-bars") as HTMLElement;
      if (bd.tools.length === 0) {
        list.innerHTML = "";
      } else {
        const max = Math.max(...bd.tools.map((t) => t.total), 1);
        list.innerHTML = bd.tools
          .map((t, i) => {
            const width = ((t.total / max) * 100).toFixed(1);
            const share =
              bd.totalCalls > 0 ? fmt.pct(t.total / bd.totalCalls) : "";
            const stack =
              dim && t.by.length > 0
                ? t.by
                    .map(
                      (s) =>
                        `<i style="flex:${s.count};--c:${groupColors.get(s.key) ?? "var(--other)"}"></i>`,
                    )
                    .join("")
                : `<i style="flex:1;--c:var(--mark)"></i>`;
            return `<div class="bar-row tool-row" data-tool-index="${i}"><span class="rank">${i + 1}</span><span class="name" title="${esc(t.tool)}">${esc(t.tool)}</span><span class="track"><span class="stack" style="width:${width}%">${stack}</span></span><span class="val">${esc(fmt.num(t.total))}${share ? ` <span class="pct">${esc(share)}</span>` : ""}</span></div>`;
          })
          .join("");
        list.addEventListener(
          "pointermove",
          (event) => {
            const row = (event.target as Element).closest<HTMLElement>(
              ".tool-row",
            );
            const idx = row ? Number(row.dataset.toolIndex) : -1;
            const tool = bd.tools[idx];
            if (!tool) return tip.hide();
            const tipRows: TipRow[] =
              dim && tool.by.length > 0
                ? [
                    ...tool.by.map((s) => ({
                      name: s.key === OTHER ? "other" : valueName(dim, s.key),
                      value: `${fmt.num(s.count)} (${fmt.pct(s.count / tool.total)})`,
                      color: groupColors.get(s.key),
                    })),
                    {
                      name: "total",
                      value: `${fmt.num(tool.total)} (${fmt.pct(tool.total / bd.totalCalls)} of all calls)`,
                    },
                  ]
                : [
                    { name: "calls", value: fmt.num(tool.total) },
                    {
                      name: "share",
                      value: fmt.pct(tool.total / bd.totalCalls),
                    },
                  ];
            tip.show(event, tool.tool, tipRows);
          },
          { signal: drawn.signal },
        );
        list.addEventListener("pointerleave", () => tip.hide(), {
          signal: drawn.signal,
        });
      }

      for (const box of detail.querySelectorAll<HTMLElement>(
        ".splits [data-dimension]",
      )) {
        const dimension = box.dataset.dimension as Dimension;
        const only = filter.only[dimension] ?? [];
        const by = byDimension(dimension);
        const rows = by.slice(0, 6);
        const max = Math.max(...rows.map((g) => g.calls), 1);
        box.innerHTML = rows
          .map((g) => {
            const off = only.length > 0 && !only.includes(g.key);
            const label = valueName(dimension, g.key);
            const top = g.top[0];
            const valText = top ? `${top.tool} ${fmt.num(top.count)}` : "0";
            const summary = g.top.length
              ? `${label} — ${fmt.num(g.calls)} calls: ${g.top.map((t) => `${t.tool} ${fmt.num(t.count)}`).join(", ")}`
              : `${label} — 0 calls`;
            const color =
              dimension === "harness" ? `;--c:${harnessColor(g.key)}` : "";
            return `<button type="button" class="bar-row${off ? " off" : ""}" data-pick="${esc(g.key)}" aria-pressed="${!off}" title="${esc(summary)}"><span class="name">${esc(label)}</span><span class="track"><i style="width:${((g.calls / max) * 100).toFixed(1)}%${color}"></i></span><span class="val tool-top">${esc(valText)}</span></button>`;
          })
          .join("");
      }
    }

    /** The price of each model of the turns, where it is from, and what the model's turns cost. */
    function renderPrices(shown: readonly StatTurn[]): void {
      const prices = json?.prices;
      const button = find<HTMLButtonElement>("fetch-prices");
      button.disabled = fetching;
      button.textContent = fetching ? "Fetching…" : "Fetch prices";
      find("prices-note").textContent = !prices
        ? ""
        : prices.fetchedAt === null
          ? "in dollars per million tokens. No price list yet: Fetch prices gets one."
          : `in dollars per million tokens, from ${new URL(prices.source ?? "").hostname}'s list of ${fmt.time(prices.fetchedAt)}. Your own in config.yaml win.`;
      const money = (n: number) => String(Math.round(n * 1e4) / 1e4);
      find("prices").innerHTML = groupBy(shown, (t) => t.model)
        .map((g) => ({ ...g, tokens: MEASURES.tokens.of(g.turns) }))
        .sort((a, b) => b.tokens - a.tokens)
        .map(({ key, turns, tokens }) => {
          const price = prices?.of[key];
          // The cost that a harness counted itself wins over a price.
          const from = prices?.counted.includes(key)
            ? "the harness's own cost"
            : (price?.from ??
              (key === "unknown"
                ? "the transcript names no model"
                : "no price"));
          const cells = price
            ? [
                price.input,
                price.cacheRead,
                price.cacheWrite,
                price.output,
              ].map(money)
            : ["–", "–", "–", "–"];
          const priced = price || prices?.counted.includes(key);
          return `<div class="price${priced ? "" : " none"}"><span class="model" title="${esc(key)}">${esc(key)}</span><span class="n">${cells[0]}</span><span class="n cache">${cells[1]}</span><span class="n cache">${cells[2]}</span><span class="n">${cells[3]}</span><span class="from" title="${esc(from)}">${esc(from)}</span><span class="n">${esc(fmt.num(tokens))}</span><span class="n">${priced ? esc(MEASURES.cost.format(MEASURES.cost.of(turns))) : "–"}</span></div>`;
        })
        .join("");
    }

    function renderWeek(shown: readonly StatTurn[]): void {
      const cells = week(shown);
      const max = Math.max(...cells.flat(), 1);
      find("week-note").textContent =
        `prompts by weekday and hour, ${spanLabel(filter)}. The darkest cell holds ${fmt.num(max)}.`;
      let html = `<span></span>${Array.from({ length: 24 }, (_, h) => `<span class="hour">${h % 3 ? "" : String(h).padStart(2, "0")}</span>`).join("")}`;
      cells.forEach((row, day) => {
        html += `<span class="day">${weekdayName(day)}</span>${row
          .map(
            (n, hour) =>
              // One hue, from the surface to the mark: an empty cell keeps a trace of it.
              `<i data-day="${day}" data-hour="${hour}" data-n="${n}" style="--share:${n ? Math.round(14 + (n / max) * 86) : 0}%"></i>`,
          )
          .join("")}`;
      });
      find("week").innerHTML = html;
    }

    /** The routines of the span, the costliest first, each a link to its page. */
    function renderRoutines(range: Span): void {
      const lines = routineLines(
        routinesJson?.routines ?? [],
        selectRoutineRows(routineRows, filter, range),
        selectRoutineRows(routineRows, filter, null),
        filter,
      );
      find("routines-note").textContent =
        routinesError ||
        (lines.length
          ? `${spanLabel(filter)}, the costliest first. A bar splits the runs by how they ended.`
          : "none");
      find("routine-lines").innerHTML = lines
        .map((r) => {
          // A removed routine has no page.
          const page = r.state === "removed" ? "" : routineAddress(r);
          const ends = r.ends
            .map((e) => `${e.n} ${RUN_END_NAMES[e.end] ?? e.end}`)
            .join(", ");
          const bar = `<span class="parts" title="${esc(ends)}">${r.ends.map((e) => `<i style="--c:${RUN_END_COLORS[e.end]};flex:${e.n}"></i>`).join("")}</span>`;
          return `<div class="routine-line" data-key="routine:${esc(r.key)}" data-page="${esc(page)}"><span class="who" title="${esc(`${r.name} on ${r.machine}`)}"><i class="key" style="--c:${routineColor(r.key)}"></i>${page ? `<a href="${esc(page)}">${esc(r.name)}</a>` : `<span class="closed-sub">${esc(r.name)}</span>`}<span class="machine">${esc(r.machine)}</span></span><span class="state">${esc(r.state)}</span><span class="runs"><span class="n">${fmt.num(r.runs)}</span>${bar}</span><span class="n checks">${fmt.num(r.failedChecks)}</span><span class="n events">${fmt.num(r.found)}</span><span class="n">${esc(fmt.usd(r.cost))}</span><span class="n total">${esc(fmt.usd(r.total))}</span><span class="n per">${esc(fmt.usd(r.perRun))}</span><span class="n last">${r.lastRun === null ? "–" : esc(fmt.time(r.lastRun))}</span></div>`;
        })
        .join("");
    }

    function renderAgents(range: Span, shown: readonly StatTurn[]): void {
      const all = agentsOf(shown);
      const count = Math.max(
        Math.min(1, all.length),
        Math.ceil((all.length * share) / 100),
      );
      shareBox.value = String(share);
      find("share-value").textContent = `${share}%`;
      find("agents-note").textContent = all.length
        ? `the ${count} of ${fmt.num(all.length)} that worked the longest. A bar is a turn.`
        : "none";
      // The axis and the turns' bars sit on the buckets' scale.
      axis.abort();
      axis = new AbortController();
      const ticks = buckets(range, unitFor(range));
      const from = ticks[0]?.from ?? range[0];
      const length = (ticks.at(-1)?.to ?? range[1]) - from || 1;
      timeChart(
        find("axis"),
        ticks,
        [],
        { format: fmt.num, height: 20, axis: false, name: "The time axis" },
        axis.signal,
      );
      find("agents").innerHTML = all
        .slice(0, count)
        .map(({ agent, turns, worked }) => {
          const bars = turns
            .map((t) => {
              const x = ((t.at - from) / length) * 1000;
              const w = Math.max(1.5, ((t.took * 1000) / length) * 1000);
              return `<rect x="${x.toFixed(1)}" y="6" width="${w.toFixed(1)}" height="12" rx="1.5" fill="${harnessColor(t.harness)}"/>`;
            })
            .join("");
          const harness = turns.at(-1)?.harness ?? "";
          const life = agentAgeInSpan(
            agent,
            range[0],
            Math.min(range[1], now),
            now,
          );
          const lifeText = life !== null ? `, age ${fmt.span(life)}` : "";
          return `<div class="agent-row" data-key="agent:${esc(agent.id)}" data-page="${esc(agent.page)}"><span class="who" title="${esc(`${agent.name}, ${agent.project}, ${agent.machine}: ${turns.length} turns in ${fmt.span(worked)}${lifeText}`)}"><i class="key" style="--c:${harnessColor(harness)}"></i>${agent.page ? `<a href="${esc(agent.page)}">${esc(agent.name)}</a>` : `<span class="closed-sub">${esc(agent.name)}</span>`}<span class="project">${esc(agent.kind === "worker" ? `sub-agent, ${agent.project}` : agent.project)}</span><span class="worked">${esc(fmt.short(worked))}</span></span><svg viewBox="0 0 1000 24" preserveAspectRatio="none" aria-hidden="true">${bars}</svg></div>`;
        })
        .join("");
    }

    // -----------------------------------------------------------------------
    // Controls

    /** Reads the transcripts and the routines again, and says so, since the numbers may stay as they are. */
    function reload(): void {
      echo("Reading the transcripts…", true, signal);
      void loadRoutines();
      void load(true, (error) =>
        echo(
          error ||
            `Read the transcripts of ${fmt.num(json?.scan.total ?? 0)} agents`,
          false,
          signal,
        ),
      );
    }

    /** A menu under one of the chip line's buttons. */
    function menuAt(name: string, items: MenuItem[]): void {
      const at = chips.querySelector<HTMLElement>(`[data-chip="${name}"]`);
      if (!at) return;
      if (menuAnchor() === at) closeMenu();
      else showMenu(at, items);
    }
    const rangeItems = (): MenuItem[] =>
      RANGES.map((days) => ({
        label: spanLabel({ ...DEFAULT_FILTER, days }),
        checked: !filter.span && filter.days === days,
        run: () => setFilter({ ...filter, days, span: null }),
      }));
    /** A dimension's values with their prompts, under the other filters. */
    const valueItems = (dimension: Dimension): MenuItem[] => {
      const groups = groupBy(
        select(turns, filter, span(), dimension),
        DIMENSIONS[dimension].of,
      ).slice(0, 30);
      const items = new Map(
        groups.map((g) => [g.key, fmt.num(g.turns.length)]),
      );
      // The summary model and its effort need not occur in any turn.
      if (
        json &&
        (dimension === "machine" ||
          dimension === "model" ||
          dimension === "effort")
      ) {
        const other = { ...filter, only: { ...filter.only, [dimension]: [] } };
        for (const c of selectSummaries(json.summaries, other, span())) {
          if (!items.has(c[dimension])) items.set(c[dimension], "summaries");
        }
      }
      return [...items].map(([key, count]) => ({
        label: `${valueName(dimension, key)}  ${count}`,
        checked: filter.only[dimension]?.includes(key) ?? false,
        run: () => setFilter(toggled(filter, dimension, key)),
      }));
    };
    const addFilter = () =>
      menuAt(
        "add",
        DIMENSION_IDS.map((id) => ({
          label: DIMENSIONS[id].label,
          keepOpen: true,
          run: () => {
            const at = chips.querySelector<HTMLElement>('[data-chip="add"]');
            if (at) showMenu(at, valueItems(id));
          },
        })),
      );

    chips.addEventListener(
      "click",
      (event) => {
        const button = (event.target as Element).closest<HTMLElement>("button");
        const remove = button?.dataset.remove;
        const name = button?.dataset.chip;
        if (remove === "range") setFilter({ ...filter, span: null });
        else if (remove)
          setFilter({ ...filter, only: { ...filter.only, [remove]: [] } });
        else if (name === "range") menuAt("range", rangeItems());
        else if (name === "add") addFilter();
        else if (name) menuAt(name, valueItems(name as Dimension));
      },
      { signal },
    );
    signal.addEventListener("abort", () => {
      if (chips.contains(menuAnchor())) closeMenu(false);
    });
    find("scan").addEventListener("click", reload, { signal });
    find("subs").addEventListener(
      "click",
      () => setFilter({ ...filter, subs: !filter.subs }),
      { signal },
    );
    shareBox.addEventListener("input", () => setShare(Number(shareBox.value)), {
      signal,
    });
    // A slider counts as a text field for the keys, so the page would take
    // none while the focus stays in it after a drag.
    shareBox.addEventListener("pointerup", () => shareBox.blur(), { signal });
    find("fetch-prices").addEventListener("click", () => void fetchPrices(), {
      signal,
    });
    find("share-all").addEventListener("click", () => setShare(100), {
      signal,
    });

    /** Opens or closes a stat's chart: as `show` says, or the other way than it is. */
    function toggle(id: StatId, show = !open.has(id)): void {
      if (show === open.has(id)) return;
      if (show) open.add(id);
      else open.delete(id);
      update();
    }
    function showSummaries() {
      toggle("summaries", true);
      selectItem("summaries");
      summaryJump.blur();
      const row = rows.querySelector('[data-key="summaries"]');
      const header = root.querySelector(".top");
      if (row && header)
        root.scrollTop +=
          row.getBoundingClientRect().top -
          header.getBoundingClientRect().bottom;
    }
    summaryJump.addEventListener("click", showSummaries, { signal });
    /** Runs `action` on the selected stat, or says that none is selected. */
    function withStat(action: (id: StatId) => void): void {
      const { stat } = selected();
      if (stat) action(stat);
      else echo("No stat selected");
    }

    rows.addEventListener(
      "click",
      (event) => {
        const target = event.target as Element;
        const byButton = target.closest<HTMLElement>("[data-tools-by]");
        if (byButton) {
          const next = byButton.dataset.toolsBy ?? "";
          setToolsBy(isDimension(next) ? next : null);
          return;
        }
        const cmdByButton = target.closest<HTMLElement>("[data-commands-by]");
        if (cmdByButton) {
          const next = cmdByButton.dataset.commandsBy ?? "";
          setCommandsBy(isDimension(next) ? next : null);
          return;
        }
        const cmdGroupButton = target.closest<HTMLElement>("[data-cmd-group]");
        if (cmdGroupButton) {
          const next = cmdGroupButton.dataset.cmdGroup;
          if (isCommandGroup(next)) setCmdGroup(next);
          return;
        }
        const pick = target.closest<HTMLElement>("[data-pick]");
        const dimension = pick?.closest<HTMLElement>("[data-dimension]")
          ?.dataset.dimension as Dimension | undefined;
        if (pick && dimension) {
          // Ctrl or Cmd keeps only this value, or all when it is the only one.
          const change = event.ctrlKey || event.metaKey ? solo : toggled;
          setFilter(change(filter, dimension, pick.dataset.pick ?? ""));
          return;
        }
        const stat = target.closest<HTMLElement>(".stat")?.dataset.key;
        if (!stat || !isStat(stat)) return;
        selectItem(stat);
        toggle(stat);
      },
      { signal },
    );
    for (const list of [find("agents"), find("routine-lines")])
      list.addEventListener(
        "click",
        (event) => {
          const row = (event.target as Element).closest<HTMLElement>(
            ".agent-row, .routine-line",
          );
          if (row?.dataset.key) selectItem(row.dataset.key);
        },
        { signal },
      );
    find("week").addEventListener(
      "pointermove",
      (event) => {
        const { day, hour, n } = (event.target as HTMLElement).dataset;
        if (day === undefined || hour === undefined) return tip.hide();
        tip.show(
          event,
          `${weekdayName(Number(day))}, ${hour.padStart(2, "0")}:00 to ${String(Number(hour) + 1).padStart(2, "0")}:00`,
          [{ name: "prompts", value: n ?? "0" }],
        );
      },
      { signal },
    );
    find("week").addEventListener("pointerleave", () => tip.hide(), { signal });
    // The charts follow the window's width.
    let width = root.clientWidth;
    const resized = new ResizeObserver(() => {
      if (root.clientWidth === width) return;
      width = root.clientWidth;
      render();
    });
    resized.observe(root);
    signal.addEventListener("abort", () => resized.disconnect());

    // -----------------------------------------------------------------------
    // Keys. keyboard.ts runs the shared ones and the selection.

    /** The selected row's stat, or the page of its agent or routine. */
    function selected(): { stat?: StatId; page?: string } {
      const key = selectedItem()?.key ?? "";
      if (isStat(key)) return { stat: key };
      const row = [
        ...root.querySelectorAll<HTMLElement>(".agent-row, .routine-line"),
      ].find((r) => r.dataset.key === key);
      return row?.dataset.page ? { page: row.dataset.page } : {};
    }

    const RUN: Run<typeof STATS> = {
      "next-row": (arg) => moveSelection("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveSelection("last-row"),
      "page-down": (arg) => moveSelection("page-down", arg),
      "page-up": (arg) => moveSelection("page-up", arg),
      recenter: () => recenter(),

      "toggle-fold": () => withStat((id) => toggle(id)),
      fold: () => withStat((id) => toggle(id, false)),
      unfold: () => withStat((id) => toggle(id, true)),
      "toggle-fold-all": () => {
        const all = open.size === STATS_IDS.length;
        open.clear();
        if (!all) for (const id of STATS_IDS) open.add(id);
        update();
      },
      conversation: () => {
        const { stat, page } = selected();
        if (stat) toggle(stat);
        else if (page) go(root, page);
        else if (selectedItem()) echo("A sub-agent that closed has no page");
        else echo("No row selected");
      },
      "conversation-other-window": () => {
        const { page } = selected();
        if (page) displayOtherWindow(root, page, true);
        else echo("No agent selected");
      },
      "display-other-window": () => {
        const { page } = selected();
        if (page) displayOtherWindow(root, page);
        else echo("No agent selected");
      },

      reload,
      range: () => menuAt("range", rangeItems()),
      "add-filter": addFilter,
      "clear-filters": () => setFilter({ ...filter, span: null, only: {} }),
      "reset-filters": () => setFilter(DEFAULT_FILTER),
      "count-sub-agents": () => setFilter({ ...filter, subs: !filter.subs }),
      "fetch-prices": () => fetchPrices(),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    /** The palette's entries after the commands. */
    function paletteEntries(): PaletteEntry[] {
      return [
        ...RANGES.map((days) => {
          const span = spanLabel({ ...DEFAULT_FILTER, days });
          return {
            label: `stats-range-${commandSlug(span)}`,
            doc: `Set range to ${span}`,
            section: "Settings & Quick Filters",
            run: () => setFilter({ ...filter, days, span: null }),
          };
        }),
        {
          label: "stats-dashboard-summaries",
          doc: "Show dashboard summary calls, tokens and cost",
          section: "Stats",
          run: showSummaries,
        },
        {
          label: "stats-show-all-agents",
          doc: "Show all agents in span",
          section: "Stats",
          run: () => setShare(100),
        },
      ];
    }

    const {
      bindKeys,
      moveSelection,
      recenter,
      select: selectItem,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: STATS,
        place: start.place,
        run: RUN,
        items:
          "#rows .stat[data-key], #agents .agent-row[data-key], #routine-lines .routine-line[data-key]",
        paletteEntries,
        helpNote:
          "A click on a bar of a chart filters by it, and a drag over a chart picks its span.",
      },
      signal,
    );
    bindKeys(savedKeys("stats"), savedKeys("palette"));
    showCommandKeys();

    const hooks = {
      render,
      changed(change?: Change) {
        if (change?.type !== "config") return;
        showSavedMaxWidth(root, "overview");
        bindKeys(change.config.keys.stats, change.config.keys.palette);
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();

    const scrollY = (start.saved as SavedView | undefined)?.scrollY;
    if (typeof scrollY === "number") root.scrollTop = scrollY;
    return {
      snapshot: () => ({ scrollY: root.scrollTop }),
      restored: Promise.resolve(),
    };
  }

  return {
    title: () => "Stats",
    view,
    live: () => ({ json, turns, filter, share }),
    snapshot: (): SavedBuffer => ({
      open: [...open],
      toolsBy,
      commandsBy,
      cmdGroup,
    }),
    changed: (change) => {
      for (const view of views) view.changed(change);
      if (
        change?.type === "agents" &&
        json &&
        !json.scan.running &&
        !liveTimer
      ) {
        liveTimer = setTimeout(() => {
          liveTimer = null;
          if (!signal.aborted && !json?.scan.running) void load(false);
        }, 2000);
      }
    },
  };
}
