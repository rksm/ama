// The HTTP server: the page, the full state, and the SSE stream of changes.

import type { Server } from "bun";
import * as herdr from "../herdr/client.ts";
import page from "../page/index.html";
import { follow } from "./live.ts";
import { type Change, Store } from "./state.ts";

export interface DashboardOptions {
  targets: herdr.Target[];
  port: number;
  staleDays: number;
}

export function startDashboard({ targets, port, staleDays }: DashboardOptions) {
  const store = new Store(staleDays, targets);
  const followers = targets.map((target) =>
    follow(target, store, herdr, {
      pollMs: target.ssh ? 10_000 : 2_000,
      retryMs: 1_000,
    }),
  );

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    // `bun build --production` sets NODE_ENV. A built server then serves the bundled page.
    development: process.env.NODE_ENV !== "production",
    routes: {
      "/": page,
      "/api/state": (req, server) =>
        checkHost(req, server) ?? Response.json(store.state()),
      "/api/events": (req, server) =>
        checkHost(req, server) ?? eventStream(req, server, store),
    },
    fetch: () => new Response("Not found", { status: 404 }),
  });

  return {
    url: server.url,
    stop() {
      for (const follower of followers) follower.stop();
      server.stop(true);
    },
  };
}

/**
 * Rejects requests whose Host header is not this server. This keeps a web
 * page from reading the dashboard through DNS rebinding.
 */
function checkHost(
  req: Request,
  server: Server<undefined>,
): Response | undefined {
  const host = req.headers.get("host");
  if (
    host === `127.0.0.1:${server.port}` ||
    host === `localhost:${server.port}`
  )
    return undefined;
  return new Response("Forbidden host", { status: 403 });
}

/** Sends the full state, then each change, as Server-Sent Events. */
function eventStream(
  req: Request,
  server: Server<undefined>,
  store: Store,
): Response {
  // Changes can be minutes apart, so the connection must not time out while idle.
  server.timeout(req, 0);
  const encoder = new TextEncoder();
  let unlisten = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (change: Change) => {
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(change)}\n\n`),
          );
        } catch {
          unlisten(); // the client went away
        }
      };
      send({ type: "state", state: store.state() });
      unlisten = store.listen(send);
    },
    cancel() {
      unlisten();
    },
  });
  req.signal.addEventListener("abort", () => unlisten());
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
    },
  });
}
