import { afterEach, expect, test } from "bun:test";
import { runningCode } from "../live/code.ts";
import { PageStreams } from "./page-streams.ts";

let stop = () => {};
afterEach(() => stop());

const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A server whose pages name a script and a stylesheet, as Bun's HTML does. */
function pagesServer() {
  const html = (name: string) =>
    new Response(
      `<html><head><link rel="manifest" href="/app.webmanifest" /><link rel="stylesheet" crossorigin href="/${name}.css"><script type="module" crossorigin src="/${name}.js"></script></head></html>`,
      { headers: { "content-type": "text/html" } },
    );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/": html("overview"),
      "/closed": html("closed"),
      "/agents/:machine/:pane": html("conversation"),
      "/:file": (req) => new Response(`bytes of ${req.params.file}`),
    },
  });
  stop = () => server.stop(true);
  return server;
}

test("a stream names the retry time, then the code of its page, and lists the page while it is open", async () => {
  const server = pagesServer();
  const pages = new PageStreams();
  const written: string[] = [];
  const req = new Request("http://127.0.0.1/api/events?code=abc");
  const stream = pages.start("overview", req, (text) => written.push(text));
  expect(written).toEqual(["retry: 300\n\n"]);

  await pages.read(server.url);
  const code = {
    script: sha256("bytes of overview.js"),
    style: sha256("bytes of overview.css"),
    styleUrl: "/overview.css",
  };
  expect(written[1]).toBe(`event: code\ndata: ${JSON.stringify(code)}\n\n`);
  const listed = pages.list();
  expect(listed.served?.closed.styleUrl).toBe("/closed.css");
  expect(listed.served?.conversation.script).toBe(
    sha256("bytes of conversation.js"),
  );
  // A page that runs other code has no commit, until its reload.
  expect(listed.open).toMatchObject([
    { page: "overview", code: "abc", commit: null },
  ]);
  const current = pages.start(
    "closed",
    new Request(
      `http://127.0.0.1/api/code?code=${sha256("bytes of closed.js")}`,
    ),
    () => {},
  );
  expect(pages.list().open[1]?.commit).toBe(runningCode);

  stream.end();
  current.end();
  expect(pages.list().open).toEqual([]);
});

test("without its pages' files, the server names no code", async () => {
  const pages = new PageStreams();
  const written: string[] = [];
  pages.start("closed", new Request("http://127.0.0.1/api/code"), (text) =>
    written.push(text),
  );
  const errors: unknown[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    // Nothing listens there.
    await pages.read("http://127.0.0.1:9");
  } finally {
    console.error = error;
  }
  expect(errors).toHaveLength(1);
  expect(written).toEqual(["retry: 300\n\n"]);
  expect(pages.list().served).toBeNull();
});

test("GET /api/code takes only a page's name, and never times out", async () => {
  const pages = new PageStreams();
  const timeouts: number[] = [];
  const server = {
    timeout: (_req: Request, s: number) => void timeouts.push(s),
  };
  const res = pages.stream(
    new Request("http://127.0.0.1/api/code?page=x"),
    server,
  );
  expect(res.status).toBe(400);
  const ok = pages.stream(
    new Request("http://127.0.0.1/api/code?page=closed&code=c1"),
    server,
  );
  expect(ok.headers.get("content-type")).toBe("text/event-stream");
  expect(timeouts).toEqual([0]);
  expect(pages.list().open).toMatchObject([{ page: "closed", code: "c1" }]);
});
