// What every page's event stream shares: a short retry time, the event
// "code" that names the code of the page, and the list of the open pages.
//
// A restart of the server is how new code arrives (LIVE.org, "The pages").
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

import type { Server } from "bun";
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
  page: PageName;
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

/** The first line of every page stream. */
export const RETRY = "retry: 300\n\n";

export class PageStreams {
  private readonly code = Promise.withResolvers<Record<
    PageName,
    PageCode
  > | null>();
  /** What `code` resolved to, or null before. */
  private served: Record<PageName, PageCode> | null = null;
  private readonly open = new Set<Omit<OpenPage, "commit">>();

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
    page: PageName,
    req: Request,
    write: (text: string) => void,
  ): { end: () => void } {
    const entry = {
      page,
      code: new URL(req.url).searchParams.get("code"),
      since: Date.now(),
    };
    this.open.add(entry);
    write(RETRY);
    void this.code.promise.then((code) => {
      if (code && this.open.has(entry))
        write(`event: code\ndata: ${JSON.stringify(code[page])}\n\n`);
    });
    return { end: () => this.open.delete(entry) };
  }

  /** GET /api/pages: the code that the server serves, and the open pages. */
  list(): { served: Record<PageName, PageCode> | null; open: OpenPage[] } {
    const { served } = this;
    const open = [...this.open].map((entry) => ({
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
