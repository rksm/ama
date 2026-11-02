// The HTTP server: the page, the full state, the SSE stream of changes, the
// agent actions, and the refreshes.

import type { Server } from "bun";
import type { Effort } from "../ai/summary.ts";
import * as herdr from "../herdr/client.ts";
import page from "../page/index.html";
import { handleAgentRequest } from "./actions.ts";
import { trackActivity } from "./activity.ts";
import { checkAction, checkHost, errorResponse } from "./checks.ts";
import { follow } from "./live.ts";
import {
  Refresher,
  type RefreshRequest,
  realClient,
  UnknownTarget,
} from "./refresh.ts";
import { loadSaved, savedFile, saver } from "./saved.ts";
import { type Change, Store } from "./state.ts";

export interface DashboardOptions {
  targets: herdr.Target[];
  port: number;
  staleDays: number;
  effort: Effort;
  concurrency: number;
  stateDir: string;
}

export async function startDashboard(options: DashboardOptions) {
  const { targets, port, staleDays, effort, concurrency } = options;
  const file = savedFile(options.stateDir);
  const store = new Store(staleDays, targets, await loadSaved(file));
  const { save, flushed } = saver(file, () => store.saved());
  // Listens before the first snapshot, so it sees every agent arrive.
  const stopTracking = trackActivity(store, targets);
  const refresher = new Refresher(store, targets, {
    client: realClient,
    effort,
    concurrency,
    save,
  });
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
    // The largest body is a prompt of at most 20,000 characters.
    maxRequestBodySize: 1024 * 1024,
    routes: {
      "/": page,
      "/api/state": (req, server) =>
        checkHost(req, server.port) ?? Response.json(store.state()),
      "/api/events": (req, server) =>
        checkHost(req, server.port) ?? eventStream(req, server, store),
      "/api/settings": (req, server) =>
        checkHost(req, server.port) ??
        checkAction(req) ??
        updateSettings(req, store),
      "/api/agents/:machine/:pane/:action": (req, server) =>
        checkHost(req, server.port) ??
        handleAgentRequest(req, req.params, store, targets, herdr),
      "/api/refresh": (req, server) =>
        checkHost(req, server.port) ??
        checkAction(req) ??
        startRefresh(req, refresher),
    },
    fetch: () => new Response("Not found", { status: 404 }),
  });

  return {
    url: server.url,
    /** Stops everything and waits for a summary that is being saved. */
    async stop() {
      for (const follower of followers) follower.stop();
      refresher.stop();
      stopTracking();
      server.stop(true);
      await flushed();
    },
  };
}

/**
 * Starts a refresh: `{scope: "all" | "workspace" | "agent", machine,
 * workspace_id, pane_id, force}`. Answers at once with the number of queued
 * agents; the SSE stream shows the progress.
 */
async function startRefresh(
  req: Request,
  refresher: Refresher,
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  const scope = body?.scope;
  const strings = [body?.machine, body?.workspace_id, body?.pane_id];
  if (
    !["all", "workspace", "agent"].includes(scope) ||
    !strings.every((s) => s === undefined || typeof s === "string") ||
    !(body.force === undefined || typeof body.force === "boolean")
  ) {
    return errorResponse(
      400,
      'send {scope: "all" | "workspace" | "agent", machine, workspace_id, pane_id, force}',
    );
  }
  const request: RefreshRequest = {
    scope,
    machine: body.machine,
    workspaceId: body.workspace_id,
    paneId: body.pane_id,
    force: body.force ?? false,
  };
  try {
    return Response.json(
      { queued: refresher.refresh(request) },
      { status: 202 },
    );
  } catch (err) {
    if (err instanceof UnknownTarget) return errorResponse(404, err.message);
    throw err;
  }
}

/** Changes the settings that the server owns. The SSE stream tells every page. */
async function updateSettings(req: Request, store: Store): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  if (typeof body?.showSubAgents !== "boolean") {
    return errorResponse(400, "showSubAgents must be true or false");
  }
  store.setShowSubAgents(body.showSubAgents);
  return Response.json({ showSubAgents: body.showSubAgents });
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
