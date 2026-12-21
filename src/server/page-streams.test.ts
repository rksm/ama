import { afterEach, expect, test } from "bun:test";
import { runningCode } from "../live/code.ts";
import { StatusLogs } from "./log-buffer.ts";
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
      "/": html("frame"),
      "/closed": html("frame"),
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
  // As stream.ts names it: location.pathname, in the query.
  const query = new URLSearchParams({
    code: "abc",
    "page-path": "/agents/storm/a%20b",
  });
  const req = new Request(`http://127.0.0.1/api/events?${query}`);
  const stream = pages.start("frame", req, (text) => written.push(text));
  expect(written).toEqual(["retry: 300\n\n"]);

  await pages.read(server.url);
  const code = {
    script: sha256("bytes of frame.js"),
    style: sha256("bytes of frame.css"),
    styleUrl: "/frame.css",
  };
  expect(written[1]).toBe(`event: code\ndata: ${JSON.stringify(code)}\n\n`);
  const listed = pages.list();
  expect(listed.served?.frame.styleUrl).toBe("/frame.css");
  // A page that runs other code has no commit, until its reload.
  expect(listed.open).toMatchObject([
    {
      page: "frame",
      path: "/agents/storm/a%20b",
      code: "abc",
      commit: null,
    },
  ]);
  // A path that a terminal would not print as it is counts as none.
  const current = pages.start(
    "frame",
    new Request(
      `http://127.0.0.1/api/events?code=${sha256("bytes of frame.js")}&page-path=/a%1Bb`,
    ),
    () => {},
  );
  expect(pages.list().open[1]).toMatchObject({
    path: null,
    commit: runningCode,
  });

  stream.end();
  current.end();
  expect(pages.list().open).toEqual([]);
});

test("without its pages' files, the server names no code", async () => {
  const pages = new PageStreams();
  const written: string[] = [];
  pages.start("frame", new Request("http://127.0.0.1/api/events"), (text) =>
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

test("an evaluation sends a token on the page's stream, serves the module, and takes the page's answer", async () => {
  const pages = new PageStreams();
  const written: string[] = [];
  const req = new Request("http://127.0.0.1/api/events?page-id=p1");
  const stream = pages.start("frame", req, (text) => written.push(text));
  expect(pages.list().open.map((p) => p.id)).toEqual(["p1"]);

  /** Starts an evaluation, and returns its answer and its token. */
  const start = async (js: string) => {
    const answer = pages.evaluate("p1", js);
    const line = written.findLast((t) => t.startsWith("event: eval\n"));
    const token = line?.match(/^data: (.+)$/m)?.[1] ?? "";
    written.length = 0;
    return { answer, token };
  };
  const route = (token: string, body?: object) =>
    pages.evalRoute(
      new Request(`http://127.0.0.1/api/eval/${token}`, {
        method: body ? "POST" : "GET",
        body: body && JSON.stringify(body),
      }),
      token,
    );

  // Two evaluations on one page, answered out of order.
  const first = await start("export default () => 1;");
  const second = await start("export default () => 2;");
  expect(first.token).not.toBe(second.token);
  const served = await route(first.token);
  expect(served.headers.get("content-type")).toContain("text/javascript");
  expect(await served.text()).toBe("export default () => 1;");
  await route(second.token, { ok: true, result: 2 });
  await route(first.token, { ok: false, error: "broken" });
  expect(await first.answer).toEqual({ ok: false, error: "broken" });
  expect(await second.answer).toEqual({ ok: true, result: 2 });
  expect((await route(first.token)).status).toBe(404);

  // An answer of another shape counts as none.
  const odd = await start("export default () => 3;");
  await route(odd.token, { ok: true });
  expect(await odd.answer).toEqual({
    ok: false,
    error: "the page sent no answer",
  });

  // A page whose stream closes answers for it.
  const closing = await start("export default () => 4;");
  stream.end();
  expect(await closing.answer).toMatchObject({ ok: false });
  expect(await pages.evaluate("p1", "")).toMatchObject({
    error: expect.stringContaining("no open page p1"),
  });
});

test("an evaluation goes to the newest stream of a page's ID, and a stream without one gets an ID", async () => {
  const pages = new PageStreams();
  const open = (query: string, written: string[]) =>
    pages.start(
      "frame",
      new Request(`http://127.0.0.1/api/events${query}`),
      (text) => written.push(text),
    );
  const old: string[] = [];
  const reconnected: string[] = [];
  open("?page-id=p1", old);
  open("?page-id=p1", reconnected);
  const answer = pages.evaluate("p1", "");
  expect(old.some((t) => t.startsWith("event: eval"))).toBe(false);
  const token = reconnected.join("").match(/^data: (.+)$/m)?.[1] ?? "";
  await pages.evalRoute(
    new Request(`http://127.0.0.1/api/eval/${token}`, {
      method: "POST",
      body: JSON.stringify({ ok: true, result: "newest" }),
    }),
    token,
  );
  expect(await answer).toEqual({ ok: true, result: "newest" });
  open("?page-id=NOT/AN/ID", []);
  expect(pages.list().open.at(-1)?.id).toMatch(/^[0-9a-f]{8}$/);
});

test("an app stream lists as kind app with its bootstrap and commit, and isolates eval from pages", async () => {
  const pages = new PageStreams();
  const code = Promise.withResolvers<{ hash: string; needs: number } | null>();
  const written: string[] = [];
  const stream = pages.startApp(
    new Request(
      "http://127.0.0.1/api/app/events?app-id=a1&code=hash-new&bootstrap=2",
    ),
    (text) => written.push(text),
    code.promise,
  );
  expect(written).toEqual(["retry: 300\n\n"]);
  expect(pages.list().open).toMatchObject([
    {
      id: "a1",
      page: "app",
      path: null,
      code: "hash-new",
      bootstrap: 2,
      commit: null,
    },
  ]);

  code.resolve({ hash: "hash-new", needs: 1 });
  await code.promise;
  // Wait a microtask for startApp's .then handler.
  await Promise.resolve();
  expect(written[1]).toBe(
    `event: code\ndata: ${JSON.stringify({ hash: "hash-new", needs: 1 })}\n\n`,
  );
  expect(pages.list().app).toEqual({ hash: "hash-new", needs: 1 });
  expect(pages.list().open[0]).toMatchObject({
    id: "a1",
    page: "app",
    bootstrap: 2,
    commit: runningCode,
  });

  // An app running older code has commit: null, and an invalid bootstrap is null.
  const older = pages.startApp(
    new Request(
      "http://127.0.0.1/api/app/events?app-id=a2&code=hash-old&bootstrap=nope",
    ),
    () => {},
    code.promise,
  );
  expect(pages.list().open[1]).toMatchObject({
    id: "a2",
    page: "app",
    bootstrap: null,
    commit: null,
  });
  older.end();

  // Evaluating page/a1 does not hit app/a1.
  expect(await pages.evaluate("a1", "export default () => 1;")).toMatchObject({
    ok: false,
    error: expect.stringContaining("no open page a1"),
  });

  // Evaluating app/a1 sends event: eval on the app's stream and takes its answer.
  const pending = pages.evaluate(
    "a1",
    "export default () => 'from-app';",
    "app",
  );
  const token =
    written
      .findLast((t) => t.startsWith("event: eval\n"))
      ?.match(/^data: (.+)$/m)?.[1] ?? "";
  expect(token).not.toBe("");
  const served = await pages.evalRoute(
    new Request(`http://127.0.0.1/api/eval/${token}`),
    token,
  );
  expect(await served.text()).toBe("export default () => 'from-app';");
  await pages.evalRoute(
    new Request(`http://127.0.0.1/api/eval/${token}`, {
      method: "POST",
      body: JSON.stringify({ ok: true, result: "from-app" }),
    }),
    token,
  );
  expect(await pending).toEqual({ ok: true, result: "from-app" });

  // Closing the app's stream fails an in-flight app evaluation with an app message.
  const closing = pages.evaluate("a1", "export default () => 2;", "app");
  stream.end();
  expect(await closing).toEqual({
    ok: false,
    error: "the app's stream closed before it answered",
  });
  expect(await pages.evaluate("a1", "", "app")).toMatchObject({
    ok: false,
    error: expect.stringContaining("no open app a1"),
  });
});

test("wires StatusLogs connect/disconnect cleanly across page reconnects and app streams", () => {
  const logs = new StatusLogs();
  let changes = 0;
  const pages = new PageStreams({ logs, onChange: () => changes++ });

  const s1 = pages.start(
    "frame",
    new Request("http://127.0.0.1/api/events?page-id=p1&page-path=/status"),
    () => {},
  );
  expect(logs.pages.get("p1")?.connected).toBe(true);
  logs.pages.ingest("p1", {}, [{ level: "error", text: "boom" }]);

  // Overlapping reconnect keeps p1 connected when the older stream closes.
  const s2 = pages.start(
    "frame",
    new Request("http://127.0.0.1/api/events?page-id=p1&page-path=/status"),
    () => {},
  );
  s1.end();
  expect(logs.pages.get("p1")?.connected).toBe(true);

  // Closing the remaining stream marks p1 disconnected (and retains it because it had an error).
  s2.end();
  expect(logs.pages.get("p1")?.connected).toBe(false);

  // App stream connect/disconnect.
  const app = pages.startApp(
    new Request("http://127.0.0.1/api/app/events?app-id=a1&bootstrap=2"),
    () => {},
  );
  expect(logs.apps.get("a1")?.connected).toBe(true);
  app.end();
  // Calling end() twice is idempotent.
  app.end();
  expect(logs.apps.get("a1")?.connected).toBe(false);
  expect(changes).toBeGreaterThanOrEqual(4);
});
