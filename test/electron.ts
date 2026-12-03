// What the checks that drive Ama over the DevTools protocol share
// (test/app.ts, test/app-chrome.ts, test/app-session.ts): a free port for
// Electron's --remote-debugging-port, CDP commands, the lookup of the tabs'
// and the strip's pages, and a stand-in for the dashboard's app routes.

import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { NEEDS } from "../src/app/needs.ts";
import type { EvalAnswer } from "../src/live/answer.ts";
import { APP_ROUTES, type AppCode } from "../src/shared/app.ts";
import { waitFor } from "./fake-session.ts";

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

/** Finds a free TCP port on 127.0.0.1. */
export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("could not get free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/** Dispatches a single CDP command on a short-lived WebSocket connection. */
export async function cdpSend<T = unknown>(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolveCmd, rejectCmd) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      rejectCmd(new Error(`CDP timeout calling: ${method}`));
    }, 10_000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: T;
        error?: { message: string };
      };
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) {
        rejectCmd(new Error(msg.error.message));
      } else {
        resolveCmd(msg.result as T);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      rejectCmd(new Error(`CDP WebSocket error for ${wsUrl}`));
    };
  });
}

/** Evaluates JS in a CDP target via a short-lived WebSocket connection. */
export async function cdpEval<T>(
  wsUrl: string,
  expression: string,
): Promise<T> {
  const res = await cdpSend<{
    result?: { value?: T };
    exceptionDetails?: {
      text: string;
      exception?: { description?: string };
    };
  }>(wsUrl, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ?? res.exceptionDetails.text,
    );
  }
  return res.result?.value as T;
}

/** Lists the CDP targets of the Electron that listens on `port`. */
export async function listTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return (await res.json()) as CdpTarget[];
}

/** The tabs' pages: the targets that show a page of `origin`. */
export async function tabTargets(
  port: number,
  origin: string,
): Promise<CdpTarget[]> {
  return (await listTargets(port)).filter(
    (t) =>
      t.type === "page" &&
      t.url.startsWith(origin) &&
      Boolean(t.webSocketDebuggerUrl),
  );
}

/** Waits for the strip's page, the target with a data: URL. */
export async function stripTarget(port: number): Promise<CdpTarget> {
  let found: CdpTarget | undefined;
  await waitFor(async () => {
    found = (await listTargets(port)).find(
      (t) =>
        t.type === "page" &&
        t.url.startsWith("data:text/html") &&
        Boolean(t.webSocketDebuggerUrl),
    );
    return Boolean(found);
  }, "strip WebContentsView target");
  if (!found) throw new Error("strip target missing");
  return found;
}

/**
 * Waits until the app shows at least `tabs` tabs of `origin` whose pages
 * loaded with `window.amaApp`, and its strip, which it returns.
 */
export async function waitForApp(
  port: number,
  origin: string,
  tabs = 1,
): Promise<CdpTarget> {
  await waitFor(async () => {
    const targets = await tabTargets(port, origin);
    if (targets.length < tabs) return false;
    for (const target of targets) {
      const ready = await cdpEval<boolean>(
        target.webSocketDebuggerUrl as string,
        "Boolean(window.amaApp) && document.readyState === 'complete'",
      );
      if (!ready) return false;
    }
    return true;
  }, "Electron app tabs with window.amaApp");
  return stripTarget(port);
}

/** An app's stream of /api/app/events, as the stand-in sees it. */
export interface AppClient {
  appId: string;
  code: string | null;
  bootstrap: string | null;
  send: (text: string) => void;
}

/**
 * Starts a stand-in for the dashboard's app routes in front of the test
 * dashboard at `dashboard`: it serves the logic bundles that a check
 * publishes, starting with `logic`, the apps' event streams, and the
 * evaluations, and passes every other request on to the dashboard. A check
 * sets `fail502` to a path to answer it with 502, as `tailscale serve` does
 * while the server restarts.
 */
export function startAppServer(dashboard: URL, logic: string) {
  const bundles = new Map<string, { js: string; needs: number }>();
  let current: AppCode = { hash: "", needs: NEEDS };
  const clients = new Set<AppClient>();
  const evals = new Map<
    string,
    { js: string; origin: string | null; resolve: (ans: EvalAnswer) => void }
  >();

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === APP_ROUTES.logic) {
        const hash = url.searchParams.get("hash") ?? current.hash;
        const entry = bundles.get(hash);
        if (!entry) return new Response("not found", { status: 404 });
        return new Response(entry.js, {
          headers: {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Ama-Needs": String(entry.needs),
            "X-Ama-Hash": hash,
          },
        });
      }
      if (url.pathname === APP_ROUTES.events) {
        const encoder = new TextEncoder();
        let client: AppClient | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (text: string) => {
              try {
                controller.enqueue(encoder.encode(text));
              } catch {
                if (client) clients.delete(client);
              }
            };
            client = {
              appId: url.searchParams.get("app-id") ?? "",
              code: url.searchParams.get("code"),
              bootstrap: url.searchParams.get("bootstrap"),
              send,
            };
            clients.add(client);
            send("retry: 300\n\n");
            send(`event: code\ndata: ${JSON.stringify(current)}\n\n`);
          },
          cancel() {
            if (client) clients.delete(client);
          },
        });
        return new Response(body, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
          },
        });
      }
      if (url.pathname.startsWith("/api/eval/")) {
        const token = decodeURIComponent(
          url.pathname.slice("/api/eval/".length),
        );
        const waiting = evals.get(token);
        if (!waiting) return new Response("not found", { status: 404 });
        if (req.method === "GET") {
          return new Response(waiting.js, {
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }
        if (req.method === "POST") {
          waiting.origin = req.headers.get("origin");
          waiting.resolve((await req.json()) as EvalAnswer);
          return new Response(null, { status: 204 });
        }
      }
      if (app.fail502 && url.pathname === app.fail502) {
        return new Response("Bad Gateway", { status: 502 });
      }

      const upstream = new URL(`${url.pathname}${url.search}`, dashboard);
      const headers = new Headers(req.headers);
      headers.set("host", dashboard.host);
      if (headers.has("origin")) headers.set("origin", dashboard.origin);
      return fetch(upstream, {
        method: req.method,
        headers,
        body:
          req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      });
    },
  });

  const app = {
    origin: `http://127.0.0.1:${server.port}`,
    /** The apps' open event streams. */
    clients,
    fail502: null as string | null,

    /** Serves `js` as the newest logic and tells the apps; returns its hash. */
    publish(js: string, needs = NEEDS): string {
      const hash = createHash("sha256").update(js).digest("hex");
      bundles.set(hash, { js, needs });
      current = { hash, needs };
      const msg = `event: code\ndata: ${JSON.stringify(current)}\n\n`;
      for (const client of clients) client.send(msg);
      return hash;
    },

    /**
     * Evaluates the module `js` in the newest app's main process, as
     * `ama live eval app/<id>` does, and returns its answer and the Origin
     * that its POST carried.
     */
    async evaluate(
      js: string,
    ): Promise<{ answer: EvalAnswer; origin: string | null }> {
      await waitFor(() => clients.size > 0, "connected app SSE stream");
      const client = [...clients].at(-1) as AppClient;
      const token = crypto.randomUUID();
      const result = Promise.withResolvers<EvalAnswer>();
      const entry = {
        js,
        origin: null as string | null,
        resolve: result.resolve,
      };
      evals.set(token, entry);
      client.send(`event: eval\ndata: ${token}\n\n`);
      try {
        const answer = await Promise.race([
          result.promise,
          Bun.sleep(10_000).then(() => {
            throw new Error("timed out waiting for app eval answer");
          }),
        ]);
        return { answer, origin: entry.origin };
      } finally {
        evals.delete(token);
      }
    },

    stop: () => server.stop(true),
  };
  app.publish(logic);
  return app;
}

export type AppServer = ReturnType<typeof startAppServer>;
