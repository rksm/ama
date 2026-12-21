// The quota page, the frame's buffer at /quota (frame.ts): how much of the
// limits of Robert's model accounts is used (BRIEF.org, "Quota"). The
// Ledger has a row per pool and window, with the pool's mean use, and opens
// into the accounts behind it, and a gauge per pace of the forecast says how
// far the pool gets before its accounts reset (BRIEF.org, "The forecast").
// Under it, the windows of each account lie on a time axis: the current one
// filled to its use, the one before it as elapsed, the next one dashed, and
// a cooldown hatched; under each pool's accounts, a chart of its mean so far
// and of each pace from now on.
//
// The server asks the providers and sends each answer to the pages as the
// change "quota", which the store keeps (store.quota). The page asks GET
// /api/quota once at its start, which fetches anew when the answer is old,
// and POST /api/quota for fetch-quota.
//
// It is a page module as frame.ts says. openQuota opens the tab's one buffer
// of the page, which holds the answer, the open rows, and the span of the
// windows. Each window on it builds a view with its own DOM, selection, and
// scroll.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type Forecast,
  forecast,
  isAuthError,
  type PaceForecast,
  type PoolWindow,
  planEstimate,
  planUnits,
  poolName,
  poolUsage,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  type QuotaPool,
  quotaTime,
  WARN_USED,
  windowLabel,
  windowShort,
  windowSpan,
} from "../view/quota.ts";
import { age, shortAge } from "../view/view.ts";
import {
  type BufferHandle,
  go,
  openAllNotes,
  openAllPins,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import { bindReferences, esc } from "./html.ts";
import { checkedCount, echo, type Run, registerKeys } from "./keyboard.ts";
import { QUOTA } from "./keys.ts";
import {
  mountRoutingSection,
  routingRulesMarkup,
  stalePools,
} from "./quota-routing.ts";
import { savedKeys, showSavedMaxWidth } from "./start.ts";
import { store } from "./store.ts";

const MARKUP = `
<header class="top">
  <nav class="mode-line" aria-label="Quota">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Quota</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment" id="fetch" data-command="fetch-quota"></button>
    </span>
  </nav>
  <search class="chip-line">
    <span class="tools">
      <button type="button" class="tool" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="tool" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </search>
</header>
<main>
  <p class="sub" id="lede">Each pool shows the share of its combined allowance used in each window. An agent's conversation shows its pool's week. The server asks the providers again while a page is open, and <kbd data-key="fetch-quota"></kbd> asks them now. <kbd data-key="toggle-fold"></kbd> shows the accounts behind a window. The forecast moves each pool on at three paces, the last 24 hours, the window so far, and a usual week, and says whether it runs dry before its accounts reset.</p>
  <p id="notice" class="notice" role="status"></p>
  <div class="cols" aria-hidden="true"><span>Window</span><span class="value">Pool</span><span class="spread">Each account</span><span class="forecast">Forecast</span><span>First reset</span><span class="age">Numbers</span></div>
  <div id="rows"></div>
  <section>
    <h2 class="section">Windows <span class="what" id="span-note"></span>
      <span class="span-tools">
        <button type="button" class="tool" data-command="windows-earlier" title="An earlier span">◀</button>
        <button type="button" class="tool" data-command="windows-now" title="The span around now">now</button>
        <button type="button" class="tool" data-command="windows-later" title="A later span">▶</button>
        <button type="button" class="tool" id="span-7d" title="The weekly windows">weekly</button>
        <button type="button" class="tool" id="span-5h" title="The 5-hour windows">5 hours</button>
      </span>
    </h2>
    <div id="windows" class="time-axis"></div>
    <p class="legend"><span><i class="key current"></i>current window, filled to its use</span><span><i class="key elapsed"></i>elapsed</span><span><i class="key next"></i>next</span><span><i class="key cool"></i>cooldown</span><span><i class="key now"></i>now</span><span><i class="key dry"></i>forecast: the pool runs dry</span></p>
  </section>
  <section class="routing" id="routing-section" hidden>
    <div id="routing"></div>
    ${routingRulesMarkup()}
  </section>
</main>`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The pools in their order on the page; another provider follows them. */
const ORDER = ["claude", "codex", "antigravity", "xai"];
/** The models that draw on each pool (BRIEF.org, "Quota"). */
const MODELS: Record<string, string> = {
  claude: "claude-* models",
  codex: "gpt-* models",
  antigravity: "gemini-* models use its Gemini group",
  xai: "grok-* models",
};
/** Numbers older than this show their age on the time axis. */
const OLD_MS = 10 * MINUTE;
/** How often the page renders again, so that the ages and the now line move. */
const TICK_MS = 30_000;

/** The buffer's part of the reload snapshot. */
interface SavedBuffer {
  open: string[];
  span: "7d" | "5h";
}

/** A view's part of the reload snapshot. */
interface SavedView {
  scrollY: number;
}

const pct = (used: number) => `${Math.round(used * 100)}%`;

/** A span of time, such as "2 h 25 min" or "3 d". */
function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60 && hours < 10
      ? `${hours} h ${minutes % 60} min`
      : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 && days < 3 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** A pace's names: short for its gauge, long for the gauge's title and the chart. */
function paceNames(
  pace: PaceForecast["pace"],
  weekly: boolean,
): [string, string] {
  if (pace === "recent")
    return weekly ? ["24 h", "Last 24 hours"] : ["1 h", "Last hour"];
  if (pace === "window")
    return weekly ? ["week", "This week"] : ["window", "This window"];
  return ["usual", "Usual week"];
}

/** Where a pace takes the pool: its class, and its words, short for the gauge and long for its title. */
function outcome(
  f: Forecast,
  p: PaceForecast,
  weekly: boolean,
  now: number,
): { cls: string; short: string; long: string } {
  // To the hour for a week, and to 5 minutes for 5 hours.
  const unit = weekly ? HOUR : 5 * MINUTE;
  const when = (ms: number) => quotaTime(Math.round(ms / unit) * unit, now);
  if (p.perHour === null)
    return {
      cls: "dim",
      short: "—",
      long: `needs ${p.pace === "usual" ? "a week" : weekly ? "a day" : "an hour"} of history`,
    };
  if (p.dry && f.credits)
    return {
      cls: "tight",
      short: `credits ${when(p.dry.from)}`,
      long: `on credits ${when(p.dry.from)} to ${when(p.dry.until)}`,
    };
  if (p.dry)
    return {
      cls: "out",
      short: `dry ${when(p.dry.from)}`,
      long:
        p.dry.until - p.dry.from < HOUR
          ? `runs dry ${when(p.dry.from)} for ${duration(p.dry.until - p.dry.from)}`
          : `runs dry ${when(p.dry.from)}, back ${when(p.dry.until)}`,
    };
  return {
    cls: p.peak >= WARN_USED ? "tight" : "",
    short: `≤ ${pct(p.peak)}`,
    long: `peaks at ${pct(p.peak)}${p.peakAt > now ? ` ${when(p.peakAt)}` : ""}`,
  };
}

/** The Ledger's forecast of a pool's window: a gauge per pace, from the mean now to the highest mean ahead. */
function gauges(
  json: QuotaJson,
  provider: string,
  name: string,
  now: number,
): string {
  const f = forecast(json, provider, name, now);
  if (!f) return `<span class="forecast"></span>`;
  const weekly = (windowSpan(name) ?? 0) > DAY;
  const lines: string[] = [];
  let html = "";
  for (const p of f.paces) {
    const [short, long] = paceNames(p.pace, weekly);
    const o = outcome(f, p, weekly, now);
    lines.push(`${long}: ${o.long}`);
    const kind = p.dry
      ? f.credits
        ? "credits"
        : "dry"
      : p.peak >= WARN_USED
        ? "near"
        : "";
    html += `<span class="pace-name">${short}</span><span class="gauge ${kind}"><i class="used" style="width:${f.used * 100}%"></i>${p.perHour === null ? "" : `<i class="ahead" style="left:${f.used * 100}%;width:${Math.max(0, p.peak - f.used) * 100}%"></i>`}</span><span class="end ${o.cls}">${esc(o.short)}</span>`;
  }
  const title = `${lines.join("\n")}\nFrom ${pct(f.used)} now, over every account that is not disabled.`;
  return `<span class="forecast" title="${esc(title)}">${html}</span>`;
}

/** The pool's use at the accounts' respective resets, for each available pace. */
function poolAtReset(f: Forecast): number[] {
  return f.paces
    .filter((p) => p.atReset.length)
    .map((p) =>
      poolUsage(
        f.accounts.map((a, i) => ({ units: a.units, used: p.atReset[i] ?? 0 })),
      ),
    );
}

/** The highest and lowest of the paces' values, as "85%" or "80–96%", or "—" without one. */
function range(values: number[]): string {
  if (!values.length) return "—";
  const low = pct(Math.min(...values));
  const high = pct(Math.max(...values));
  return low === high ? low : `${low.slice(0, -1)}–${high}`;
}

/**
 * Small bars of shares used, oldest first, such as past weeks; a null is a
 * gap, and `next` a lighter bar at the end. The bars from index `routed` on
 * ended after routing turned on, and a hairline parts them from the others.
 */
function bars(
  values: (number | null)[],
  next: number | null = null,
  routed: number | null = null,
): string {
  const bar = (v: number, cls = "") =>
    `<i class="${cls}" style="height:${Math.max(8, Math.min(100, v * 100))}%"></i>`;
  const cls = (i: number) =>
    routed === null || i < routed
      ? ""
      : i === routed && i
        ? "routed since"
        : "routed";
  return `<span class="bars">${values.map((v, i) => (v === null ? `<i class="gap"></i>` : bar(v, cls(i)))).join("")}${next === null ? "" : bar(next, "next")}</span>`;
}

/** The pools of the answer, in the page's order. */
const poolsOf = (json: QuotaJson) =>
  [...json.pools].sort(
    (a, b) =>
      (ORDER.indexOf(a.provider) + 1 || 99) -
        (ORDER.indexOf(b.provider) + 1 || 99) ||
      a.provider.localeCompare(b.provider),
  );

/** A pool's windows: its own first, then Antigravity's Gemini group, by span. */
function windowsOf(pool: QuotaPool): PoolWindow[] {
  const rank = (name: string) =>
    !name.includes(" ") ? 0 : name.startsWith("gemini ") ? 1 : 2;
  return [...pool.windows].sort(
    (a, b) =>
      rank(a.name) - rank(b.name) ||
      (windowSpan(a.name) ?? 0) - (windowSpan(b.name) ?? 0) ||
      a.name.localeCompare(b.name),
  );
}

/** The requests of these accounts per 10 minutes, as bars, the failed ones in red on top. */
function spark(accounts: QuotaAccount[]): string {
  const count = Math.max(0, ...accounts.map((a) => a.requests.recent.length));
  const buckets = Array.from({ length: count }, (_, i) =>
    accounts.reduce(
      (sum, a) => {
        const b = a.requests.recent[a.requests.recent.length - count + i];
        return {
          success: sum.success + (b?.success ?? 0),
          failed: sum.failed + (b?.failed ?? 0),
        };
      },
      { success: 0, failed: 0 },
    ),
  );
  const max = Math.max(1, ...buckets.map((b) => b.success + b.failed));
  const w = 3;
  const h = 16;
  const bars = buckets.map((b, i) => {
    const ok = (b.success / max) * h;
    const bad = b.failed ? Math.max(2, (b.failed / max) * h) : 0;
    return `<rect class="ok" x="${i * (w + 1)}" y="${h - ok}" width="${w}" height="${ok}"/>${bad ? `<rect class="failed" x="${i * (w + 1)}" y="${h - ok - bad}" width="${w}" height="${bad}"/>` : ""}`;
  });
  return `<svg class="spark" width="${count * (w + 1)}" height="${h}" aria-hidden="true">${bars.join("")}</svg>`;
}

/**
 * Asks the server for the quota: GET answers its last answer, which it
 * fetches anew when it is old, and POST has it ask the providers now.
 * Throws with the server's error, such as that the quota is off.
 */
export async function requestQuota(
  post: boolean,
  signal: AbortSignal,
): Promise<QuotaJson> {
  const res = await fetch("/api/quota", {
    signal,
    ...(post && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
  });
  const reply = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  return reply as QuotaJson;
}

/** Opens the quota buffer (frame.ts, Open). */
export function openQuota(
  _address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  const restored = saved as SavedBuffer | undefined;
  let json: QuotaJson | null = store.quota;
  /** Why the page shows no numbers or older ones: the quota is off, or a fetch failed. */
  let notice = store.quotaError ?? "";
  /** A fetch that fetch-quota started runs. */
  let fetching = false;
  /** The rows of the Ledger whose accounts show, by "<provider> <window>". */
  const open = new Set<string>(restored?.open ?? []);
  /** The windows on the time axis: the weekly ones or the 5-hour ones. */
  let span: "7d" | "5h" = restored?.span ?? "7d";
  /** How many spans the time axis moved from the one around now. */
  let shift = 0;

  const views = new Set<{ render(): void; changed(change?: Change): void }>();
  const update = () => {
    for (const view of views) view.render();
  };

  /** Asks the server for the quota: GET answers the last answer, POST asks the providers now. */
  async function load(post: boolean): Promise<string> {
    try {
      json = await requestQuota(post, signal);
      notice = "";
    } catch (err) {
      if (signal.aborted) return "";
      notice = errorMessage(err);
    }
    return notice;
  }

  async function fetchNow(): Promise<void> {
    if (fetching) return;
    fetching = true;
    update();
    const error = await load(true);
    if (signal.aborted) return;
    fetching = false;
    update();
    const failed = json?.accounts.filter((a) => a.error) ?? [];
    echo(
      error ||
        `Asked the providers: ${failed.length ? `${failed.map((a) => a.label).join(", ")} did not answer` : "every account answered"}`,
    );
  }

  function toggle(key: string, show = !open.has(key)): void {
    if (show) open.add(key);
    else open.delete(key);
    update();
  }

  function setSpan(next: "7d" | "5h", by = 0): void {
    span = next;
    shift = by;
    update();
  }

  void load(false).then(update);
  const ticker = setInterval(update, TICK_MS);
  signal.addEventListener("abort", () => clearInterval(ticker));

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    root.classList.add("quota");
    root.innerHTML = MARKUP;
    bindReferences(root);
    showSavedMaxWidth(root, "overview");
    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const rows = find("rows");
    const routing = mountRoutingSection(
      root,
      find("routing-section"),
      find("routing"),
      signal,
      () => {
        void load(false).then(update);
      },
    );

    function render(): void {
      const now = Date.now();
      renderFetch(now);
      // A failed fetch outranks the routing's alarm: it is often its cause.
      const stale = notice ? [] : stalePools(json?.policy, now);
      const noticeBox = find("notice");
      noticeBox.textContent =
        notice ||
        (stale.length
          ? `Routing stale: ${stale.map((p) => `${poolName(p.provider)} ${p.lastAppliedAt === null ? "has no apply yet" : `last applied ${age(p.lastAppliedAt, now)}`}`).join(", ")}. The proxy keeps the old priorities; Routing below can retry.`
          : "");
      noticeBox.hidden = !noticeBox.textContent;
      noticeBox.classList.toggle("warn", !notice && stale.length > 0);
      rows.innerHTML = json ? ledger(json, now) : "";
      find("windows").innerHTML = json ? windows(json, now) : "";
      find("span-7d").ariaPressed = String(span === "7d");
      find("span-5h").ariaPressed = String(span === "5h");
      routing.render(json, now);
      updateSelection();
    }

    /** The mode line's segment: when the server asked, and a press asks now. */
    function renderFetch(now: number): void {
      const button = find("fetch");
      const key = `<kbd data-key="fetch-quota">${esc(keyOf("fetch-quota") ?? "")}</kbd>`;
      const asked = json ? `asked ${age(json.fetchedAt, now)}` : "";
      button.innerHTML = fetching
        ? "asking the providers…"
        : `${notice && json ? `<span class="failed">${asked}, the last fetch failed</span>` : asked || "ask the providers"} ${key}`;
      button.title = `Ask the providers for the quota now${notice ? `\n${notice}` : ""}`;
    }

    // -----------------------------------------------------------------------
    // The Ledger

    function ledger(json: QuotaJson, now: number): string {
      let html = "";
      for (const pool of poolsOf(json)) {
        const accounts = json.accounts.filter(
          (a) => a.provider === pool.provider,
        );
        const resting = accounts.filter(
          (a) => !a.disabled && (a.coolingUntil ?? 0) > now,
        );
        const usable = pool.accounts - resting.length;
        const plans = [...new Set(accounts.map((a) => a.plan).filter(Boolean))];
        const sent = accounts.reduce((s, a) => s + a.requests.success, 0);
        const failed = accounts.reduce((s, a) => s + a.requests.failed, 0);
        html += `<h2 class="section">${esc(poolName(pool.provider))} <span class="what">${pool.accounts} ${pool.accounts === 1 ? "account" : "accounts"}${plans.length ? `, ${esc(plans.join(", "))}` : ""}, ${usable} usable${resting.length ? ` · <span class="out">${resting.map((a) => esc(a.label)).join(", ")} in cooldown</span>` : ""} · ${esc(MODELS[pool.provider] ?? `${pool.provider} models`)}</span>
          <span class="activity what">${spark(accounts)} ${sent.toLocaleString("en-US")} requests, ${failed} failed</span></h2>`;
        html += weeklyUse(json, pool, now);
        for (const w of windowsOf(pool))
          html += row(json, pool, w, accounts, now);
        for (const [name, note] of facts(pool, accounts, now))
          html += `<div class="fact"><span class="name">${name}</span><span class="note">${note}</span></div>`;
      }
      return html;
    }

    /**
     * How much of its accounts' weekly limits a pool used in each of the
     * last 4 weeks, and where its current windows end at the forecast's
     * paces: a line per weekly window of the pool's own, and per
     * Antigravity group.
     */
    function weeklyUse(json: QuotaJson, pool: QuotaPool, now: number): string {
      const parts: string[] = [];
      for (const w of windowsOf(pool)) {
        if (w.name !== "7d" && !/^[a-z]+ 7d$/.test(w.name)) continue;
        if (pool.provider !== "antigravity" && w.name !== "7d") continue;
        const history = json.history.find(
          (h) => h.provider === pool.provider && h.name === w.name,
        );
        const f = forecast(json, pool.provider, w.name, now);
        if (!history || !f) continue;
        const ends = poolAtReset(f);
        const weeks = history.weeks.some((v) => v !== null)
          ? `${bars(history.weeks)} ${history.weeks.map((v) => (v === null ? "—" : pct(v))).join(" · ")} in the last 4 weeks`
          : "no weeks of history yet";
        const estimated =
          history.estimatedUntil && history.estimatedUntil > now - 28 * DAY
            ? `\nBefore ${quotaTime(history.estimatedUntil, now)} the weeks are estimates from the transcripts.`
            : "";
        const title = `The use in each of the last 4 weeks, oldest first, of a week's limits of the accounts, and where their current windows end at the forecast's paces. A week can pass 100%: it holds parts of two windows of an account whose reset falls in it.${estimated}`;
        const group = w.name.includes(" ")
          ? `${esc(w.name.charAt(0).toUpperCase() + w.name.slice(1, w.name.indexOf(" ")))}: `
          : "";
        parts.push(
          `<span class="weekly" title="${esc(title)}">${group}${weeks} · this week's windows end at ${range(ends)}</span>`,
        );
      }
      return parts.length
        ? `<div class="fact"><span class="name">Weekly use</span><span class="note">${parts.join("<br>")}</span></div>`
        : "";
    }

    /** A pool's window: its mean, each account's use, its first reset, and the age of its numbers. */
    function row(
      json: QuotaJson,
      pool: QuotaPool,
      w: PoolWindow,
      accounts: QuotaAccount[],
      now: number,
    ): string {
      const key = `${pool.provider} ${w.name}`;
      const shown = open.has(key);
      const named = accounts
        .filter((a) => !a.disabled)
        .flatMap((a) => {
          const own = a.windows.find((x) => x.name === w.name);
          return own ? [{ a, own }] : [];
        });
      const ticks = named
        .map(
          ({ a, own }) =>
            `<b class="${(a.coolingUntil ?? 0) > now ? "out" : ""}" style="left:${Math.min(100, own.used * 100)}%" title="${esc(a.label)} ${pct(own.used)}"></b>`,
        )
        .join("");
      const first = named.find(({ own }) => own.resetAt === w.resetAt);
      const reset = w.resetAt
        ? `${quotaTime(w.resetAt, now)}${first ? ` <span class="dim">${esc(first.a.label)}</span>` : ""}`
        : `<span class="dim">—</span>`;
      // The age of the newest numbers, and of the oldest when they differ.
      const times = named.map(({ own }) => own.observedAt);
      const newest = times.length ? shortAge(Math.max(...times), now) : "";
      const oldest = times.length ? shortAge(Math.min(...times), now) : "";
      const seen = newest === oldest ? newest : `${newest}–${oldest}`;
      return `<div class="stat ${w.used >= WARN_USED ? "tight" : ""}" data-key="${esc(key)}" role="button" aria-expanded="${shown}">
          <span class="name"><span class="fold">${shown ? "▾" : "▸"}</span>${esc(windowLabel(w.name))}</span>
          <span class="value">${pct(w.used)}</span>
          <span class="spread"><span class="meter"><i class="fill" style="width:${Math.min(100, w.used * 100)}%"></i>${ticks}</span><span class="cover">${w.known} of ${pool.accounts}</span></span>
          ${gauges(json, pool.provider, w.name, now)}
          <span class="reset">${reset}</span>
          <span class="age">${seen}</span></div>${shown ? detail(json, pool, w, accounts, now) : ""}`;
    }

    /** The accounts behind a window, and the sum that makes its mean. */
    function detail(
      json: QuotaJson,
      pool: QuotaPool,
      w: PoolWindow,
      accounts: QuotaAccount[],
      now: number,
    ): string {
      const parts: string[] = [];
      let units = 0;
      let html = "";
      // Where each account's window ends at the forecast's paces, and the
      // ends of its past weeks that the history saw.
      const f = forecast(json, pool.provider, w.name, now);
      const paces = f?.paces.filter((p) => p.atReset.length) ?? [];
      const weekly = (windowSpan(w.name) ?? 0) > DAY;
      const ends =
        json.history.find(
          (h) => h.provider === pool.provider && h.name === w.name,
        )?.ends ?? [];
      // Routing went on at this time, so the weeks that ended since then ran
      // under it. The marker says when, not what it changed.
      const policy = json.policy?.pools.find(
        (p) => p.provider === pool.provider,
      );
      const enabledSince = policy?.enabled
        ? (policy.enabledSince ?? null)
        : null;
      const sinceDay =
        enabledSince === null
          ? ""
          : new Date(enabledSince).toLocaleDateString("en-GB", {
              day: "numeric",
              month: "short",
            });
      const atReset = (id: string) => {
        const i = f?.accounts.findIndex((a) => a.id === id) ?? -1;
        return i < 0 ? [] : paces.map((p) => p.atReset[i] ?? 0);
      };
      for (const a of accounts) {
        const own = a.windows.find((x) => x.name === w.name);
        const resting = (a.coolingUntil ?? 0) > now;
        const proxyErr = proxyErrorMessage(a, now);
        const state = a.disabled
          ? `<span class="dim">disabled, not counted</span>`
          : resting
            ? `<span class="out">cooldown to ${quotaTime(a.coolingUntil ?? 0, now)}</span>`
            : proxyErr
              ? `<span class="out" title="${esc(proxyErr)}">${isAuthError(a, now) ? "auth error" : "error"}</span>`
              : "usable";
        const size = planUnits(a);
        html += `<span class="who">${esc(a.label)}${size === 1 ? "" : ` · ${size}×`}</span><span>${state}</span>`;
        if (!own) {
          html += `<span class="n dim">?</span><span class="unknown">names no such window</span><span class="col-seen dim">${a.observedAt ? `${shortAge(a.observedAt, now)} ago` : ""}</span>`;
          continue;
        }
        if (!a.disabled) {
          const value = pct(Math.min(own.used, 1));
          parts.push(size === 1 ? value : `${value} × ${size}`);
          units += size;
        }
        const over = own.used >= 1 ? "out" : "";
        const when = own.resetAt
          ? `${quotaTime(own.resetAt, now)} <span class="dim">in ${duration(own.resetAt - now)}</span>`
          : `<span class="dim">—</span>`;
        const seen = a.error
          ? `<span class="tight" title="${esc(a.error)}">${shortAge(own.observedAt, now)} old, no answer</span>`
          : `${shortAge(own.observedAt, now)} ago`;
        const end = a.disabled ? [] : atReset(a.id);
        const used = Math.min(1, own.used);
        const ahead = end.length ? Math.max(used, ...end) - used : 0;
        const endTitle = paces
          .map((p, i) => `${paceNames(p.pace, weekly)[1]}: ${pct(end[i] ?? 0)}`)
          .join("\n");
        const past = ends.filter((e) => e.account === a.id).slice(-4);
        const routed =
          enabledSince === null
            ? -1
            : past.findIndex((e) => e.at >= enabledSince);
        const pastTitle =
          routed < 0
            ? ""
            : ` title="${esc(`Routing on since ${sinceDay}: the ${routed ? "bars right of the line" : "weeks"} ended after it.`)}"`;
        const pastCell = !weekly
          ? ""
          : past.length
            ? `<span${pastTitle}>${bars(
                past.map((e) => e.used),
                null,
                routed < 0 ? null : routed,
              )} ${pct(past.reduce((sum, e) => sum + e.used, 0) / past.length)}</span>`
            : `<span class="dim" title="The history keeps each week's end from the next reset on.">—</span>`;
        html += `<span class="n ${over}">${pct(own.used)}</span>
          <span class="track col-bar"><i class="${over}" style="width:${used * 100}%"></i><i class="ahead" style="left:${used * 100}%;width:${ahead * 100}%"></i><span class="mean" style="left:${Math.min(100, w.used * 100)}%"></span></span>
          <span class="col-end" title="${esc(endTitle)}">${range(end)}</span><span class="col-past">${pastCell}</span>
          <span class="col-when">${when}</span><span class="col-seen dim">${seen}</span>`;
      }
      const sum =
        units === 1 ? (parts[0] ?? "") : `(${parts.join(" + ")}) ÷ ${units}`;
      const capped = accounts.some((a) =>
        a.windows.some((x) => x.name === w.name && x.used > 1),
      )
        ? " Use over 100% counts as 100%."
        : "";
      const poolEnds = f ? poolAtReset(f) : [];
      const atEnd = poolEnds.length
        ? ` At the forecast's paces its current windows end at ${range(poolEnds)} on average. The forecast splits work evenly across accounts with room, so individual estimates are rough.`
        : "";
      return `<div class="detail"><div class="accounts">
          <span class="head">Account</span><span class="head">Now</span><span class="head n">Used</span><span class="head col-bar">Dotted: the pool; lighter: the forecast</span><span class="head col-end">At reset</span><span class="head col-past">${weekly ? "Past weeks" : ""}</span><span class="head col-when">Resets</span><span class="head col-seen">Numbers</span>
          ${html}</div>
          <p class="sum">Pool: <code>${sum} = ${pct(w.used)}</code>, ${units === w.known ? "the mean" : "the weighted mean"} of the ${w.known} ${w.known === 1 ? "account that names" : "accounts that name"} the window.${capped} An account in cooldown counts with its use.${atEnd}${weekly && enabledSince !== null ? ` Routing on since ${esc(sinceDay)}.` : ""}</p></div>`;
    }

    /** What else a pool's accounts say: cooldowns, credits, failed answers, and no quota. */
    function facts(
      pool: QuotaPool,
      accounts: QuotaAccount[],
      now: number,
    ): [string, string][] {
      const facts: [string, string][] = [];
      const estimate = planEstimate(pool);
      if (estimate) facts.push(["Plan size", esc(estimate)]);
      for (const a of accounts) {
        if (a.disabled) {
          facts.push([
            "Disabled",
            `${esc(a.label)} is disabled: the pool leaves it out.`,
          ]);
          continue;
        }
        const until = a.coolingUntil ?? 0;
        if (until > now)
          facts.push([
            "Cooldown",
            `<span class="out" title="${esc(a.message)}">${esc(a.label)} until ${quotaTime(until, now)}</span>, in ${duration(until - now)}. It counts with its use.`,
          ]);
        const models = (a.modelCooldowns ?? []).filter((c) => c.retryAt > now);
        if (models.length)
          facts.push([
            "Model cooldown",
            `<span class="tight">${esc(a.label)}: ${models.map((c) => `<span title="${esc(c.reason ?? "")}">${esc(c.model)} until ${quotaTime(c.retryAt, now)}</span>`).join(", ")}</span>. Its other models go on.`,
          ]);
        const proxyErr = proxyErrorMessage(a, now);
        if (isAuthError(a, now) && proxyErr) {
          facts.push([
            "Auth error",
            `<span class="out">${esc(a.label)}: ${esc(proxyErr)}.</span> Re-authenticate or disable it in CLIProxyAPI.`,
          ]);
        } else if (a.error) {
          const extra =
            proxyErr && !a.error.includes(proxyErr)
              ? ` (proxy: ${esc(proxyErr)})`
              : "";
          facts.push([
            "No answer",
            `<span class="tight">The provider did not answer for ${esc(a.label)}: ${esc(a.error)}${extra}.</span> ${a.observedAt ? `Its numbers are those of ${quotaTime(a.observedAt, now)}, ${shortAge(a.observedAt, now)} old.` : "It has no numbers."}`,
          ]);
        } else if (proxyErr) {
          facts.push([
            "Proxy error",
            `<span class="tight">${esc(a.label)}: ${esc(proxyErr)}.</span>`,
          ]);
        }
      }
      const credits = accounts.filter((a) => a.credits);
      if (credits.length)
        facts.push([
          "Credits",
          `${credits.map((a) => `${esc(a.label)} ${a.credits?.unlimited ? "unlimited" : (a.credits?.balance?.toLocaleString("en-US", { maximumFractionDigits: 0 }) ?? "unknown")}`).join(", ")}. Codex spends them once a window is used up.`,
        ]);
      if (!pool.windows.length)
        facts.push([
          "No quota",
          `${esc(poolName(pool.provider))} names no quota, so the pool has no use to show: only its requests and cooldowns.`,
        ]);
      return facts;
    }

    // -----------------------------------------------------------------------
    // The windows on a time axis

    /** The span of the time axis: 14 days from 6 days before today, or 24 hours from 6 before now. */
    function axis(now: number): {
      from: number;
      to: number;
      cols: number;
      step: number;
    } {
      if (span === "7d") {
        const d = new Date(now);
        const from = new Date(
          d.getFullYear(),
          d.getMonth(),
          d.getDate() - 6 + shift * 7,
        ).getTime();
        return { from, to: from + 14 * DAY, cols: 14, step: DAY };
      }
      const from = Math.floor(now / HOUR) * HOUR - 6 * HOUR + shift * 12 * HOUR;
      return { from, to: from + 24 * HOUR, cols: 24, step: HOUR };
    }

    function windows(json: QuotaJson, now: number): string {
      const s = axis(now);
      const x = (t: number) => ((t - s.from) / (s.to - s.from)) * 100;
      const place = (a: number, b: number) => {
        const left = Math.max(0, x(a));
        const right = Math.min(100, x(b));
        return right <= left ? null : `left:${left}%;width:${right - left}%`;
      };
      const day = (ms: number) =>
        new Date(ms).toLocaleDateString("en-GB", {
          weekday: "short",
          day: "numeric",
          month: "short",
        });
      find("span-note").textContent =
        span === "7d"
          ? `${day(s.from)} to ${day(s.to - 1)}`
          : `${quotaTime(s.from, now)} to ${quotaTime(s.to, now)}`;
      const nowLine =
        now >= s.from && now < s.to
          ? `<span class="now" style="left:${x(now)}%"></span>`
          : "";

      let ticks = "";
      for (let i = 0; i < s.cols; i++) {
        const d = new Date(s.from + i * s.step);
        const today =
          span === "7d" && d.toDateString() === new Date(now).toDateString();
        const label =
          span === "7d"
            ? `<span class="day">${d.toLocaleDateString("en-GB", { weekday: "short" })}</span><span class="n">${d.getDate()}</span>`
            : i % 2
              ? ""
              : `<span class="n">${String(d.getHours()).padStart(2, "0")}</span>`;
        ticks += `<span class="tick ${today ? "today" : ""}" style="left:${(i / s.cols) * 100}%;width:${100 / s.cols}%">${label}</span>`;
      }
      let html = `<div class="axis-row head"><div class="who dim">Account</div><div class="track" style="--cols:${s.cols}">${ticks}${nowLine}</div></div>`;

      for (const pool of poolsOf(json)) {
        for (const a of json.accounts.filter(
          (a) => a.provider === pool.provider,
        )) {
          // An Antigravity account's groups each take a row, as the
          // windows' names say: "gemini 7d", "claude 7d".
          const groups =
            pool.provider === "antigravity"
              ? [
                  ...new Set(a.windows.map((w) => w.name.split(" ")[0] ?? "")),
                ].sort(
                  (x, y) => Number(y === "gemini") - Number(x === "gemini"),
                )
              : [""];
          for (const group of groups.length ? groups : [""]) {
            const own = a.windows.filter(
              (w) => !group || w.name.startsWith(`${group} `),
            );
            const name = group ? `${group} ${span}` : span;
            const w = own.find((v) => v.name === name);
            const chips = own.map(
              (v) =>
                `<span class="chip ${v.used >= 1 ? "out" : v.used >= WARN_USED ? "tight" : ""}">${esc(windowShort(v.name, pool.provider))} <b>${pct(v.used)}</b></span>`,
            );
            if (a.credits?.balance)
              chips.push(
                `<span class="chip">credits <b>${a.credits.balance.toLocaleString("en-US", { maximumFractionDigits: 0 })}</b></span>`,
              );
            if (a.error)
              chips.push(
                `<span class="chip tight" title="${esc(a.error)}"><b>no answer</b></span>`,
              );
            let bars = "";
            if (w?.resetAt) {
              const length = windowSpan(w.name) ?? 0;
              const prev =
                span === "7d"
                  ? place(w.resetAt - 2 * length, w.resetAt - length)
                  : null;
              if (prev)
                bars += `<span class="bar elapsed" style="${prev}">${day(w.resetAt - 2 * length)}</span>`;
              const current = place(w.resetAt - length, w.resetAt);
              const old =
                now - w.observedAt > OLD_MS
                  ? ` · ${shortAge(w.observedAt, now)} old`
                  : "";
              if (current)
                bars += `<span class="bar current ${w.used >= WARN_USED ? "tight" : ""}" style="${current};--used:${Math.min(100, w.used * 100)}%"><span class="use"></span><span class="label">${pct(w.used)} · ↺ ${quotaTime(w.resetAt, now)}${old}</span></span>`;
              // A 5-hour window starts with the next request, not at the reset.
              const next =
                span === "7d" ? place(w.resetAt, w.resetAt + length) : null;
              if (next)
                bars += `<span class="bar next" style="${next}">↺ ${day(w.resetAt + length)}</span>`;
            } else {
              const why = !pool.windows.length
                ? `${poolName(pool.provider)} names no quota`
                : w
                  ? "names no reset"
                  : span === "5h"
                    ? "names no 5-hour window"
                    : "names no weekly window";
              bars += `<span class="none">${why}</span>`;
            }
            const until = a.coolingUntil ?? 0;
            const cool = until > now ? place(now, until) : null;
            if (cool)
              bars += `<span class="cool" style="${cool}" title="cooldown until ${quotaTime(until, now)}"></span>`;
            const title = group
              ? `<span class="group">${esc(group.charAt(0).toUpperCase() + group.slice(1))} models</span>`
              : "";
            html += `<div class="axis-row ${a.disabled ? "disabled" : ""}" style="--c: var(--c-${esc(pool.provider)}, var(--mark))"><div class="who"><span class="who-name"><span class="dot"></span>${esc(a.label)}</span>${title}<span class="chips">${chips.join("")}</span></div><div class="track" style="--cols:${s.cols}">${bars}${nowLine}</div></div>`;
          }
        }
        // Under the pool's accounts, a chart of each window that their rows
        // show: one per Antigravity group.
        const shown = pool.windows
          .map((w) => w.name)
          .filter(
            (name) =>
              name === span ||
              (pool.provider === "antigravity" && name.endsWith(` ${span}`)),
          )
          .sort(
            (a, b) =>
              Number(b.startsWith("gemini ")) - Number(a.startsWith("gemini ")),
          );
        for (const name of shown) html += chart(pool.provider, name);
      }
      return html;

      /** A pool's window on the axis: its mean so far, and a line per pace from now on, shaded where the pool runs dry. */
      function chart(provider: string, name: string): string {
        const f = forecast(json, provider, name, now);
        if (!f) return "";
        const y = (used: number) => (100 - used * 100).toFixed(2);
        const path = (points: [number, number][]) =>
          points
            .map(
              ([t, used], i) => `${i ? "L" : "M"}${x(t).toFixed(2)},${y(used)}`,
            )
            .join("");
        const history = json.history.find(
          (h) => h.provider === provider && h.name === name,
        );
        // The seed's estimates from the transcripts draw lighter, up to the
        // first measured sample.
        const until = history?.estimatedUntil ?? 0;
        const past = (history?.past ?? []).filter(([t]) => t < now);
        const estimated = past.filter(([t]) => t < until);
        const measured = past.filter(([t]) => t >= until);
        let lines = `<path class="past" d="${path([...estimated.slice(-1), ...measured, [now, f.used]])}"/>`;
        if (estimated.length)
          lines += `<path class="past estimated" d="${path(estimated)}"/>`;
        for (const p of f.paces) {
          if (p.series.length)
            lines += `<path class="pace-${p.pace}" d="${path(p.series)}"/>`;
          if (p.dry)
            lines += `<rect class="${f.credits ? "credits" : "dry"}" x="${x(p.dry.from)}" y="0" width="${Math.max(0.2, x(p.dry.until) - x(p.dry.from))}" height="100"/>`;
        }
        const keys = f.paces
          .map(
            (p) =>
              `<span class="pace-key pace-${p.pace}"><svg viewBox="0 0 30 8" aria-hidden="true"><line x1="0" x2="30" y1="4" y2="4"/></svg>${paceNames(p.pace, span === "7d")[1]}</span>`,
          )
          .join("");
        const group = name.includes(" ")
          ? `<span class="group">${esc(name.charAt(0).toUpperCase() + name.slice(1, name.indexOf(" ")))} models</span>`
          : "";
        const estimate = estimated.length
          ? `<span class="pace-key estimated"><svg viewBox="0 0 30 8" aria-hidden="true"><line x1="0" x2="30" y1="4" y2="4"/></svg>Estimated</span>`
          : "";
        return `<div class="axis-row chart" style="--c: var(--c-${esc(provider)}, var(--mark))"><div class="who"><span class="who-name">Pool forecast</span>${group}${keys}${estimate}</div><div class="track" style="--cols:${s.cols}"><svg class="lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><line class="full" x1="0" x2="100" y1="0" y2="0"/>${lines}</svg><span class="y top">100%</span><span class="y bottom">0</span>${nowLine}</div></div>`;
      }
    }

    // -----------------------------------------------------------------------
    // Keys. keyboard.ts runs the shared ones and the selection.

    const LINES = 60;
    const screen = () =>
      root.clientHeight -
      (root.querySelector<HTMLElement>(".top")?.offsetHeight ?? 0);

    const withRow = (run: (key: string) => void) => () => {
      const key = selectedItem()?.key;
      if (key) run(key);
      else echo("No row selected");
    };

    const RUN: Run<typeof QUOTA> = {
      "next-row": (arg) => moveSelection("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveSelection("last-row"),
      // As the wheel does: the selection stays. A screen is the root's
      // height under the sticky mode line, and a few lines as on the
      // conversation page.
      "page-down": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop += n * screen();
      },
      "page-up": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop -= n * screen();
      },
      "scroll-line-down": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop += n * LINES;
      },
      "scroll-line-up": (arg) => {
        const n = checkedCount(arg);
        if (n) root.scrollTop -= n * LINES;
      },
      recenter: () => recenter(),
      "toggle-fold": withRow((key) => toggle(key)),
      fold: withRow((key) => toggle(key, false)),
      unfold: withRow((key) => toggle(key, true)),
      "toggle-fold-all": () => {
        const keys = [...rows.querySelectorAll<HTMLElement>(".stat")].map(
          (r) => r.dataset.key ?? "",
        );
        const all = keys.every((k) => open.has(k));
        for (const key of keys) {
          if (all) open.delete(key);
          else open.add(key);
        }
        update();
      },
      "windows-span": () => setSpan(span === "7d" ? "5h" : "7d"),
      "windows-earlier": (arg) => {
        const n = checkedCount(arg);
        if (n) setSpan(span, shift - n);
      },
      "windows-later": (arg) => {
        const n = checkedCount(arg);
        if (n) setSpan(span, shift + n);
      },
      "windows-now": () => setSpan(span),
      "fetch-quota": () => void fetchNow(),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    const {
      bindKeys,
      keyOf,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: QUOTA,
        place: start.place,
        run: RUN,
        items: "#rows .stat[data-key]",
      },
      signal,
    );
    bindKeys(savedKeys("quota"), savedKeys("palette"));
    showCommandKeys();

    rows.addEventListener(
      "click",
      (e) => {
        const row = (e.target as Element).closest<HTMLElement>(".stat");
        if (!row?.dataset.key) return;
        select(row.dataset.key);
        toggle(row.dataset.key);
      },
      { signal },
    );
    find("span-7d").addEventListener("click", () => setSpan("7d"), { signal });
    find("span-5h").addEventListener("click", () => setSpan("5h"), { signal });

    const hooks = {
      render,
      changed(change?: Change) {
        if (change?.type === "config") {
          showSavedMaxWidth(root, "overview");
          bindKeys(change.config.keys.quota, change.config.keys.palette);
        }
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();

    const scrollY = (start.saved as SavedView | undefined)?.scrollY;
    if (typeof scrollY === "number") root.scrollTop = scrollY;
    return {
      snapshot: (): SavedView => ({ scrollY: root.scrollTop }),
      restored: Promise.resolve(),
    };
  }

  return {
    title: () => "Quota",
    view,
    live: () => ({ json, notice, open: [...open], span, shift }),
    snapshot: (): SavedBuffer => ({ open: [...open], span }),
    changed: (change) => {
      // The server sends each answer, and the error of a failed fetch.
      if (change?.type === "quota") {
        json = store.quota;
        notice = store.quotaError ?? "";
        update();
      }
      for (const view of views) view.changed(change);
    },
  };
}
