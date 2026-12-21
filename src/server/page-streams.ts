// What the page's event stream adds to the store's changes: a short retry
// time, the event "code" that names the code of the page, and the list of
// the open pages and connected Ama desktop apps. A browser page is the frame
// (src/page/frame.ts), the one document of a browser tab, and its stream is
// /api/events. A desktop app connects on /api/app/events (src/server/app.ts),
// is listed as kind "app" (`app/<id>` in `ama live status`), and receives
// evaluations through the same `/api/eval/<token>` mechanism.
//
// A restart of the server is how new code arrives (BRIEF.org, "The
// pages across an apply"). So the stream starts with a retry time of
// 300 ms, and a page connects
// again right after a restart. Its first events name the hash of the page's
// script and of its stylesheet, and a page whose own hashes differ takes the
// new code (src/page/reload.ts). The hashes go over the files' bytes, since
// Bun's address of a script changes with the server's working directory
// (BRIEF.org, "The pages' reload"). The server reads its own pages at its start,
// as a browser does, since Bun names a page's files only in its HTML.
//
// A page names the hash of the script that it runs in its stream's query,
// `code`, also when the browser connects again by itself. GET /api/pages
// lists the pages whose stream is open, each with its commit: the server's
// own when the page runs the script that the server serves, and none for a
// page that runs older code until its next pause.
//
// Each page names an ID of its own in its streams' query, `page-id`, which
// ama live eval page/<id> names: it stays across a stream's reconnect, and
// a page that loads again makes a new one. The server sends the page the
// event "eval" with a token, and serves the module's JavaScript at
// /api/eval/<token> until the page posts its answer there, for EVAL_MS at
// most (src/page/eval.ts). Only a module that ama live eval sent has a
// token.

import type { Server } from "bun";
import type { EvalAnswer } from "../live/answer.ts";
import { runningCode } from "../live/code.ts";
import type { AppCode } from "../shared/app.ts";
import type { StatusLogs } from "./log-buffer.ts";

/** The browser pages served as HTML: only the frame. */
export type BrowserPage = "frame";

/**
 * The open streams that PageStreams tracks: the browser frame and each
 * connected Ama desktop app (`app`, BRIEF.org, "The backend's side"). GET /api/pages and
 * `ama live status` list both.
 */
export type PageName = BrowserPage | "app";

/** The code of one page, as the server serves it. */
export interface PageCode {
  /** The SHA-256 of the script's bytes, in hex. */
  script: string;
  /** The SHA-256 of the stylesheet's bytes, in hex. */
  style: string;
  /** The stylesheet's address, which a page swaps in when only the stylesheet changed. */
  styleUrl: string;
}

/** An open page or desktop app, as GET /api/pages lists it. */
export interface OpenPage {
  /** The page's or app's ID for ama live eval, while its stream stays open. */
  id: string;
  page: PageName;
  /** The page's path, such as /agents/storm/abc, as the page names it, or null. */
  path: string | null;
  /** The hash of the script or app logic that it runs, as it names it, or null. */
  code: string | null;
  /** The app's bootstrap version (`BOOTSTRAP`), as its stream names it, or null (app only). */
  bootstrap?: number | null;
  /** The commit whose script or logic it runs, or null when it runs another. */
  commit: string | null;
  /** When its stream opened, in ms since the epoch. */
  since: number;
}

/** A path of each browser page, for the server's own read of it. */
const PATHS: Record<BrowserPage, string> = {
  frame: "/closed",
};

/** How long an evaluation waits for the page's or app's answer. */
const EVAL_MS = 60_000;

/** The first line of every page or app stream. */
export const RETRY = "retry: 300\n\n";

export interface PageStreamsOptions {
  /** Optional status log stores to track page/app connect and disconnect lifecycle. */
  logs?: Pick<StatusLogs, "pages" | "apps">;
  /** Called whenever the set of connected clients or served app metadata changes. */
  onChange?: () => void;
}

export class PageStreams {
  private readonly code = Promise.withResolvers<Record<
    BrowserPage,
    PageCode
  > | null>();
  /** What `code` resolved to, or null before. */
  private served: Record<BrowserPage, PageCode> | null = null;
  /** The served desktop app logic's promise and resolved `AppCode`. */
  private appCode: Promise<AppCode | null> | null = null;
  private servedApp: AppCode | null = null;
  private readonly open = new Set<OpenEntry>();
  /** The evaluations that wait for a page's or app's answer, by token. */
  private readonly evals = new Map<
    string,
    { js: string; entry: OpenEntry; answer: (answer: EvalAnswer) => void }
  >();
  private readonly logs: Pick<StatusLogs, "pages" | "apps"> | undefined;
  private onChange: (() => void) | undefined;

  constructor(options: PageStreamsOptions = {}) {
    this.logs = options.logs;
    this.onChange = options.onChange;
  }

  /** Registers or clears the lifecycle change callback (used by StatusService). */
  setOnChange(fn: (() => void) | undefined): void {
    this.onChange = fn;
  }

  /** Follows the desktop app logic's build promise once, recording its `AppCode`. */
  readApp(code: Promise<AppCode | null>): void {
    this.appCode = code.then((resolved) => {
      this.servedApp = resolved;
      this.onChange?.();
      return resolved;
    });
  }

  /** Reads the pages from the server at `origin`. Streams wait for it. */
  async read(origin: URL | string): Promise<void> {
    try {
      const entries = await Promise.all(
        Object.entries(PATHS).map(async ([page, path]) => [
          page,
          await readPage(new URL(path, origin)),
        ]),
      );
      this.served = Object.fromEntries(entries);
      this.code.resolve(this.served);
    } catch (err) {
      // The pages then never hear of new code, and keep working as before.
      console.error(`could not read the pages' code: ${err}`);
      this.code.resolve(null);
    }
  }

  /**
   * Starts a page's stream with `write`: the retry time, and the page's code
   * once the server read it. Lists the page until `end` runs.
   */
  start(
    page: BrowserPage,
    req: Request,
    write: (text: string) => void,
  ): { end: () => void } {
    const entry: OpenEntry = {
      id: streamId(req, "page-id"),
      page,
      path: pagePath(req),
      code: new URL(req.url).searchParams.get("code"),
      since: Date.now(),
      write,
    };
    this.open.add(entry);
    const expected = this.served?.[page]?.script;
    this.logs?.pages.connect(entry.id, {
      path: entry.path,
      code: entry.code,
      commit:
        entry.code !== null && entry.code === expected ? runningCode : null,
      since: entry.since,
    });
    this.onChange?.();
    this.writeCode(write, () => this.open.has(entry));
    return this.closer(entry);
  }

  /**
   * Starts an Ama desktop app's stream (`/api/app/events`) with `write`:
   * the retry time, and `event: code` (`AppCode`) once the logic is built.
   * Lists the app as kind `"app"` until `end` runs (BRIEF.org, "The backend's side").
   */
  startApp(
    req: Request,
    write: (text: string) => void,
    appCode?: Promise<AppCode | null>,
  ): { end: () => void } {
    if (!this.appCode && appCode) this.readApp(appCode);
    const entry: OpenEntry = {
      id: streamId(req, "app-id"),
      page: "app",
      path: null,
      code: new URL(req.url).searchParams.get("code"),
      bootstrap: appBootstrap(req),
      since: Date.now(),
      write,
    };
    this.open.add(entry);
    this.logs?.apps.connect(entry.id, {
      code: entry.code,
      commit:
        entry.code !== null && entry.code === this.servedApp?.hash
          ? runningCode
          : null,
      bootstrap: entry.bootstrap ?? null,
      since: entry.since,
    });
    this.onChange?.();
    write(RETRY);
    void this.appCode?.then((code) => {
      if (code && this.open.has(entry)) {
        write(`event: code\ndata: ${JSON.stringify(code)}\n\n`);
      }
    });
    return this.closer(entry);
  }

  /** Returns the teardown handle for an open stream entry. */
  private closer(entry: OpenEntry): { end: () => void } {
    const label = entry.page === "app" ? "app" : "page";
    let ended = false;
    return {
      end: () => {
        if (ended) return;
        ended = true;
        this.open.delete(entry);
        const isApp = entry.page === "app";
        const stillOpen = [...this.open].some(
          (e) => e.id === entry.id && (e.page === "app") === isApp,
        );
        if (!stillOpen) {
          if (isApp) this.logs?.apps.disconnect(entry.id);
          else this.logs?.pages.disconnect(entry.id);
        }
        this.onChange?.();
        for (const { entry: target, answer } of this.evals.values()) {
          if (target === entry)
            answer({
              ok: false,
              error: `the ${label}'s stream closed before it answered`,
            });
        }
      },
    };
  }

  /**
   * Writes the retry time, and the frame's code once the server read it,
   * while `open()` holds. Unlike start(), it lists no page.
   */
  writeCode(write: (text: string) => void, open: () => boolean): void {
    write(RETRY);
    void this.code.promise.then((code) => {
      if (code && open())
        write(`event: code\ndata: ${JSON.stringify(code.frame)}\n\n`);
    });
  }

  /**
   * GET /api/code: a stream that only names the frame's code, and stays
   * open until the page goes.
   * lessismore: tabs that ran live's code at phase 1's apply. Revisit when
   * phase 2 applies. Their Recently closed page and their read-only
   * conversations heard of new code only on this stream, so they see the
   * frame's hash and reload into the frame.
   */
  codeStream(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
  ): Response {
    // The stream writes only at its start, so it must not time out.
    server.timeout(req, 0);
    const encoder = new TextEncoder();
    let open = true;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) =>
        this.writeCode(
          (text) => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              open = false; // the client went away
            }
          },
          () => open,
        ),
      cancel: () => {
        open = false;
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }

  /**
   * Has the open page or app run the module's JavaScript, and returns its answer.
   * The client answers once it ran the module, or the server for it once its
   * stream closed.
   */
  async evaluate(
    id: string,
    js: string,
    kind: PageName = "frame",
  ): Promise<EvalAnswer> {
    const label = kind === "app" ? "app" : "page";
    // A stream that reconnected may list twice for a moment.
    const entry = [...this.open].findLast(
      (e) => e.id === id && e.page === kind,
    );
    if (!entry) {
      return {
        ok: false,
        error: `no open ${label} ${id}; ama live status lists them`,
      };
    }
    const token = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<EvalAnswer>();
    this.evals.set(token, { js, entry, answer: resolve });
    entry.write(`event: eval\ndata: ${token}\n\n`);
    // A client that runs code from before the evaluation, or a module that
    // never settles, never answers.
    const timer = setTimeout(
      () =>
        resolve({
          ok: false,
          error: `the ${label} did not answer within ${EVAL_MS / 1000} s`,
        }),
      EVAL_MS,
    );
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.evals.delete(token);
    }
  }

  /**
   * /api/eval/<token>: GET serves the module of a waiting evaluation, and
   * POST takes the page's or app's answer. The caller has checked the request
   * (for POST, `checkAction` requires `Origin` to match `Host` and JSON body;
   * see `src/server/app.ts` for the app's protocol).
   */
  async evalRoute(req: Request, token: string): Promise<Response> {
    const waiting = this.evals.get(token);
    if (!waiting) return new Response("no such evaluation", { status: 404 });
    if (req.method === "GET") {
      return new Response(waiting.js, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    const label = waiting.entry.page === "app" ? "app" : "page";
    const answer = await req.json().catch(() => null);
    waiting.answer(
      answer?.ok === true && "result" in answer
        ? { ok: true, result: answer.result }
        : answer?.ok === false && typeof answer.error === "string"
          ? { ok: false, error: answer.error }
          : { ok: false, error: `the ${label} sent no answer` },
    );
    return new Response(null, { status: 204 });
  }

  /** GET /api/pages: the code that the server serves, and the open pages and apps. */
  list(): {
    served: Record<BrowserPage, PageCode> | null;
    app: AppCode | null;
    open: OpenPage[];
  } {
    const { served, servedApp } = this;
    const open = [...this.open].map(({ write, ...entry }) => {
      const expected =
        entry.page === "app" ? servedApp?.hash : served?.[entry.page].script;
      return {
        ...entry,
        commit:
          entry.code !== null && entry.code === expected ? runningCode : null,
      };
    });
    return { served, app: servedApp, open };
  }
}

/** Valid page or app stream ID (`[a-z0-9-]{1,36}`), shared with status log routes. */
export const CLIENT_ID = /^[a-z0-9-]{1,36}$/;

/** Valid page path (`/<printable-ascii>`), shared with status log routes. */
export const PAGE_PATH = /^\/[\x21-\x7e]{0,300}$/;

/** The ID that the page or app names in its stream's query, or else a new one. */
function streamId(req: Request, param: "page-id" | "app-id"): string {
  const id = new URL(req.url).searchParams.get(param);
  return id && CLIENT_ID.test(id) ? id : crypto.randomUUID().slice(0, 8);
}

/** The app's bootstrap version from its stream's query, or null. */
function appBootstrap(req: Request): number | null {
  const raw = new URL(req.url).searchParams.get("bootstrap");
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * The path that the page names in its stream's query, or null. ama live
 * status prints it, so it holds no space and no control character.
 */
function pagePath(req: Request): string | null {
  const path = new URL(req.url).searchParams.get("page-path");
  return path && PAGE_PATH.test(path) ? path : null;
}

/** An open page, with the writer of its stream. */
type OpenEntry = Omit<OpenPage, "commit"> & { write: (text: string) => void };

/** Reads a page as a browser does, and hashes its script and its stylesheet. */
async function readPage(url: URL): Promise<PageCode> {
  const html = await (await fetch(url)).text();
  const script = html.match(/<script type="module"[^>]*\ssrc="([^"]+)"/)?.[1];
  const styleUrl = html.match(
    /<link rel="stylesheet"[^>]*\shref="([^"]+)"/,
  )?.[1];
  if (!script || !styleUrl)
    throw new Error(`${url} names no script or stylesheet`);
  return {
    script: await hashOf(new URL(script, url)),
    style: await hashOf(new URL(styleUrl, url)),
    styleUrl,
  };
}

async function hashOf(url: URL): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Bun.CryptoHasher("sha256")
    .update(await res.arrayBuffer())
    .digest("hex");
}
