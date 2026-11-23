// What every page's event stream shares: a short retry time, the event
// "code" that names the code of the page, the event "config" with the pages'
// copy of config.yaml, and the list of the open pages.
//
// A restart of the server is how new code arrives (BRIEF.org, "The
// pages across an apply").
// So each stream starts with a retry time of 300 ms, and a page connects
// again right after a restart. Its first events name the hash of the page's
// script and of its stylesheet, and a page whose own hashes differ takes the
// new code (src/page/reload.ts). The hashes go over the files' bytes, since
// Bun's address of a script changes with the server's working directory
// (docs/live/E-page.org, F4). The server reads its own pages at its start,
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

/** The pages, by the stream that each one opens. */
export type PageName = "overview" | "conversation" | "closed";

/** The code of one page, as the server serves it. */
export interface PageCode {
  /** The SHA-256 of the script's bytes, in hex. */
  script: string;
  /** The SHA-256 of the stylesheet's bytes, in hex. */
  style: string;
  /** The stylesheet's address, which a page swaps in when only the stylesheet changed. */
  styleUrl: string;
}

/** An open page, as GET /api/pages lists it. */
export interface OpenPage {
  /** The page's ID for ama live eval, while its stream stays open. */
  id: string;
  page: PageName;
  /** The page's path, such as /agents/storm/abc, as the page names it, or null. */
  path: string | null;
  /** The hash of the script that the page runs, as the page names it, or null. */
  code: string | null;
  /** The commit whose script the page runs, or null when it runs another. */
  commit: string | null;
  /** When its stream opened, in ms since the epoch. */
  since: number;
}

/** A path of each page, for the server's own read of it. */
const PATHS: Record<PageName, string> = {
  overview: "/",
  conversation: "/agents/-/-",
  closed: "/closed",
};

/** How long an evaluation waits for the page's answer. */
const EVAL_MS = 60_000;

/** The first line of every page stream. */
export const RETRY = "retry: 300\n\n";

export class PageStreams {
  private readonly code = Promise.withResolvers<Record<
    PageName,
    PageCode
  > | null>();
  /** What `code` resolved to, or null before. */
  private served: Record<PageName, PageCode> | null = null;
  private readonly open = new Set<OpenEntry>();
  /** The event "config" that every stream gets at its start, or "" before setConfig. */
  private config = "";
  /** The evaluations that wait for a page's answer, by token. */
  private readonly evals = new Map<
    string,
    { js: string; entry: OpenEntry; answer: (answer: EvalAnswer) => void }
  >();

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
   * Sends the pages' copy of config.yaml to every open page, and to each
   * page whose stream starts later, so that every page follows it.
   */
  setConfig(config: unknown): void {
    this.config = `event: config\ndata: ${JSON.stringify(config)}\n\n`;
    for (const entry of this.open) entry.write(this.config);
  }

  /**
   * Starts a page's stream with `write`: the retry time, config.yaml, and
   * the page's code once the server read it. Lists the page until `end`
   * runs.
   */
  start(
    page: PageName,
    req: Request,
    write: (text: string) => void,
  ): { end: () => void } {
    const entry: OpenEntry = {
      id: pageId(req),
      page,
      path: pagePath(req),
      code: new URL(req.url).searchParams.get("code"),
      since: Date.now(),
      write,
    };
    this.open.add(entry);
    write(RETRY);
    if (this.config) write(this.config);
    void this.code.promise.then((code) => {
      if (code && this.open.has(entry))
        write(`event: code\ndata: ${JSON.stringify(code[page])}\n\n`);
    });
    return {
      end: () => {
        this.open.delete(entry);
        for (const { entry: page, answer } of this.evals.values()) {
          if (page === entry)
            answer({
              ok: false,
              error: "the page's stream closed before it answered",
            });
        }
      },
    };
  }

  /**
   * Has the open page run the module's JavaScript, and returns its answer.
   * The page answers once it ran the module, or the server for it once the
   * page closed.
   */
  async evaluate(id: string, js: string): Promise<EvalAnswer> {
    // A page's stream that reconnected may list twice for a moment.
    const entry = [...this.open].findLast((e) => e.id === id);
    if (!entry) {
      return {
        ok: false,
        error: `no open page ${id}; ama live status lists them`,
      };
    }
    const token = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<EvalAnswer>();
    this.evals.set(token, { js, entry, answer: resolve });
    entry.write(`event: eval\ndata: ${token}\n\n`);
    // A page that runs code from before the evaluation, or a module that
    // never settles, never answers.
    const timer = setTimeout(
      () =>
        resolve({
          ok: false,
          error: `the page did not answer within ${EVAL_MS / 1000} s`,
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
   * POST takes the page's answer. The caller has checked the request.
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
    const answer = await req.json().catch(() => null);
    waiting.answer(
      answer?.ok === true && "result" in answer
        ? { ok: true, result: answer.result }
        : answer?.ok === false && typeof answer.error === "string"
          ? { ok: false, error: answer.error }
          : { ok: false, error: "the page sent no answer" },
    );
    return new Response(null, { status: 204 });
  }

  /** GET /api/pages: the code that the server serves, and the open pages. */
  list(): { served: Record<PageName, PageCode> | null; open: OpenPage[] } {
    const { served } = this;
    const open = [...this.open].map(({ write, ...entry }) => ({
      ...entry,
      commit:
        entry.code !== null && entry.code === served?.[entry.page].script
          ? runningCode
          : null,
    }));
    return { served, open };
  }

  /**
   * GET /api/code?page=<name>: a stream that only names the page's code, for
   * the pages that have no stream of their own. It stays open, so that the
   * page lists as open and hears of the next start.
   */
  stream(req: Request, server: Pick<Server<undefined>, "timeout">): Response {
    const page = new URL(req.url).searchParams.get("page");
    if (!page || !Object.hasOwn(PATHS, page)) {
      return Response.json(
        { error: `page must be one of ${Object.keys(PATHS).join(", ")}` },
        { status: 400 },
      );
    }
    // The stream writes only at its start, so it must not time out.
    server.timeout(req, 0);
    const encoder = new TextEncoder();
    let end = () => {};
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        ({ end } = this.start(page as PageName, req, (text) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            end(); // the client went away
          }
        }));
      },
      cancel: () => end(),
    });
    req.signal.addEventListener("abort", () => end());
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }
}

/** The ID that the page names in its stream's query, or else a new one. */
function pageId(req: Request): string {
  const id = new URL(req.url).searchParams.get("page-id");
  return id && /^[a-z0-9-]{1,36}$/.test(id)
    ? id
    : crypto.randomUUID().slice(0, 8);
}

/**
 * The path that the page names in its stream's query, or null. ama live
 * status prints it, so it holds no space and no control character.
 */
function pagePath(req: Request): string | null {
  const path = new URL(req.url).searchParams.get("page-path");
  return path && /^\/[\x21-\x7e]{0,300}$/.test(path) ? path : null;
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
