// The Routing (Pace plane) section on the /quota page: renders the 2D
// used-vs-elapsed map of the week, the per-pool toggles and account consoles,
// and the collapsible rules explainer. Mounted inside quota.ts below Windows.

import { errorMessage } from "../shared/errors.ts";
import {
  isAuthError,
  poolName,
  proxyErrorMessage,
  type QuotaAccount,
  type QuotaJson,
  type QuotaSession,
  quotaTime,
} from "../view/quota.ts";
import {
  type AccountPolicyDecision,
  CREDITS_WARNING,
  fableQuota,
  OVERRIDE_PRIORITIES,
  POLICY_CONSTRAINTS,
  POLICY_RULES,
  POLICY_TIERS,
  type PolicyLookaheadPace,
  type PolicyOverride,
  type PolicySimulation,
  type PolicyTrailPoint,
  type PoolEventSummary,
  type PoolPolicyRuntime,
  type PoolPolicyView,
  paceAvailable,
  type QuotaPolicyEvent,
  type QuotaPolicyRequest,
  type QuotaPolicyView,
  routingDrift,
  simulateQuotaPolicy,
} from "../view/quota-policy.ts";
import { esc } from "./html.ts";
import { echo } from "./keyboard.ts";
import { store } from "./store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_AHEAD_HOURS = 240;
const PLANE_WIDTH_KEY = "ama-quota-plane-width";
const MIN_PLANE_PX = 280;
const MIN_CONSOLE_PX = 280;

const PACES: readonly {
  id: PolicyLookaheadPace;
  label: string;
  title: string;
}[] = [
  { id: "idle", label: "idle", title: "Clock only — assumes no further usage" },
  {
    id: "recent",
    label: "24 h",
    title: "Last 24 hours pace, routed through this policy",
  },
  {
    id: "window",
    label: "week",
    title: "This week's pace so far, routed through this policy",
  },
  {
    id: "usual",
    label: "usual",
    title: "Usual week pace by hour of week, routed through this policy",
  },
];

const X = (e: number) => e * 100;
const Y = (u: number) => 100 - Math.min(1, u) * 100;
/** Inset so dot centers (r = 2.1 + stroke) never cross the 0..100 plot edges. */
const DOT_PAD = 3;
const clampDot = (v: number) => Math.min(100 - DOT_PAD, Math.max(DOT_PAD, v));
const dotX = (e: number) => clampDot(X(e));
const dotY = (u: number) => clampDot(Y(u));
/** Row of the -2 band, above 100%. */
const BAND_Y = -5.5;
/** Width of one character of the map's labels, in SVG units. */
const CH = 1.38;

const pct = (v: number) => `${Math.round(v * 100)}%`;
const sign = (p: number | null | undefined): string =>
  p === null || p === undefined
    ? "—"
    : p > 0
      ? `+${p}`
      : p < 0
        ? `−${-p}`
        : "0";
const shortName = (label: string): string =>
  label.includes("@") ? label.replace(/@.*?(\s|$)/, "$1").trim() : label;
const tierOf = (priority: number | null) =>
  POLICY_TIERS.find((t) => t.priority === priority) ?? null;

function dur(ms: number): string {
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

function ago(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  return d < 45_000 ? "just now" : `${dur(d)} ago`;
}

/** What an override says in a row and in its open readout, such as "Manual +2 until Fri 01:00". */
function overrideText(
  o: PolicyOverride,
  p: PoolPolicyView,
  now: number,
): string {
  const until =
    o.until === null ? "until removed" : `until ${quotaTime(o.until, now)}`;
  const waits = p.enabled && p.eligible ? "" : ", waits for routing on";
  return `Manual ${sign(o.priority)} ${until}${waits}`;
}

/**
 * The sessions that the proxy last served from `account`, as the server
 * matched them to agents: each open agent's as a link to its page, with its
 * model and its last request, then each closed agent's, marked so, and the
 * sessions without an agent, such as a harness that an agent ran itself, as
 * a count whose title names their models.
 */
function sessionMatchesGroup(model: string, group: string): boolean {
  const m = model.toLowerCase();
  if (group === "gemini") return m.startsWith("gemini-");
  if (group === "claude") return !m.startsWith("gemini-");
  return m.startsWith(`${group}-`);
}

function sessionsLine(
  d: AccountPolicyDecision,
  sessions: readonly QuotaSession[],
  now: number,
): string {
  const account = d.accountId ?? d.id;
  const served = sessions.filter(
    (s) =>
      s.account === account &&
      (!d.group || sessionMatchesGroup(s.model, d.group)),
  );
  if (!served.length) return "";
  const linked = (closed: boolean) =>
    served.flatMap(({ agent, model, at }) =>
      agent?.closed === closed
        ? [
            `<a href="${esc(agent.address)}">${esc(agent.name)}</a> <span class="dim">(${closed ? "closed, " : ""}${esc(model)}, ${esc(ago(at, now))})</span>`,
          ]
        : [],
    );
  const loose = served.filter((s) => !s.agent);
  const title = loose.map((s) => `${s.model}, ${ago(s.at, now)}`).join("\n");
  const shown = [
    ...linked(false),
    ...linked(true),
    ...(loose.length
      ? [`<span title="${esc(title)}">${loose.length} without an agent</span>`]
      : []),
  ];
  return `<p class="sessions">Sessions: ${shown.join(", ")}.</p>`;
}

const plural = (n: number, word: string, words = `${word}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? word : words}`;
/** Credits, to the cent that the log records changes by. */
const credits = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/**
 * The pools whose routing is on but stopped applying. The page checks each
 * pool's deadline itself, since a server that stopped applying may also
 * stop sending new answers.
 */
export function stalePools(
  policy: QuotaPolicyView | undefined,
  now: number,
): PoolPolicyView[] {
  return (policy?.pools ?? []).filter(
    (p) => p.stale || (p.staleAt !== null && now >= p.staleAt),
  );
}

/**
 * What CLIProxyAPI says of its routing, on one line, and whether it differs
 * from what the policy assumes: weighted round-robin among tied accounts,
 * and session affinity that keeps a chat on its cached account for hours.
 */
function proxyReadout(
  policy: QuotaPolicyView | undefined,
  anyOn: boolean,
): { text: string; drift: string[]; title: string } {
  const r = policy?.proxyRouting;
  const unknown = !r || Boolean(r.error) || r.strategy === null;
  const ttl = r?.sessionAffinityTtlMs ?? null;
  const shown = anyOn ? routingDrift(r) : [];
  const text = unknown
    ? "Proxy: unknown"
    : `Proxy: ${r.strategy} · affinity ${r.sessionAffinity === true ? (ttl === null ? "on" : dur(ttl)) : r.sessionAffinity === false ? "off" : "unknown"}`;
  const title = [
    "CLIProxyAPI's routing, from GET /v0/management/config.",
    r?.error ? `Error: ${r.error}` : "",
    shown.length
      ? `Routing is on, and ${shown.join("; ")}.`
      : anyOn
        ? "It matches what the routing policy assumes."
        : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, drift: shown, title };
}

/** A pool's events of the last 7 days on one line, or "" without any while its routing is off. */
function eventLine(
  e: PoolEventSummary | undefined,
  enabled: boolean,
  eligible = true,
): string {
  const any =
    e &&
    ((eligible && e.patches) ||
      e.credentialCooldowns ||
      e.modelCooldowns ||
      (e.creditsSpent ?? 0) > 0);
  if (!e || (!any && !enabled)) return "";
  const parts = [
    eligible ? plural(e.patches, "patch", "patches") : "",
    eligible || e.credentialCooldowns
      ? plural(e.credentialCooldowns, "cooldown")
      : "",
    e.modelCooldowns ? plural(e.modelCooldowns, "model cooldown") : "",
    e.creditsSpent !== null && e.creditsSpent > 0
      ? `${credits(e.creditsSpent)} credits spent`
      : "",
  ].filter(Boolean);
  return parts.length ? `Last 7 d: ${parts.join(" · ")}` : "";
}

/** What a routing event did, in a few words. */
function eventWhat(e: QuotaPolicyEvent, now: number): string {
  if (e.kind === "patch") {
    const was = (e.fromExcluded ?? []).join(", ");
    const to = (e.toExcluded ?? []).join(", ");
    const priority =
      e.fromPriority === e.toPriority
        ? ""
        : `priority ${sign(e.fromPriority)} → ${sign(e.toPriority)}`;
    const excluded =
      e.toExcluded === undefined || was === to
        ? ""
        : to
          ? `excludes ${to}`
          : `clears ${was || "exclusions"}`;
    return [priority, excluded].filter(Boolean).join(", ") || "patch";
  }
  if (e.kind === "held")
    return `policy ${sign(e.fromPriority)} → ${sign(e.toPriority)}, held at ${sign(e.override)} by the override`;
  if (e.kind === "cooldown")
    return `${e.scope === "model" ? `${e.model ?? "model"} cooldown` : "cooldown"} until ${quotaTime(e.retryAt, now)}`;
  if (e.unlimited) return "credits unlimited";
  return e.delta === null
    ? `credits ${credits(e.balance)}`
    : `credits ${e.delta < 0 ? "−" : "+"}${credits(Math.abs(e.delta))}, ${credits(e.balance)} left`;
}

/** Why the event happened, when it says. */
const eventWhy = (e: QuotaPolicyEvent): string =>
  e.kind === "credits" ? "" : (e.reason ?? "");

interface PoolStateSummary {
  key:
    | "quiet"
    | "busy"
    | "error"
    | "pending"
    | "live"
    | "resetting"
    | "preview";
  label: string;
  word: string;
  line: string;
}

function poolState(
  pool: PoolPolicyView,
  busy: string | null,
): PoolStateSummary {
  const label = !pool.eligible
    ? "Pace only"
    : pool.enabled
      ? "Live"
      : pool.resetPending
        ? "Turning off"
        : "Preview";
  const r = poolStateOf(pool, busy);
  return {
    ...r,
    label:
      r.key === "busy"
        ? "Applying"
        : r.key === "error"
          ? "Apply failed"
          : label,
  };
}

function poolStateOf(
  pool: PoolPolicyView,
  busy: string | null,
): Omit<PoolStateSummary, "label"> {
  if (!pool.eligible)
    return {
      key: "quiet",
      word: "nothing to route",
      line: pool.ineligibleReason ?? "Not eligible",
    };
  const n = pool.pendingChanges;
  if (busy === pool.provider || busy === "all")
    return {
      key: "busy",
      word: "applying",
      line: "Asking the providers and setting priorities…",
    };
  if (pool.enabled && pool.lastError)
    return {
      key: "error",
      word: "apply failed",
      line: `The last apply failed: ${pool.lastError}.`,
    };
  if (pool.enabled)
    return n
      ? {
          key: "pending",
          word: `${n} to set`,
          line: `${n} ${n === 1 ? "priority waits" : "priorities wait"} for the next apply.`,
        }
      : {
          key: "live",
          word: "in sync",
          line: "Every account has its tier's priority.",
        };
  if (pool.resetPending)
    return {
      key: "resetting",
      word: `${n} to reset`,
      line: `Turning off: ${n} ${n === 1 ? "account goes" : "accounts go"} back to 0 at the next apply.`,
    };
  return n
    ? {
        key: "preview",
        word: `${n} would change`,
        line: `Turning on would set ${n} of ${pool.accounts.length} accounts.`,
      }
    : {
        key: "preview",
        word: "would change nothing",
        line: "Turning on would change no priority now.",
      };
}

function nextPriority(d: AccountPolicyDecision): number | null {
  if (d.action === "set" || d.action === "reset") return d.targetPriority;
  if (d.action === "would-set") return d.recommendedPriority;
  return null;
}

function shortWarning(d: AccountPolicyDecision, acc?: QuotaAccount): string {
  if (d.warnings.includes(CREDITS_WARNING))
    return "On credits: its bound chats stay, new sessions go elsewhere.";
  if (acc && acc.weight !== null && acc.weight !== undefined && acc.weight <= 0)
    return `Weight ${acc.weight} in the proxy keeps all sessions away; ama leaves weight alone.`;
  return d.warnings[0] ?? "";
}

function wakeCause(
  pool: PoolPolicyView,
  byId: Map<string, QuotaAccount>,
  now: number,
): string | null {
  if (!pool.nextWakeAt) return null;
  const at = pool.nextWakeAt - POLICY_RULES.wakeAfterResetMs;
  const before = pool.nextWakeAt + POLICY_RULES.preResetWakeMs;
  for (const d of pool.accounts) {
    const acc = byId.get(d.id);
    const who = shortName(d.label);
    if (acc?.coolingUntil === at)
      return `a minute after ${who}'s cooldown ends`;
    if (d.weekly?.resetAt === at) return `a minute after ${who}'s week resets`;
    if (d.weekly?.resetAt === before)
      return `${dur(POLICY_RULES.preResetWakeMs)} before ${who}'s week resets, so the history keeps the week's last use`;
    const fable = acc ? fableQuota(acc, now)?.resetAt : null;
    // Fable's week, or its cooldown for quota, which ends with it.
    if (fable === at) return `a minute after ${who}'s Fable quota resets`;
    if (fable === before)
      return `${dur(POLICY_RULES.preResetWakeMs)} before ${who}'s Fable quota resets`;
    if (d.short?.resetAt === at)
      return `a minute after ${who}'s ${d.short.name} window resets`;
  }
  return null;
}

interface TraceStep {
  hit: boolean;
  text: string;
  result: string | null;
}

function trace(
  d: AccountPolicyDecision,
  p: PoolPolicyView,
  acc: QuotaAccount | undefined,
  t: number,
): TraceStep[] {
  const R = POLICY_RULES;
  const w = d.weekly;
  const s = d.short;
  const steps: TraceStep[] = [];
  const add = (hit: boolean, text: string, result: string | null) =>
    steps.push({ hit, text, result });

  if (d.tier === "disabled") {
    add(true, "Disabled in CLIProxyAPI", "skip");
    return steps;
  }
  const cooling = Boolean(acc?.coolingUntil && acc.coolingUntil > t);
  add(
    cooling,
    cooling && acc?.coolingUntil
      ? `In cooldown until ${quotaTime(acc.coolingUntil, t)}`
      : "Not in cooldown",
    cooling ? "−2" : null,
  );
  if (cooling) return steps;

  if (d.tier === "hold") {
    const proxyErr = acc ? proxyErrorMessage(acc, t) : null;
    let text: string;
    if (acc && isAuthError(acc, t) && proxyErr) {
      text = `Proxy auth error: ${proxyErr}`;
    } else if (acc?.error && acc.observedAt !== null) {
      text = `No answer for ${dur(t - acc.observedAt)}: ${acc.error}, older than ${dur(R.staleErrorMs)}`;
    } else if (acc?.error) {
      text = `No quota numbers: ${acc.error}`;
    } else if (proxyErr) {
      text = `Proxy error: ${proxyErr}`;
    } else {
      text = "No numbers yet";
    }
    add(true, text, `hold ${sign(d.currentPriority)}`);
    return steps;
  }
  add(
    false,
    acc?.error && acc.observedAt !== null
      ? `Numbers ${dur(t - acc.observedAt)} old, fresh enough`
      : "Fresh numbers",
    null,
  );

  const over = Boolean((w && w.used >= 1) || (s && s.used >= 1));
  add(
    over,
    w && w.used >= 1
      ? `Week at ${pct(w.used)}`
      : s && s.used >= 1
        ? `${s.name} at ${pct(s.used)}`
        : "Under 100% in every window",
    over ? "−2" : null,
  );
  if (over) return steps;

  const nearW = Boolean(
    w &&
      w.used >= R.nearWeekly &&
      w.elapsed !== null &&
      w.elapsed < R.nearWeekly,
  );
  add(
    nearW,
    w
      ? `Week ${pct(w.used)} used at ${pct(w.elapsed ?? 0)} elapsed: ${nearW ? "past" : "under"} the ${pct(R.nearWeekly)} cut`
      : "No weekly window",
    nearW ? "−1" : null,
  );
  if (nearW) return steps;

  const nearS = Boolean(
    s &&
      s.used >= R.shortNear &&
      s.timeLeftMs !== null &&
      s.timeLeftMs > R.shortNearMinLeftMs,
  );
  add(
    nearS,
    s
      ? s.resetAt && s.timeLeftMs !== null
        ? `${s.name} at ${pct(s.used)} with ${dur(s.timeLeftMs)} left (guard: ${pct(R.shortNear)}, > ${dur(R.shortNearMinLeftMs)})`
        : `${s.name} idle`
      : "No short window",
    nearS ? "−1" : null,
  );
  if (nearS) return steps;

  const min5h = p.minLive5h;
  const valveGap = min5h !== null && s?.resetAt ? s.used - min5h : null;
  const valveHit = Boolean(
    min5h !== null &&
      s?.resetAt &&
      s.used >= R.shortValveMin &&
      valveGap !== null &&
      valveGap >= R.shortValveGap &&
      s.timeLeftMs !== null &&
      s.timeLeftMs > R.shortNearMinLeftMs,
  );
  if (min5h !== null && s?.resetAt) {
    add(
      valveHit,
      `${s.name} pressure valve: ${pct(s.used)} vs ${pct(min5h)} coolest peer (triggers ≥ ${pct(R.shortValveMin)} and +${Math.round(R.shortValveGap * 100)} pts)`,
      valveHit ? "−1" : null,
    );
    if (valveHit) return steps;
  }

  const u2Need = d.currentPriority >= 2 ? R.urgency2Exit : R.urgency2Enter;
  const u1Need = d.currentPriority >= 1 ? R.urgency1Exit : R.urgency1Enter;
  const shortUsed = s?.resetAt ? s.used : 0;
  const activeW = Boolean(w && w.resetAt !== null && w.urgency !== null);
  const wants2 = activeW && (w?.urgency ?? 0) >= u2Need;
  const wants1 = activeW && (w?.urgency ?? 0) >= u1Need;
  const fable = acc ? fableQuota(acc, t) : null;
  const fableCap = Boolean(
    fable && fable.used >= R.nearWeekly && !d.recommendedExcludedModels,
  );
  if (fable) {
    add(
      fableCap,
      d.recommendedExcludedModels
        ? `${fable.detail}: Fable excluded here, other models use the shared week`
        : fableCap
          ? `${fable.detail}: no promotion above 0`
          : fable.detail,
      null,
    );
  }

  add(
    wants2 || wants1,
    activeW && w !== null && w.urgency !== null
      ? `Required pace ${w.urgency.toFixed(2)}× (+2 at ${u2Need}×${d.currentPriority >= 2 ? " stay" : ""}, +1 at ${u1Need}×${d.currentPriority >= 1 ? " stay" : ""})`
      : "No active weekly pace",
    null,
  );
  if (wants2 && w) {
    const shortOk = shortUsed < R.shortPromote2Max;
    const allows = shortOk && !fableCap;
    add(
      true,
      `${s ? `${s.name} at ${pct(shortUsed)}` : "No short window"}: ${shortOk ? "under" : "at or past"} ${pct(R.shortPromote2Max)}${allows ? ", promotes to +2" : ", holds promotion at 0"}`,
      allows ? "+2" : "0",
    );
    return steps;
  }
  if (wants1 && w) {
    const shortOk = shortUsed < R.shortPromote1Max;
    const allows = shortOk && !fableCap;
    add(
      true,
      `${s ? `${s.name} at ${pct(shortUsed)}` : "No short window"}: ${shortOk ? "under" : "at or past"} ${pct(R.shortPromote1Max)}${allows ? ", promotes to +1" : ", holds promotion at 0"}`,
      allows ? "+1" : "0",
    );
    return steps;
  }

  const isIdle = !w || (w.resetAt === null && w.used === 0);
  if (isIdle && p.declusterActive) {
    add(
      true,
      `Idle account would cluster within ${Math.round(R.declusterSepMs / HOUR)} h of another reset while peers have room`,
      "−1",
    );
    return steps;
  }

  add(true, "Nothing urgent", "0");
  return steps;
}

interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
}

interface Pos {
  x: number;
  y: number;
  cool: boolean;
  fresh: boolean;
}

function position(
  d: AccountPolicyDecision,
  acc: QuotaAccount | undefined,
  t: number,
): Pos {
  const w = d.weekly;
  const cool = Boolean(acc?.coolingUntil && acc.coolingUntil > t);
  if (!w || w.elapsed === null)
    return { x: DOT_PAD, y: 100 - DOT_PAD, fresh: true, cool };
  const out = cool || w.used >= 1;
  return {
    x: dotX(w.elapsed),
    y: out ? BAND_Y : dotY(w.used),
    cool,
    fresh: false,
  };
}

function place(
  pos: Pos,
  width: number,
  obstacles: Box[],
  ts: number,
  ds: number,
): { x: number; y: number; box: Box } {
  const band = pos.y < 0;
  const area: Box = band
    ? { l: 1, r: 99, t: -10.5, b: -0.5 }
    : { l: 1, r: 99, t: 1, b: 99 };
  const top = 2.3 * ts;
  const bot = 0.7 * ts;
  const at = (x: number, y: number) => ({
    x,
    y,
    box: { l: x, r: x + width, t: y - top, b: y + bot },
  });
  const dx = (band ? 4.2 : 4.4) * ds;
  const dxDiag = 3.4 * ds;
  const midY = 0.9 * ts;
  const tries = band
    ? [
        at(pos.x + dx, pos.y + midY),
        at(pos.x - dx - width, pos.y + midY),
        at(pos.x + dxDiag, pos.y - 2.2 * ts),
        at(pos.x - dxDiag - width, pos.y - 2.2 * ts),
        at(pos.x + dxDiag, pos.y + 4 * ts),
        at(pos.x - dxDiag - width, pos.y + 4 * ts),
      ]
    : [
        at(pos.x + dx, pos.y + midY),
        at(pos.x - dx - width, pos.y + midY),
        at(pos.x + dxDiag, pos.y - 3.6 * ds),
        at(pos.x + dxDiag, pos.y + 3.2 * ds + 2.2 * ts),
        at(pos.x - dxDiag - width, pos.y - 3.6 * ds),
        at(pos.x - dxDiag - width, pos.y + 3.2 * ds + 2.2 * ts),
      ];
  const cost = (c: { box: Box }) => {
    const o = c.box;
    if (o.l < area.l || o.r > area.r || o.t < area.t || o.b > area.b)
      return 1e6;
    let sum = 0;
    for (const b of obstacles) {
      const w = Math.min(o.r, b.r) - Math.max(o.l, b.l);
      const h = Math.min(o.b, b.b) - Math.max(o.t, b.t);
      if (w > 0 && h > 0) sum += w * h;
    }
    return sum;
  };
  let best = tries[0] as { x: number; y: number; box: Box };
  let bestCost = Number.POSITIVE_INFINITY;
  for (const c of tries) {
    const k = cost(c);
    if (k === 0) return c;
    if (k < bestCost) {
      best = c;
      bestCost = k;
    }
  }
  if (bestCost >= 1e6) {
    const cx = Math.min(
      Math.max(best.x, area.l),
      Math.max(area.l, area.r - width),
    );
    const cy = Math.min(Math.max(best.y, area.t + top), area.b - bot);
    return at(cx, cy);
  }
  return best;
}

/** Static HTML for "The rules" disclosure; mounted once so periodic renders never collapse it. */
export function routingRulesMarkup(): string {
  const pretty = (x: string) => x.replaceAll(">=", "≥").replaceAll("<=", "≤");
  const swatch: Record<string, string> = {
    expiring: "color-mix(in oklab, var(--done) 30%, transparent)",
    behind: "color-mix(in oklab, var(--done) 14%, transparent)",
    normal: "color-mix(in oklab, var(--mark-soft) 60%, transparent)",
    near: "color-mix(in oklab, var(--needs) 20%, transparent)",
    over: "color-mix(in oklab, var(--blocked) 18%, transparent)",
  };
  return `<details class="rules" id="routing-rules"><summary>The rules <span>five tiers on the map, and why it is safe to leave on</span></summary>
    <div class="rules-body">
      <div><h5>A new session goes to the highest tier with room</h5>${POLICY_TIERS.map(
        (t) =>
          `<div class="rr t-${t.tier}"><span class="sw" style="background:${swatch[t.tier] ?? ""}"></span><span class="n">${sign(t.priority)}</span><b>${esc(t.label)}</b><p>${esc(pretty(t.condition))}</p></div>`,
      ).join("")}</div>
      <div><h5>What it never does — and why</h5>${POLICY_CONSTRAINTS.map(
        (c) =>
          `<div class="rr con-rule"><b>${esc(c.title)}</b><p>${esc(pretty(c.detail))}</p></div>`,
      ).join("")}</div>
    </div></details>`;
}

function runtimeFrom(json: QuotaJson): Record<string, PoolPolicyRuntime> {
  const runtime: Record<string, PoolPolicyRuntime> = {};
  for (const p of json.policy?.pools ?? []) {
    const accountErrors: Record<string, string> = {};
    const managedExclusions: Record<string, string[]> = {};
    const overrides: Record<string, PolicyOverride> = {};
    for (const d of p.accounts) {
      if (d.lastError) accountErrors[d.id] = d.lastError;
      if (d.managedExcludedModels)
        managedExclusions[d.id] = d.managedExcludedModels;
      if (d.override) overrides[d.id] = d.override;
    }
    runtime[p.provider] = {
      enabled: p.enabled,
      resetPending: p.resetPending,
      lastAppliedAt: p.lastAppliedAt,
      lastError: p.lastError,
      accountErrors,
      managedExclusions,
      overrides,
    };
  }
  return runtime;
}

/** Evaluates or simulates a QuotaPolicyView at `now + aheadMs`, preserving live runtime flags. */
function simulateAt(
  json: QuotaJson,
  now: number,
  aheadMs: number,
  pace: PolicyLookaheadPace,
): PolicySimulation {
  if (aheadMs === 0 && json.policy) {
    return {
      at: now,
      pace,
      view: json.policy,
      accounts: json.accounts,
      trails: {},
      missingPacePools: [],
    };
  }
  return simulateQuotaPolicy(json, runtimeFrom(json), now, aheadMs, pace);
}

/** Sends a toggle, an apply, or an account's override to POST /api/quota/policy. */
export async function postQuotaPolicy(
  body: QuotaPolicyRequest,
  signal: AbortSignal,
): Promise<QuotaPolicyView> {
  const res = await fetch("/api/quota/policy", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = (await res.json().catch(() => undefined)) as
    | { ok?: boolean; policy?: QuotaPolicyView; error?: string }
    | undefined;
  if (!res.ok || !reply?.policy) {
    throw new Error(reply?.error ?? `HTTP ${res.status}`);
  }
  return reply.policy;
}

export interface RoutingViewHandle {
  render(json: QuotaJson | null, now: number): void;
}

/**
 * Mounts the Routing (Pace plane) section into `section` inside a quota view.
 * Keeps filter, look-ahead, selection, and in-flight POST state local to the
 * view, while "The rules" lives in a sibling element that never re-renders.
 */
export function mountRoutingSection(
  root: HTMLElement,
  section: HTMLElement,
  container: HTMLElement,
  signal: AbortSignal,
  onApplied: () => void,
): RoutingViewHandle {
  let latest: QuotaJson | null = null;
  let filter = "all";
  let ahead = 0;
  let pace: PolicyLookaheadPace = "recent";
  let selectedId: string | null = null;
  let hoverId: string | null = null;
  let busy: string | null = null;
  /** What Robert typed into an account's capacity field and has not sent yet, which a render keeps. */
  let capacityDraft: { account: string; value: string } | null = null;
  let byKeys = false;
  let planeWidth: number | null = (() => {
    try {
      const raw = localStorage.getItem(PLANE_WIDTH_KEY);
      const n = raw ? Number(raw) : Number.NaN;
      return Number.isFinite(n) && n >= MIN_PLANE_PX ? Math.round(n) : null;
    } catch {
      return null;
    }
  })();

  const applyPlaneWidth = (px: number | null, persist = false) => {
    planeWidth = px;
    if (px === null) section.style.removeProperty("--plane-w");
    else section.style.setProperty("--plane-w", `${px}px`);
    if (persist) {
      try {
        if (px === null) localStorage.removeItem(PLANE_WIDTH_KEY);
        else localStorage.setItem(PLANE_WIDTH_KEY, String(px));
      } catch {
        // Ignore storage errors in restricted contexts.
      }
    }
  };
  applyPlaneWidth(planeWidth);

  const clampPlaneWidth = (px: number): number => {
    const deck = container.querySelector<HTMLElement>(".deck");
    const max = deck
      ? Math.max(MIN_PLANE_PX, deck.clientWidth - MIN_CONSOLE_PX - 7)
      : 900;
    return Math.round(Math.min(max, Math.max(MIN_PLANE_PX, px)));
  };

  const header = root.querySelector<HTMLElement>(".top");
  const measure = () => {
    if (header) root.style.setProperty("--top-h", `${header.offsetHeight}px`);
  };
  if (header && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(measure);
    ro.observe(header);
    signal.addEventListener("abort", () => ro.disconnect());
  }

  const uid = `qp-${Math.random().toString(36).slice(2, 7)}`;
  container.innerHTML = `
    <h2 class="section">Routing <span class="what" data-slot="states"></span>
      <span class="end" data-slot="apply"></span></h2>
    <p class="proxy-line" data-slot="proxy"></p>
    <div class="deck">
      <div class="plane-col">
        <div class="ctl-bar">
          <span class="ctl" role="group" aria-label="Pools on the map and in the list" data-slot="filter"></span>
          <span class="ctl" role="group" aria-label="Look-ahead pace" data-slot="pace"></span>
          <span class="ctl ahead-ctl">
            <label class="lab" for="${uid}-ahead">look ahead</label>
            <input type="range" class="ahead-range" id="${uid}-ahead" min="0" max="${MAX_AHEAD_HOURS}" step="1" value="0" title="Scrub forward up to 10 days under the chosen pace; double-click to reset to now">
            <span class="ahead-val" data-slot="ahead-val">now</span>
          </span>
        </div>
        <div data-slot="plane"></div>
        <p class="ahead-note" data-slot="ahead-note" hidden></p>
        <div class="key"><span><i class="k-ring"></i>ring: 5-hour window</span><span><i class="k-gate"></i>holds promotion, 35%/50%</span><span><i class="k-hot"></i>parks at −1, 65% or +25 pts</span><span><i class="k-band"></i>top band: 100% used or cooling down</span></div>
        <p class="hint" data-slot="hint">Pick a dot or a row: its row opens with the checks the policy ran.</p>
      </div>
      <div class="deck-split" role="separator" aria-orientation="vertical" aria-label="Resize pace plane and account list" tabindex="0" title="Drag to resize; double-click to reset"></div>
      <div class="console-col" data-slot="consoles"></div>
    </div>
    <details class="events-box" data-slot="events-box" hidden><summary>Routing log <span data-slot="events-note"></span></summary>
      <ol class="events" data-slot="events"></ol></details>`;

  const slot = <T extends HTMLElement = HTMLElement>(name: string) =>
    container.querySelector(`[data-slot="${name}"]`) as T;
  const statesEl = slot("states");
  const applyEl = slot("apply");
  const filterEl = slot("filter");
  const paceEl = slot("pace");
  const aheadInput = container.querySelector(
    `#${uid}-ahead`,
  ) as HTMLInputElement;
  const aheadValEl = slot("ahead-val");
  const aheadNoteEl = slot("ahead-note");
  const planeEl = slot("plane");
  const hintEl = slot("hint");
  const consolesEl = slot("consoles");
  const proxyEl = slot("proxy");
  const eventsBox = slot("events-box");
  const eventsNote = slot("events-note");
  const eventsEl = slot("events");
  /** The pools that stopped applying, and the live pools with what the look-ahead leaves out, by provider. */
  let stale = new Set<string>();
  let live = new Map<string, PoolPolicyView>();

  let lastPlaneW = 0;
  let lastPlaneArgs: {
    decisions: { p: PoolPolicyView; d: AccountPolicyDecision }[];
    trails: Record<string, PolicyTrailPoint[][]>;
    byId: Map<string, QuotaAccount>;
    now: number;
  } | null = null;

  const planeScales = () => {
    const w = planeEl.clientWidth || 480;
    return {
      ts: Math.max(0.32, Math.min(1, 480 / w)),
      ds: Math.max(0.48, Math.min(1, 620 / w)),
    };
  };

  if (typeof ResizeObserver !== "undefined") {
    const planeRo = new ResizeObserver(() => {
      const w = Math.round(planeEl.clientWidth);
      if (!w || Math.abs(w - lastPlaneW) < 8) return;
      lastPlaneW = w;
      if (lastPlaneArgs) {
        planeEl.innerHTML = plane(
          lastPlaneArgs.decisions,
          lastPlaneArgs.trails,
          lastPlaneArgs.byId,
          lastPlaneArgs.now,
        );
      }
    });
    planeRo.observe(planeEl);
    signal.addEventListener("abort", () => planeRo.disconnect());
  }

  function render(json: QuotaJson | null, now: number): void {
    latest = json;
    if (!json?.accounts.length) {
      section.hidden = true;
      return;
    }
    section.hidden = false;

    // A text field keeps its focus and cursor also after a click, since
    // keys typed after the render would run the page's commands.
    const active = document.activeElement;
    const owned =
      // The plane's dots are SVG elements.
      (active instanceof HTMLElement || active instanceof SVGElement) &&
      container.contains(active)
        ? active
        : null;
    const field =
      owned instanceof HTMLInputElement && owned.type === "text" ? owned : null;
    const cursor = field && {
      start: field.selectionStart,
      end: field.selectionEnd,
    };
    const activeFocus = byKeys || field ? owned?.dataset.focus : undefined;

    if (!paceAvailable(json, pace, now)) {
      pace = paceAvailable(json, "recent", now) ? "recent" : "window";
    }
    const sim = simulateAt(json, now, ahead, pace);
    const view = sim.view;
    const byId = new Map(sim.accounts.map((a) => [a.id, a]));
    const eligible = view.pools.filter((p) => p.eligible);
    const shownPools = view.pools.filter(
      (p) =>
        p.eligible || p.accounts.some((d) => !d.disabled && d.weekly !== null),
    );
    const quiet = view.pools.filter((p) => !shownPools.includes(p));

    if (filter !== "all" && !shownPools.some((p) => p.provider === filter)) {
      filter = "all";
    }
    const decisions = shownPools.flatMap((p) =>
      p.accounts.map((d) => ({ p, d })),
    );
    if (
      selectedId &&
      !decisions.some(
        (x) =>
          x.d.id === selectedId &&
          (filter === "all" || x.p.provider === filter),
      )
    ) {
      selectedId = null;
    }

    stale = new Set(stalePools(json.policy, now).map((p) => p.provider));
    live = new Map(json.policy?.pools.map((p) => [p.provider, p]));
    const states = eligible.length
      ? eligible
          .map((p) =>
            stale.has(p.provider)
              ? `<span class="tight">${esc(poolName(p.provider))} stale</span>`
              : esc(
                  `${poolName(p.provider)} ${poolState(p, busy).label.toLowerCase()}`,
                ),
          )
          .join(", ")
      : "no multi-account pools";

    const hasActiveWork = eligible.some((p) => p.enabled || p.resetPending);

    statesEl.innerHTML = `${states}${view.nextWakeAt ? `, next check ${esc(quotaTime(view.nextWakeAt, now))}` : ""}`;
    const proxy = proxyReadout(
      json.policy,
      eligible.some((p) => p.enabled),
    );
    proxyEl.textContent = `${proxy.text}${proxy.drift.length ? " · differs from what routing assumes" : ""}`;
    proxyEl.title = proxy.title;
    proxyEl.classList.toggle("drift", proxy.drift.length > 0);
    renderEvents(json.policy?.recentEvents ?? [], now);
    applyEl.innerHTML = `<button type="button" class="tool" data-act="apply" data-focus="apply" ${busy || ahead || !hasActiveWork ? "disabled" : ""} title="${hasActiveWork ? "Fetch fresh quota and apply priorities to CLIProxyAPI now" : "Enable routing on at least one pool first"}">${busy === "all" ? `<span class="spin"></span> applying` : "Apply now"}</button>`;
    filterEl.innerHTML = `<span class="lab">show</span>${[
      "all",
      ...shownPools.map((p) => p.provider),
    ]
      .map(
        (k) =>
          `<button type="button" class="tool" data-filter="${esc(k)}" data-focus="f-${esc(k)}" aria-pressed="${filter === k}">${k === "all" ? "all" : esc(poolName(k))}</button>`,
      )
      .join("")}`;

    paceEl.innerHTML = `<span class="lab">pace</span>${PACES.map((p) => {
      const ok = paceAvailable(json, p.id, now);
      return `<button type="button" class="tool" data-pace="${p.id}" data-focus="p-${p.id}" aria-pressed="${pace === p.id}" ${ok ? "" : "disabled"} title="${esc(ok ? p.title : `${p.title} (needs more history)`)}">${esc(p.label)}</button>`;
    }).join("")}`;

    const aheadHours = Math.round(ahead / HOUR);
    if (aheadInput.value !== String(aheadHours)) {
      aheadInput.value = String(aheadHours);
    }
    aheadValEl.textContent = ahead ? `+${dur(ahead)}` : "now";
    aheadNoteEl.hidden = !ahead;
    if (ahead) {
      const paceWords =
        pace === "idle"
          ? "assuming no further usage"
          : pace === "recent"
            ? "at last 24 h pace under this policy"
            : pace === "window"
              ? "at this week's pace under this policy"
              : "at usual-week pace under this policy";
      const missing = sim.missingPacePools.length
        ? ` (${sim.missingPacePools.map(poolName).join(", ")}: no ${pace} history, held idle)`
        : "";
      aheadNoteEl.innerHTML = `In ${esc(dur(ahead))}, at ${esc(quotaTime(now + ahead, now))}, ${esc(paceWords)}${esc(missing)}. <button type="button" data-ahead="0" data-focus="back">Back to now</button>`;
    } else {
      aheadNoteEl.innerHTML = "";
    }
    lastPlaneArgs = { decisions, trails: sim.trails, byId, now };
    lastPlaneW = Math.round(planeEl.clientWidth);
    planeEl.innerHTML = plane(decisions, sim.trails, byId, now);
    hintEl.hidden = Boolean(selectedId);
    const quietReason =
      quiet.length === 1
        ? quiet[0]?.accounts.every((d) => d.disabled)
          ? "No enabled accounts."
          : "No weekly quota windows."
        : "No weekly quota windows or no enabled accounts.";
    consolesEl.innerHTML = `${shownPools.map((p) => consoleOf(p, byId, now, view.evaluatedAt)).join("")}${quiet.length ? `<div class="quiet-pools">${quiet.map((p) => `<span class="dot p-${esc(p.provider)}"></span><b>${esc(poolName(p.provider))}</b>`).join(" ")}<span>${esc(quietReason)}</span></div>` : ""}`;

    measure();
    if (activeFocus) {
      const el = container.querySelector<HTMLElement>(
        `[data-focus="${CSS.escape(activeFocus)}"]`,
      );
      el?.focus();
      if (cursor && el instanceof HTMLInputElement && el.type === "text")
        el.setSelectionRange(cursor.start, cursor.end);
    }
  }

  /** The routing log: the newest events, in a disclosure that keeps its open state, since only its list renders again. */
  function renderEvents(events: QuotaPolicyEvent[], now: number): void {
    eventsBox.hidden = !events.length;
    eventsNote.textContent = `the newest ${plural(events.length, "event")}: patches, cooldowns, and credits`;
    eventsEl.innerHTML = events
      .map((e) => {
        const why = eventWhy(e);
        return `<li class="ev ev-${e.kind}"><span class="when">${esc(quotaTime(e.at, now))}</span><span class="who"><span class="dot p-${esc(e.provider)}"></span>${esc(poolName(e.provider))} · ${esc(shortName(e.label))}</span><span class="what">${esc(eventWhat(e, now))}${why ? ` <span class="why">${esc(why)}</span>` : ""}</span></li>`;
      })
      .join("");
  }

  function plane(
    decisions: { p: PoolPolicyView; d: AccountPolicyDecision }[],
    trails: Record<string, PolicyTrailPoint[][]>,
    byId: Map<string, QuotaAccount>,
    now: number,
  ): string {
    const R = POLICY_RULES;
    const { ts, ds } = planeScales();
    const ch = CH * ts;
    const rayX = (u: number) => 100 * (1 - 1 / u);
    const stay1X = rayX(R.urgency1Exit);
    const u1X = rayX(R.urgency1Enter);
    const stay2X = rayX(R.urgency2Exit);
    const u2X = rayX(R.urgency2Enter);
    const near = R.nearWeekly;
    const words = [
      { x: 1.5, y: -5.5 + 0.9 * ts, t: "−2 over limit", cls: "rl over" },
      { x: 1.5, y: 2.5 + 0.9 * ts, t: "−1 near limit", cls: "rl near" },
      {
        x: 1.5 + 15.5 * ch,
        y: 2.5 + 0.9 * ts,
        t: `${pct(near)} used before ${pct(near)} gone`,
        cls: "",
      },
      { x: 4, y: 30, t: "0 normal", cls: "rl zero" },
      {
        x: 4,
        y: 30 + 3.6 * ts,
        t: "on pace or ahead: shared by weight",
        cls: "",
      },
      { x: 22.5, y: 98.4 - 1.2 * ts, t: "+1 use first", cls: "rl up" },
      { x: 26, y: 98.4 - 4.8 * ts, t: `≥${R.urgency1Enter}×`, cls: "" },
      { x: 54, y: 98.4 - 1.2 * ts, t: "+2 use now", cls: "rl up" },
      {
        x: 54,
        y: 98.4 - 4.8 * ts,
        t: `≥${R.urgency2Enter}× pace (stays ${R.urgency2Exit}×)`,
        cls: "",
      },
    ];
    const boxes: Box[] = words.map((w) => ({
      l: w.x,
      r: w.x + w.t.length * ch * (w.cls ? 1.07 : 1),
      t: w.y - 2.4 * ts,
      b: w.y + 0.7 * ts,
    }));

    const uid = `qp-${Math.random().toString(36).slice(2, 7)}`;
    let html = `<svg class="plane" style="--ts:${ts.toFixed(4)};--ds:${ds.toFixed(4)}" viewBox="-9 -13 113 126" role="group" aria-label="Each account by the share of its week gone and used">
      <defs>
        <pattern id="${uid}-stay" width="2" height="2" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="0.5" height="2" style="fill:color-mix(in oklab, var(--done) 35%, transparent)"/></pattern>
        <pattern id="${uid}-cool" width="1.6" height="1.6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.6" height="1.6" style="fill:var(--bg)"/><rect width="0.7" height="1.6" style="fill:var(--blocked)"/></pattern>
      </defs>
      <rect class="bg" x="0" y="0" width="100" height="100"/>
      ${[25, 50, 75].map((v) => `<line class="grid" x1="${v}" y1="0" x2="${v}" y2="100"/><line class="grid" x1="0" y1="${v}" x2="100" y2="${v}"/>`).join("")}
      <polygon class="reg-stay" points="${stay1X.toFixed(2)},100 ${u1X.toFixed(2)},100 100,0" style="fill:url(#${uid}-stay)"/>
      <polygon class="reg-behind" points="${u1X.toFixed(2)},100 100,100 100,0"/>
      <polygon class="reg-expiring" points="${u2X.toFixed(2)},100 100,100 100,0"/>
      <rect class="reg-near" x="0" y="0" width="${near * 100}" height="${(1 - near) * 100}"/>
      <rect class="reg-over" x="0" y="-11" width="100" height="11"/>
      <line class="over-edge" x1="0" y1="0" x2="100" y2="0"/>
      <line class="pace" x1="0" y1="100" x2="100" y2="0"/>
      <line class="cut" x1="0" y1="${(1 - near) * 100}" x2="${near * 100}" y2="${(1 - near) * 100}"/>
      <line class="cut" x1="${near * 100}" y1="0" x2="${near * 100}" y2="${(1 - near) * 100}"/>
      <line class="cut green" x1="${u1X.toFixed(2)}" y1="100" x2="100" y2="0"/>
      <line class="cut green" x1="${stay2X.toFixed(2)}" y1="100" x2="100" y2="0" style="opacity:0.4"/>
      <line class="cut green" x1="${u2X.toFixed(2)}" y1="100" x2="100" y2="0"/>
      ${words.map((w) => `<text class="${w.cls}" x="${w.x}" y="${w.y}">${esc(w.t)}</text>`).join("")}
      <text class="rl zero" x="13" y="84" transform="rotate(-45 13 84)" style="font-weight:400">1× pace</text>
      ${[0, 25, 50, 75, 100].map((v) => `<text class="ax" x="${v}" y="${(101.2 + 3.3 * ts).toFixed(2)}" text-anchor="middle">${v}%</text>`).join("")}
      <text class="ax" x="100" y="${(101.8 + 7.2 * ts).toFixed(2)}" text-anchor="end">of the week gone →</text>
      ${[0, 50, 100].map((v) => `<text class="ax" x="-1.5" y="${(100 - v + 0.9 * ts).toFixed(2)}" text-anchor="end">${v}%</text>`).join("")}
      <text class="ax" x="${(-4.5 - 2 * ts).toFixed(2)}" y="50" transform="rotate(-90 ${(-4.5 - 2 * ts).toFixed(2)} 50)" text-anchor="middle">used ↑</text>`;

    const shown = decisions
      .filter(({ d }) => !d.disabled)
      .map((x) => ({
        ...x,
        pos: position(x.d, byId.get(x.d.accountId ?? x.d.id), now + ahead),
      }));

    const dotPad = 3.6 * ds;
    const dotBoxes: Box[] = shown.map(({ pos }) => ({
      l: pos.x - dotPad,
      r: pos.x + dotPad,
      t: pos.y - dotPad,
      b: pos.y + dotPad,
    }));
    const isBy5h = (d: AccountPolicyDecision) =>
      Boolean(
        d.short?.resetAt &&
          (d.reason.startsWith(`${d.short.name} `) ||
            d.reason.includes(`while ${d.short.name} `)),
      );
    const labels: { x: number; y: number; box: Box }[] = [];
    const order = [...shown.keys()].sort(
      (a, b) => (shown[a]?.pos.y ?? 0) - (shown[b]?.pos.y ?? 0),
    );
    for (const i of order) {
      const entry = shown[i];
      if (!entry) continue;
      const { d, pos } = entry;
      const by5h = isBy5h(d);
      const width = shortName(d.label).length * ch + (by5h ? 3.6 * ts : 0);
      const placed = place(
        pos,
        width,
        [...boxes, ...dotBoxes.filter((_, j) => j !== i)],
        ts,
        ds,
      );
      labels[i] = placed;
      boxes.push(placed.box);
    }

    const rHit = (5 * ds).toFixed(2);
    const rKb = (6.3 * ds).toFixed(2);
    const rHalo = (5.1 * ds).toFixed(2);
    const rRing = 3.4 * ds;
    const rDot = (2.1 * ds).toFixed(2);
    const rGhost = (1.4 * ds).toFixed(2);

    shown.forEach(({ p, d, pos }, i) => {
      const off = filter !== "all" && filter !== p.provider;
      const cls = [
        `acc p-${esc(p.provider)}`,
        d.tier === "hold" ? "hold" : "",
        pos.cool ? "cool" : "",
        pos.fresh ? "fresh" : "",
        off ? "dim" : "",
        d.id === selectedId ? "sel" : "",
        d.id === hoverId ? "hl" : "",
      ]
        .filter(Boolean)
        .join(" ");

      let trail = "";
      const segs = ahead ? trails[d.id] : undefined;
      const curSeg = segs?.at(-1);
      if (curSeg && curSeg.length >= 2) {
        const ptXY = (pt: PolicyTrailPoint): [number, number] =>
          pt.elapsed === null
            ? [DOT_PAD, 100 - DOT_PAD]
            : [dotX(pt.elapsed), pt.out ? BAND_Y : dotY(pt.used)];
        const pts = curSeg.map(ptXY);
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (
          first &&
          last &&
          Math.hypot(last[0] - first[0], last[1] - first[1]) > 1.2
        ) {
          const ghost =
            segs && segs.length === 1
              ? `<circle class="ghostdot" cx="${first[0].toFixed(1)}" cy="${first[1].toFixed(1)}" r="${rGhost}"/>`
              : "";
          trail = `<g class="p-${esc(p.provider)} ${off ? "dim" : ""}"><polyline class="trail" fill="none" points="${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")}"/>${ghost}</g>`;
        }
      }

      const s = d.short;
      const circ = 2 * Math.PI * rRing;
      const hot5h = Boolean(
        s?.resetAt &&
          (s.used >= R.shortNear ||
            (p.minLive5h !== null &&
              s.used >= R.shortValveMin &&
              s.used - p.minLive5h >= R.shortValveGap)),
      );
      const ring = s?.resetAt
        ? `<circle class="ring-bg" cx="${pos.x}" cy="${pos.y}" r="${rRing.toFixed(2)}"/><circle class="ring ${hot5h ? "hot" : s.used >= R.shortPromote1Max ? "gate" : ""}" cx="${pos.x}" cy="${pos.y}" r="${rRing.toFixed(2)}" stroke-dasharray="${Math.min(1, s.used) * circ} ${circ}" transform="rotate(-90 ${pos.x} ${pos.y})"/>`
        : "";
      const by5h = isBy5h(d);
      const flag = by5h
        ? `<tspan class="flag ${d.tier === "near" ? "hot" : ""}" dx="${(0.8 * ts).toFixed(2)}">5h</tspan>`
        : "";
      const spot = labels[i] ?? { x: pos.x + 4.4 * ds, y: pos.y + ts };
      const dotStyle = pos.cool ? ` style="fill:url(#${uid}-cool)"` : "";

      html += `${trail}<g class="${cls}" data-id="${esc(d.id)}" data-focus="dot-${esc(d.id)}" tabindex="${off ? -1 : 0}" role="button" aria-pressed="${d.id === selectedId}" aria-label="${esc(d.label)}: ${esc(d.reason)}"><title>${esc(d.label)}: ${esc(d.reason)}</title>
        <circle class="hit" cx="${pos.x}" cy="${pos.y}" r="${rHit}"/>
        <circle class="kb" cx="${pos.x}" cy="${pos.y}" r="${rKb}"/><circle class="halo" cx="${pos.x}" cy="${pos.y}" r="${rHalo}"/>${ring}
        <circle class="dotc"${dotStyle} cx="${pos.x}" cy="${pos.y}" r="${rDot}"/>
        <text x="${spot.x}" y="${spot.y}">${esc(shortName(d.label))}${flag}</text></g>`;
    });

    return `${html}</svg>`;
  }

  /** A pool's console; `at` is the time of its view, later than `now` while the look-ahead runs. */
  function consoleOf(
    p: PoolPolicyView,
    byId: Map<string, QuotaAccount>,
    now: number,
    at: number,
  ): string {
    const s = poolState(p, busy);
    const isBusy = s.key === "busy";
    const cause = wakeCause(p, byId, at);
    const hidden = filter !== "all" && filter !== p.provider;
    const accountCount = new Set(p.accounts.map((d) => d.accountId ?? d.id))
      .size;

    let line: string;
    if (hidden) {
      line = `${plural(accountCount, "account")} hidden by the filter. <button type="button" class="linkish" data-filter="all" data-focus="all-${esc(p.provider)}">Show all pools</button>`;
    } else if (!p.eligible) {
      line = `${esc(p.ineligibleReason ?? "Not eligible for routing")}: shown for pace only, no priority routing.`;
    } else if (p.enabled) {
      line = `${s.key === "live" ? "Every account has its tier's priority." : s.key === "pending" ? esc(s.line) : ""} ${p.lastAppliedAt ? `Applied <b>${esc(ago(p.lastAppliedAt, now))}</b>.` : ""} ${p.nextWakeAt ? `Next check <b>${esc(quotaTime(p.nextWakeAt, now))}</b>${cause ? `, ${esc(cause)}` : ""}.` : ""}`;
    } else if (p.resetPending) {
      line = "The proxy keeps these priorities until the reset runs.";
    } else {
      line = `${esc(s.line)} Dashed numbers are what it would set. Turning off sets every account back to 0.`;
    }

    const livePool = live.get(p.provider);
    const events = eventLine(livePool?.events, p.enabled, p.eligible);
    // A stale pool's alarm leads its console; the others follow its line.
    let staleAlert = "";
    let alert = "";
    if (!hidden && p.eligible) {
      if (isBusy)
        alert = `<div class="con-alert busy"><span class="spin"></span> ${esc(s.line)}</div>`;
      else if (stale.has(p.provider)) {
        const since = livePool?.lastAppliedAt ?? null;
        const why = livePool?.lastError ?? store.quotaError;
        staleAlert = `<div class="con-alert stale"><span><b>Routing stale</b> — ${since === null ? "no apply succeeded yet" : `last applied ${esc(ago(since, now))}`}${why ? `: ${esc(why)}` : ""}.</span><button type="button" class="tool retry" data-act="apply" data-focus="stale-${esc(p.provider)}" ${ahead ? "disabled" : ""}>Retry now</button></div>`;
      } else if (s.key === "error")
        alert = `<div class="con-alert error"><span>${esc(s.line)}</span><button type="button" class="tool retry" data-act="apply" data-focus="retry-${esc(p.provider)}" ${ahead ? "disabled" : ""}>Retry now</button></div>`;
      else if (s.key === "resetting")
        alert = `<div class="con-alert resetting"><span>${esc(s.line)}</span><button type="button" class="tool retry" data-act="apply" data-focus="reset-${esc(p.provider)}" ${ahead ? "disabled" : ""}>Reset now</button></div>`;
    }

    return `<div class="con p-${esc(p.provider)}">
      <div class="mode-line heading con-head">
        <span class="segment"><span class="dot"></span><span class="title">${esc(poolName(p.provider))}</span><span class="what">${esc(plural(accountCount, "account"))}</span></span>
        ${
          p.eligible
            ? `<button type="button" class="segment toggle" data-toggle="${esc(p.provider)}" data-focus="t-${esc(p.provider)}" aria-pressed="${p.enabled}" ${isBusy ? "disabled" : ""} title="${p.enabled ? "Turn routing off: every account goes back to 0" : "Turn routing on: set each account's tier"}"><span class="square ${p.enabled ? "" : "off"}"></span>routing ${p.enabled ? "on" : "off"}</button>`
            : ""
        }
        <span class="spacer"></span>
        <span class="segment"><span class="state s-${s.key}">${isBusy ? `<span class="spin"></span> ` : ""}${esc(s.label.toLowerCase())}</span>${s.key === "preview" || s.key === "pending" || s.key === "resetting" ? `<span class="what">${esc(s.word)}</span>` : ""}</span>
      </div>
      ${staleAlert}
      <p class="con-line">${line}</p>
      ${alert}
      ${events && !hidden ? `<p class="con-line con-events">${esc(events)}</p>` : ""}
      ${
        hidden
          ? ""
          : `<ol class="con-list">
        <li class="crow head" aria-hidden="true"><span>tier</span><span>account</span><span>${p.eligible ? "priority" : "pace"}</span><span class="wk">used/gone</span><span class="sh">5 h</span><span class="rs">resets</span></li>
        ${p.accounts.map((d) => crow(p, d, byId, now)).join("")}
      </ol>
      ${p.notes.map((n) => `<p class="con-line">${esc(n)}</p>`).join("")}`
      }
    </div>`;
  }

  function crow(
    p: PoolPolicyView,
    d: AccountPolicyDecision,
    byId: Map<string, QuotaAccount>,
    now: number,
  ): string {
    // The tier stays the policy's; the priority column shows what applies.
    const t = d.tier === "hold" ? null : tierOf(d.recommendedPriority);
    const next = nextPriority(d);
    const failed = Boolean(d.lastError);
    const w = d.weekly;
    const s = d.short;
    let pv: string;
    if (!p.eligible) {
      if (d.tier === "hold") {
        pv = `<span class="held">held</span>`;
      } else if (d.tier === "disabled") {
        pv = `<span class="was">—</span>`;
      } else if (d.tier === "over") {
        pv = `<span class="was">limit</span>`;
      } else if (w && w.resetAt !== null && w.urgency !== null) {
        pv = `<span title="Required drain rate to finish weekly quota before reset">${w.urgency.toFixed(2)}×</span>`;
      } else {
        pv = `<span class="was">idle</span>`;
      }
    } else if (d.action === "hold") {
      pv = `${sign(d.currentPriority)} <span class="held">held</span>`;
    } else if (next === null || next === d.currentPriority) {
      pv = `${sign(d.currentPriority)} ${p.enabled ? `<span class="ok">✓</span>` : ""}`;
    } else {
      pv = `<span class="was">${sign(d.currentPriority)}</span> → <span class="to ${d.action === "would-set" ? "would" : ""}">${sign(next)}</span>${failed ? ` <span class="bad" title="${esc(d.lastError ?? "")}">!</span>` : ""}`;
    }

    const hot5h = Boolean(
      s?.resetAt &&
        (s.used >= POLICY_RULES.shortNear ||
          (p.minLive5h !== null &&
            s.used >= POLICY_RULES.shortValveMin &&
            s.used - p.minLive5h >= POLICY_RULES.shortValveGap)),
    );
    const sCls = s?.resetAt
      ? hot5h
        ? "hot"
        : s.used >= POLICY_RULES.shortPromote1Max
          ? "gate"
          : ""
      : "";
    const sel = d.id === selectedId;
    const acc = byId.get(d.accountId ?? d.id);
    const manual = [
      d.override ? overrideText(d.override, p, now + ahead) : "",
      acc?.capacity !== undefined ? `Capacity ${pct(acc.capacity)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const warning = shortWarning(d, acc);
    const note =
      sel || !(manual || warning)
        ? ""
        : `<span class="note ${warning ? "" : "manual"}">${esc([manual, warning].filter(Boolean).join(" · "))}</span>`;

    const row = `<li class="crow t-${d.tier} ${manual ? "manual" : ""} ${sel ? "sel" : ""} ${d.id === hoverId ? "hl" : ""}" data-id="${esc(d.id)}" data-focus="row-${esc(d.id)}" tabindex="0" aria-expanded="${sel}" title="${esc(d.reason)}${d.warnings.length ? `\n${esc(d.warnings.join("\n"))}` : ""}">
      <span class="g">${t ? sign(t.priority) : "="}</span>
      <span class="nm"><span class="dot"></span>${esc(d.label)}</span>
      <span class="pv">${pv}</span>
      <span class="wk">${w && w.elapsed !== null ? `${Math.round(w.used * 100)}/${Math.round(w.elapsed * 100)}` : "—"}</span>
      <span class="sh ${sCls}">${s?.resetAt ? pct(s.used) : "—"}</span>
      <span class="rs">${w?.resetAt ? esc(quotaTime(w.resetAt, now + ahead)) : "—"}</span>
      ${note}
    </li>`;

    return sel ? row + readout(d, p, acc, now) : row;
  }

  function readout(
    d: AccountPolicyDecision,
    p: PoolPolicyView,
    acc: QuotaAccount | undefined,
    now: number,
  ): string {
    const steps = trace(d, p, acc, now + ahead);
    return `<li class="readout">
      <p>${esc(d.reason)}.${d.weekly?.resetAt && d.weekly.timeLeftMs !== null ? ` <span class="dim">Week resets ${esc(quotaTime(d.weekly.resetAt, now + ahead))}, in ${esc(dur(d.weekly.timeLeftMs))}.</span>` : ""}</p>
      ${d.lastError ? `<p class="err">Last patch failed: ${esc(d.lastError)}</p>` : ""}
      ${d.warnings.map((w) => `<p class="warn">${esc(w)}</p>`).join("")}
      ${sessionsLine(d, latest?.sessions ?? [], now)}
      ${overrideLine(d, p, now)}
      ${capacityLine(d, p, acc)}
      <ol class="trace">${steps.map((s) => `<li class="${s.hit ? "hit" : ""}"><span class="mk"></span><span>${esc(s.text)}</span><span class="res">${esc(s.result ?? "")}</span></li>`).join("")}</ol>
    </li>`;
  }

  /**
   * The open account's override: a button per override priority (+3 to −3),
   * the one that holds pressed, and Remove. It sets a priority only while the
   * pool's routing is on, so a pool that is off shows only an override that
   * waits.
   */
  function overrideLine(
    d: AccountPolicyDecision,
    p: PoolPolicyView,
    now: number,
  ): string {
    if (d.disabled || !(d.override || (p.enabled && p.eligible))) return "";
    const pending = busy === `override-${d.id}`;
    const buttons = OVERRIDE_PRIORITIES.map(
      (t) =>
        `<button type="button" class="tool" data-override="${t.priority}" data-focus="o-${esc(d.id)}-${t.priority}" aria-pressed="${d.override?.priority === t.priority}" ${busy ? "disabled" : ""} title="${esc(`${t.label}: keep this account at ${sign(t.priority)} until its week resets`)}">${sign(t.priority)}</button>`,
    ).join("");
    const remove = d.override
      ? `<button type="button" class="tool" data-override="remove" data-focus="o-${esc(d.id)}-remove" ${busy ? "disabled" : ""} title="Let the policy decide again">Remove</button>`
      : "";
    const what = d.override
      ? `${overrideText(d.override, p, now)}. The policy says ${sign(d.recommendedPriority)}.`
      : "Override the policy until the week resets:";
    return `<p class="override" data-account="${esc(d.id)}">${pending ? `<span class="spin"></span> ` : ""}${esc(what)} <span class="tools">${buttons}${remove}</span></p>`;
  }

  /**
   * The open account's capacity: a field of the percent of the quota that
   * routing plans on, Set, and Remove. Like an override, it shows only in a
   * pool that routing may steer, or once it is set, also on a disabled
   * account, so that Remove stays at hand.
   */
  function capacityLine(
    d: AccountPolicyDecision,
    p: PoolPolicyView,
    acc: QuotaAccount | undefined,
  ): string {
    const capacity = acc?.capacity;
    if (capacity === undefined && (d.disabled || !p.eligible)) return "";
    const id = d.accountId ?? d.id;
    const value =
      capacityDraft?.account === id
        ? capacityDraft.value
        : String(Math.round((capacity ?? 1) * 100));
    const what =
      capacity === undefined
        ? "Routing plans on the full quota. Capacity:"
        : `Routing reads each window against ${pct(capacity)} of the quota. Capacity:`;
    const remove =
      capacity !== undefined
        ? `<button type="button" class="tool" data-capacity="remove" data-focus="c-${esc(id)}-remove" ${busy ? "disabled" : ""} title="Plan on the full quota again">Remove</button>`
        : "";
    return `<p class="capacity" data-account="${esc(id)}">${busy === `capacity-${id}` ? `<span class="spin"></span> ` : ""}${esc(what)} <span class="tools"><input type="text" inputmode="numeric" class="capacity-field" data-focus="c-${esc(id)}" value="${esc(value)}" size="4" aria-label="Capacity in percent of the quota" title="The whole percent of the quota that routing plans on, from 1 to 100, until you remove it">%<button type="button" class="tool" data-capacity="set" data-focus="c-${esc(id)}-set" ${busy ? "disabled" : ""}>Set</button>${remove}</span></p>`;
  }

  /** Sends the capacity of the field in `line`, or warns of a value out of range and keeps it to fix. */
  function sendCapacity(line: HTMLElement, remove: boolean): void {
    const account = line.dataset.account ?? "";
    const typed =
      line.querySelector<HTMLInputElement>(".capacity-field")?.value.trim() ??
      "";
    const percent = Number(typed);
    if (
      !remove &&
      !(Number.isInteger(percent) && percent >= 1 && percent <= 100)
    ) {
      echo(`Capacity takes a whole percent from 1 to 100, not "${typed}"`);
      return;
    }
    // 100% is the full quota, which no capacity means.
    const capacity = remove || percent === 100 ? null : percent / 100;
    const draft = capacityDraft?.account === account ? capacityDraft : null;
    void mutate(
      `capacity-${account}`,
      { account, capacity },
      capacity === null
        ? "Capacity removed: routing plans on the full quota"
        : `Capacity set: routing plans on ${pct(capacity)} of the quota`,
      // A failed send keeps what he typed, and so does a send that ended
      // after he typed again.
      () => {
        if (draft && capacityDraft === draft) capacityDraft = null;
      },
    );
  }

  function pick(id: string, fromMap: boolean): void {
    selectedId = selectedId === id ? null : id;
    if (latest) render(latest, Date.now());
    if (fromMap && selectedId) {
      container
        .querySelector<HTMLElement>(`.crow[data-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  async function mutate(
    which: string,
    body: QuotaPolicyRequest,
    label: string,
    sent = () => {},
  ): Promise<void> {
    if (busy) return;
    busy = which;
    if (latest) render(latest, Date.now());
    try {
      await postQuotaPolicy(body, signal);
      if (signal.aborted) return;
      sent();
      echo(label);
      onApplied();
    } catch (err) {
      if (signal.aborted) return;
      echo(`Quota routing failed: ${errorMessage(err)}`);
    } finally {
      if (!signal.aborted) {
        busy = null;
        if (latest) render(latest, Date.now());
      }
    }
  }

  container.addEventListener(
    "click",
    (e) => {
      const el = (e.target as Element).closest<HTMLElement>(
        "button, [data-id]",
      );
      if (!el) return;
      if (el.dataset.toggle && latest) {
        const provider = el.dataset.toggle;
        const p = simulateAt(latest, Date.now(), 0, pace).view.pools.find(
          (x) => x.provider === provider,
        );
        const next = !(p?.enabled ?? false);
        void mutate(
          provider,
          { provider, enabled: next },
          `${poolName(provider)} routing ${next ? "enabled" : "disabled (priorities reset to 0)"}`,
        );
        return;
      }
      if (el.dataset.override && el.closest<HTMLElement>("[data-account]")) {
        const account =
          el.closest<HTMLElement>("[data-account]")?.dataset.account ?? "";
        const priority =
          el.dataset.override === "remove" ? null : Number(el.dataset.override);
        void mutate(
          `override-${account}`,
          { account, priority },
          priority === null
            ? "Override removed: the policy decides again"
            : `Override set: ${sign(priority)} until the week resets`,
        );
        return;
      }
      const line = el.closest<HTMLElement>("p.capacity");
      if (el.dataset.capacity && line) {
        sendCapacity(line, el.dataset.capacity === "remove");
        return;
      }
      if (el.dataset.act === "apply") {
        void mutate("all", { action: "apply" }, "Applied quota routing policy");
        return;
      }
      if (el.dataset.filter) {
        filter = el.dataset.filter;
        if (latest) render(latest, Date.now());
        return;
      }
      if (el.dataset.pace) {
        pace = el.dataset.pace as PolicyLookaheadPace;
        if (latest) render(latest, Date.now());
        return;
      }
      if (el.dataset.ahead !== undefined) {
        ahead = Number(el.dataset.ahead) || 0;
        if (latest) render(latest, Date.now());
        return;
      }
      if (el.dataset.id) {
        pick(el.dataset.id, el.matches(".acc"));
      }
    },
    { signal },
  );

  container.addEventListener(
    "keydown",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.classList.contains("deck-split")) {
        const planeCol = container.querySelector<HTMLElement>(".plane-col");
        const cur =
          planeWidth ?? planeCol?.getBoundingClientRect().width ?? 420;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          const step = e.shiftKey ? 64 : 24;
          applyPlaneWidth(
            clampPlaneWidth(cur + (e.key === "ArrowRight" ? step : -step)),
            true,
          );
          return;
        }
        if (e.key === "Home" || e.key === "0") {
          e.preventDefault();
          applyPlaneWidth(null, true);
          return;
        }
      }
      const line = target?.matches(".capacity-field")
        ? target.closest<HTMLElement>("p.capacity")
        : null;
      if (e.key === "Enter" && line) {
        e.preventDefault();
        sendCapacity(line, false);
        return;
      }
      if ((e.key === "Enter" || e.key === " ") && target?.dataset?.id) {
        e.preventDefault();
        pick(target.dataset.id, target.matches(".acc"));
      }
    },
    { signal },
  );

  container.addEventListener(
    "pointerdown",
    (e) => {
      const split = (e.target as Element).closest<HTMLElement>(".deck-split");
      if (!split || e.button !== 0) return;
      const deck = container.querySelector<HTMLElement>(".deck");
      if (!deck) return;
      e.preventDefault();
      const left = deck.getBoundingClientRect().left;
      deck.classList.add("resizing");
      split.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        applyPlaneWidth(clampPlaneWidth(ev.clientX - left));
      };
      const end = () => {
        deck.classList.remove("resizing");
        split.removeEventListener("pointermove", move);
        split.removeEventListener("pointerup", end);
        split.removeEventListener("pointercancel", end);
        if (planeWidth !== null) applyPlaneWidth(planeWidth, true);
      };
      split.addEventListener("pointermove", move, { signal });
      split.addEventListener("pointerup", end, { signal });
      split.addEventListener("pointercancel", end, { signal });
    },
    { signal },
  );

  container.addEventListener(
    "input",
    (e) => {
      const field = e.target as HTMLInputElement;
      const account = field.matches(".capacity-field")
        ? field.closest<HTMLElement>("p.capacity")?.dataset.account
        : undefined;
      if (account) capacityDraft = { account, value: field.value };
    },
    { signal },
  );

  aheadInput.addEventListener(
    "input",
    () => {
      ahead =
        Math.max(0, Math.min(MAX_AHEAD_HOURS, Number(aheadInput.value) || 0)) *
        HOUR;
      if (latest) render(latest, Date.now());
    },
    { signal },
  );

  aheadInput.addEventListener(
    "dblclick",
    () => {
      ahead = 0;
      if (latest) render(latest, Date.now());
    },
    { signal },
  );

  container.addEventListener(
    "dblclick",
    (e) => {
      if ((e.target as Element).closest(".deck-split")) {
        applyPlaneWidth(null, true);
      }
    },
    { signal },
  );

  document.addEventListener(
    "keydown",
    () => {
      byKeys = true;
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "pointerdown",
    () => {
      byKeys = false;
    },
    { capture: true, signal },
  );

  container.addEventListener(
    "pointerover",
    (e) => {
      const id =
        (e.target as Element).closest<HTMLElement>("[data-id]")?.dataset.id ??
        null;
      if (id === hoverId) return;
      hoverId = id;
      for (const el of container.querySelectorAll(".hl"))
        el.classList.remove("hl");
      if (id) {
        for (const el of container.querySelectorAll(
          `[data-id="${CSS.escape(id)}"]`,
        )) {
          el.classList.add("hl");
        }
      }
    },
    { signal },
  );

  container.addEventListener(
    "pointerleave",
    () => {
      if (!hoverId) return;
      hoverId = null;
      for (const el of container.querySelectorAll(".hl"))
        el.classList.remove("hl");
    },
    { signal },
  );

  return { render };
}
