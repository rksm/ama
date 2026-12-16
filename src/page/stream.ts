// A page's event stream that comes back after a restart of the server.
//
// The browser connects a stream again by itself, after the retry time that
// the server names (src/server/page-streams.ts). But Chrome closes a stream
// for good after one 502, and `tailscale serve` answers 502 while the server
// is down (BRIEF.org, "The server's restart"). So a stream that the browser closed
// opens again as a new EventSource. A new one cannot send the header
// Last-Event-ID, so its address names the last event ID instead. Firefox
// never closes such a stream and comes back by itself (F6).
//
// The page hears that the stream is down only after DOWN_MS without a
// connection, so a restart of 0.2 s shows nowhere. Each stream names the
// hash of the page's script to the server, and passes the server's event
// "code" to reload.ts and its event "eval" to eval.ts.

import type { PageCode } from "../server/page-streams.ts";
import type { HealthIssue } from "../shared/status.ts";
import { evaluate } from "./eval.ts";
import { runningScript, takeCode } from "./reload.ts";
import { timerMs } from "./timers.ts";

const DOWN_MS = 3_000;
/**
 * The page's ID for ama live eval, which each of its streams names until
 * the page loads again. Clippy's view block names it as the tab's (frame.ts).
 */
export const pageId = crypto.randomUUID().slice(0, 8);
const REOPEN_MS = 250;

export interface PageStream {
  /** Ends the stream for good. */
  close(): void;
}

export function openStream(
  path: string,
  on: {
    /** Each event without a name. */
    message: (event: MessageEvent<string>) => void;
    /** The stream opened (true), or it has been down for DOWN_MS (false). */
    state: (up: boolean) => void;
    /** The page's live object, which ama live eval hands to a module. */
    live: () => unknown;
    /** Ambient health issues pushed on `/api/events` as `event: status-issues`. */
    statusIssues?: (issues: HealthIssue[]) => void;
  },
): PageStream {
  let source: EventSource | undefined;
  let lastId = "";
  let closed = false;
  let down: ReturnType<typeof setTimeout> | undefined;

  async function open(): Promise<void> {
    const url = new URL(path, location.href);
    const script = await runningScript;
    if (script) url.searchParams.set("code", script);
    url.searchParams.set("page-id", pageId);
    url.searchParams.set("page-path", location.pathname);
    if (lastId) url.searchParams.set("last-event-id", lastId);
    if (closed) return;
    const opened = new EventSource(url);
    source = opened;
    opened.onopen = () => {
      clearTimeout(down);
      down = undefined;
      on.state(true);
    };
    opened.onmessage = (event) => {
      lastId = event.lastEventId;
      on.message(event);
    };
    // A conversation's cursor that moved without a message (src/server/conversation.ts).
    opened.addEventListener("cursor", (event) => {
      lastId = (event as MessageEvent).lastEventId;
    });
    opened.addEventListener("code", (event) => {
      void takeCode(
        JSON.parse((event as MessageEvent<string>).data) as PageCode,
      );
    });
    opened.addEventListener("eval", (event) => {
      void evaluate((event as MessageEvent<string>).data, on.live);
    });
    if (on.statusIssues) {
      const handleIssues = on.statusIssues;
      opened.addEventListener("status-issues", (event) => {
        try {
          const parsed = JSON.parse(
            (event as MessageEvent<string>).data,
          ) as unknown;
          if (Array.isArray(parsed)) handleIssues(parsed as HealthIssue[]);
        } catch {
          // Ignore malformed issue payloads.
        }
      });
    }
    opened.onerror = () => {
      down ??= setTimeout(
        () => on.state(false),
        timerMs("streamDown", DOWN_MS),
      );
      if (opened.readyState === EventSource.CLOSED && !closed)
        setTimeout(open, REOPEN_MS);
    };
  }
  void open();

  return {
    close() {
      closed = true;
      clearTimeout(down);
      source?.close();
    },
  };
}
