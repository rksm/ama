// Which account served each harness session last (BRIEF.org, "Sessions of
// an account"). CLIProxyAPI pins a session to an account (its session
// affinity), but no route of its management API lists the pins, and its log
// cuts the session IDs. Its usage stream names the session and the account
// of every request. The proxy serves that stream over the Redis protocol on
// its own port, only to its own machine, and only after the management key.
// So the server keeps a subscription open there, through bash's /dev/tcp,
// over SSH for another machine, and keeps the newest request of each session.

import { shellQuote } from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import type { QuotaSession } from "../view/quota.ts";
import type { Config } from "./config.ts";
import type { LogBuffer } from "./log-buffer.ts";
import type { Target } from "./machine.ts";
import { readKey } from "./quota.ts";

const DAY = 86_400_000;

/**
 * Subscribes to the proxy's usage stream and hands each record to
 * `onRecord` until `signal` aborts. Its promise ends with the stream.
 * Tests pass a stand-in, so no check reaches the proxy.
 */
export type WatchUsage = (
  config: Config["quota"],
  target: Target,
  signal: AbortSignal,
  onRecord: (record: unknown) => void,
) => Promise<void>;

export const watchUsage: WatchUsage = async (
  config,
  target,
  signal,
  onRecord,
) => {
  const key = await readKey(config);
  const url = new URL(config.url);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  // The key goes in on stdin, as askProxy's does, and never on a command line.
  const script = [
    "key=$(cat <<'AMA_KEY'",
    key,
    "AMA_KEY",
    ")",
    `exec 3<>${shellQuote(`/dev/tcp/${url.hostname}/${port}`)}`,
    `printf '*2\\r\\n$4\\r\\nAUTH\\r\\n$%d\\r\\n%s\\r\\n*2\\r\\n$9\\r\\nSUBSCRIBE\\r\\n$5\\r\\nusage\\r\\n' "\${#key}" "$key" >&3`,
    "exec cat <&3",
    "",
  ].join("\n");
  const proc = Bun.spawn([...(target.ssh ?? []), "bash", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stop = () => proc.kill();
  signal.addEventListener("abort", stop, { once: true });
  const stderr = new Response(proc.stderr).text();
  try {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      rest = lines.pop() ?? "";
      // RESP puts each message's JSON on a line of its own, between the
      // lines of its framing, and an error on a line that starts with "-".
      for (const line of lines) {
        if (line.startsWith("-")) throw new Error(line.slice(1).trim());
        if (line.startsWith("{")) onRecord(JSON.parse(line));
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
    proc.kill();
  }
  if (!signal.aborted)
    throw new Error(
      (await stderr).trim() || `it ended with ${await proc.exited}`,
    );
};

export class ProxySessions {
  private readonly newest = new Map<string, QuotaSession>();
  private watching: AbortController | null = null;

  constructor(
    private readonly watch: WatchUsage,
    /** The agent of a session; without it, every session has none. */
    private readonly agentOf: (session: string) => QuotaSession["agent"] = () =>
      null,
    /** Optional log buffer for usage-stream lifecycle events. */
    private readonly log: LogBuffer | null = null,
  ) {}

  /** Whether the proxy usage stream is currently open. */
  get connected(): boolean {
    return this.watching !== null;
  }

  /**
   * Starts the stream unless it runs. A stream that ended starts again at
   * the next call, which the quota's next fetch makes.
   */
  start(config: Config["quota"], target: Target): void {
    if (this.watching) return;
    const watching = new AbortController();
    this.watching = watching;
    this.log?.info(
      "usage-stream",
      `Connecting proxy usage stream on ${target.label}`,
    );
    this.watch(config, target, watching.signal, (record) => this.take(record))
      .then(
        () => {
          if (!watching.signal.aborted) {
            this.log?.warn("usage-stream", "Proxy usage stream disconnected");
          }
        },
        (err) => {
          if (!watching.signal.aborted) {
            const msg = errorMessage(err);
            this.log?.error(
              "usage-stream",
              `Proxy usage stream failed: ${msg}`,
            );
            console.error(`ama: the proxy's usage stream failed: ${msg}`);
          }
        },
      )
      .finally(() => {
        if (this.watching === watching) this.watching = null;
      });
  }

  stop(): void {
    if (this.watching) {
      this.log?.info("usage-stream", "Proxy usage stream stopped");
    }
    this.watching?.abort();
    this.watching = null;
  }

  /** Keeps a usage record's session, account, model, and time. Records without a session, such as the stream's first, change nothing. */
  take(record: unknown): void {
    const r = (record ?? {}) as Record<string, unknown>;
    const id = typeof r.session_id === "string" ? r.session_id : "";
    const account = typeof r.auth_id === "string" ? r.auth_id : "";
    if (!id || !account) return;
    const at = Date.parse(String(r.timestamp));
    this.newest.set(id, {
      id,
      account,
      model: typeof r.model === "string" ? r.model : "",
      at: Number.isNaN(at) ? Date.now() : at,
      agent: null,
    });
  }

  /** The sessions with a request within the proxy's session affinity time, `ttlMs` (a day when unknown), newest first, each with its agent now. */
  list(now: number, ttlMs: number | null): QuotaSession[] {
    for (const [id, session] of this.newest)
      if (now - session.at > (ttlMs ?? DAY)) this.newest.delete(id);
    return [...this.newest.values()]
      .sort((a, b) => b.at - a.at)
      .map((s) => ({ ...s, agent: this.agentOf(s.id) }));
  }
}
