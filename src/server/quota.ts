// The quota of Robert's model accounts (BRIEF.org, "Quota"). All his
// harnesses reach their models through CLIProxyAPI, which keeps the
// rate-limit headers of each account's last response. Its management API
// lists them: GET /v0/management/auth-files. The proxy takes that route only
// from its own machine, so the server runs curl there, over SSH for another
// machine, with the key on stdin and never on a command line.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runScript, shellQuote } from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type QuotaAccount,
  type QuotaJson,
  type QuotaWindow,
  quotaPools,
} from "../view/quota.ts";
import { errorResponse } from "./checks.ts";
import type { Config } from "./config.ts";
import type { Target } from "./machine.ts";

/** How long an answer serves before the next request asks the proxy again. */
const MAX_AGE_MS = 30_000;

/** Asks the proxy for its accounts and returns its JSON. */
export type AskProxy = (
  config: Config["quota"],
  target: Target,
) => Promise<unknown>;

async function askProxy(
  config: Config["quota"],
  target: Target,
): Promise<unknown> {
  const file = config.keyFile ?? "";
  const key = (
    await readFile(
      file.startsWith("~/") ? join(homedir(), file.slice(2)) : file,
      "utf8",
    )
  ).trim();
  // A key of one line cannot end the quoted here-document early.
  if (!key || key.includes("\n"))
    throw new Error(`${file} holds no key of one line`);
  const script = [
    `curl -sS --fail-with-body --max-time 20 -H @- ${shellQuote(`${config.url}/v0/management/auth-files`)} <<'AMA_KEY'`,
    `Authorization: Bearer ${key}`,
    "AMA_KEY",
    "",
  ].join("\n");
  const text = await runScript(
    script,
    target.ssh,
    undefined,
    "asking CLIProxyAPI",
  );
  if (text === null) throw new Error("curl could not ask CLIProxyAPI");
  return JSON.parse(text);
}

export class Quota {
  private last: QuotaJson | null = null;
  private running: Promise<QuotaJson> | null = null;

  constructor(
    private readonly config: () => Config["quota"],
    /** The server's machines, which change in place with config.yaml. */
    private readonly targets: Target[],
    /** Tests pass a stand-in, so no check reaches the proxy. */
    private readonly ask: AskProxy = askProxy,
  ) {}

  /** The accounts and pools, from the proxy at most MAX_AGE_MS ago. Throws when the proxy cannot answer. */
  get(): Promise<QuotaJson> {
    if (this.last && Date.now() - this.last.fetchedAt < MAX_AGE_MS)
      return Promise.resolve(this.last);
    this.running ??= this.fetch().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async fetch(): Promise<QuotaJson> {
    const config = this.config();
    const target = this.targets.find((t) =>
      config.machine === null ? t.ssh === null : t.label === config.machine,
    );
    if (!target) throw new Error(`no machine ${config.machine} to ask`);
    const fetchedAt = Date.now();
    const accounts = readAccounts(await this.ask(config, target), fetchedAt);
    this.last = { fetchedAt, accounts, pools: quotaPools(accounts, fetchedAt) };
    return this.last;
  }

  async respond(req: Request): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    if (this.config().keyFile === null)
      return errorResponse(
        404,
        "Quota is off: config.yaml's quota names no key-file",
      );
    try {
      return Response.json(await this.get());
    } catch (err) {
      return errorResponse(
        502,
        `Could not ask CLIProxyAPI: ${errorMessage(err)}`,
      );
    }
  }
}

/** One response's rate-limit headers, as the proxy keeps them for an account and for each of its models. */
interface Observation {
  observed_at?: unknown;
  signals?: Record<string, unknown>;
}

/**
 * The accounts of the proxy's answer. Each window comes from the newest
 * response that named it, and a window whose reset passed counts as unused.
 * The proxy is trusted less than the server, so a field of the wrong type
 * counts as missing.
 */
export function readAccounts(data: unknown, now: number): QuotaAccount[] {
  const files = (data as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) throw new Error("the answer holds no accounts");
  return files.map((file: Record<string, unknown>) => {
    const provider = text(file.provider);
    const observations = [
      file.quota,
      ...Object.values(isObject(file.model_quotas) ? file.model_quotas : {}),
    ]
      .filter(isObject)
      .map((o: Observation) => ({
        at: time(o.observed_at),
        signals: isObject(o.signals) ? o.signals : {},
      }))
      .filter(
        (o): o is { at: number; signals: Record<string, unknown> } =>
          o.at !== null,
      )
      .sort((a, b) => b.at - a.at);
    const windows = new Map<string, QuotaWindow>();
    for (const o of observations)
      for (const w of windowsOf(provider, o.signals, o.at))
        if (!windows.has(w.name))
          windows.set(
            w.name,
            w.resetAt !== null && w.resetAt <= now
              ? { ...w, used: 0, status: null }
              : w,
          );
    const newest = observations[0]?.signals ?? {};
    const cooldowns = Array.isArray(file.cooldowns) ? file.cooldowns : [];
    const cooling = cooldowns
      .filter((c) => isObject(c) && c.scope === "credential")
      .map((c) => time(c.retry_at))
      .filter((at): at is number => at !== null);
    const balance = Number(newest["X-Codex-Credits-Balance"]);
    const recent = Array.isArray(file.recent_requests)
      ? file.recent_requests
      : [];
    return {
      id: text(file.id),
      provider,
      label: text(file.label) || text(file.email) || text(file.id),
      plan: text(newest["X-Codex-Plan-Type"]) || null,
      disabled: file.disabled === true,
      coolingUntil: cooling.length ? Math.max(...cooling) : null,
      status: text(file.status),
      message: text(file.status_message),
      observedAt: observations[0]?.at ?? null,
      windows: [...windows.values()].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      credits:
        newest["X-Codex-Credits-Balance"] === undefined
          ? null
          : {
              balance: Number.isFinite(balance) ? balance : null,
              unlimited:
                text(newest["X-Codex-Credits-Unlimited"]).toLowerCase() ===
                "true",
            },
      requests: {
        success: count(file.success),
        failed: count(file.failed),
        recent: recent.filter(isObject).map((r) => ({
          time: text(r.time),
          success: count(r.success),
          failed: count(r.failed),
        })),
      },
    };
  });
}

const CLAUDE_WINDOW = /^Anthropic-Ratelimit-Unified-(.+)-Utilization$/;
const CODEX_WINDOW = /^X-Codex-(?:(.+)-)?(Primary|Secondary)-Used-Percent$/;

/**
 * The windows that one response's headers name. Claude names each window,
 * such as 5h, 7d, or a model's own 7d_oi, with its use as a fraction and its
 * reset in seconds. Codex names a primary and a secondary window by their
 * minutes, with the use in percent, and leaves a window of 0 minutes unused;
 * a limit of its own, such as one for a model, has its name before them.
 */
function windowsOf(
  provider: string,
  signals: Record<string, unknown>,
  observedAt: number,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const [header, value] of Object.entries(signals)) {
    const used = Number(value);
    if (!Number.isFinite(used)) continue;
    const claude = provider === "claude" && CLAUDE_WINDOW.exec(header);
    if (claude) {
      const name = claude[1] as string;
      const head = `Anthropic-Ratelimit-Unified-${name}`;
      windows.push({
        name,
        used,
        resetAt: seconds(signals[`${head}-Reset`]),
        status: text(signals[`${head}-Status`]) || null,
        observedAt,
      });
    }
    const codex = provider === "codex" && CODEX_WINDOW.exec(header);
    if (codex) {
      const [, limit, which] = codex;
      const head = `X-Codex-${limit ? `${limit}-` : ""}${which}`;
      const minutes = Number(signals[`${head}-Window-Minutes`]);
      if (!(minutes > 0)) continue;
      const after = Number(signals[`${head}-Reset-After-Seconds`]);
      const span =
        minutes % 1440 === 0
          ? `${minutes / 1440}d`
          : minutes % 60 === 0
            ? `${minutes / 60}h`
            : `${minutes}m`;
      const limitName =
        limit && (text(signals[`X-Codex-${limit}-Limit-Name`]) || limit);
      windows.push({
        name: limitName ? `${limitName} ${span}` : span,
        used: used / 100,
        resetAt:
          seconds(signals[`${head}-Reset-At`]) ??
          (after > 0 ? observedAt + after * 1000 : null),
        status: null,
        observedAt,
      });
    }
  }
  return windows;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const count = (v: unknown): number => (typeof v === "number" && v >= 0 ? v : 0);
/** An ISO time, in ms, or null. */
function time(v: unknown): number | null {
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}
/** A time in Unix seconds, in ms, or null. */
function seconds(v: unknown): number | null {
  const s = Number(v);
  return typeof v === "string" && v !== "" && Number.isFinite(s) && s > 0
    ? s * 1000
    : null;
}
