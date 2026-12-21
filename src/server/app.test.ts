import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEEDS } from "../app/needs.ts";
import { USAGE } from "../cli.ts";
import { runningCode } from "../live/code.ts";
import { APP_ROUTES, type AppCode } from "../shared/app.ts";
import { AppLogic, appCommand, buildAppLogic } from "./app.ts";
import { buildAppLogicSync } from "./app-macro.ts";
import { Cleaner } from "./cleanup.ts";
import { ClosedList } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import { Switcher } from "./harness.ts";
import type { Target } from "./machine.ts";
import { PageStreams } from "./page-streams.ts";
import { type RefreshClient, Refresher } from "./refresh.ts";
import { serve } from "./server.ts";
import { Store } from "./state.ts";

const MAIN = join(import.meta.dir, "..", "main.ts");
const sha256 = (bytes: Uint8Array | string) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Wraps an SSE response stream so a test can read incrementally until a predicate holds. */
function sseReader(res: Response) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  let text = "";
  return {
    async until(done: (soFar: string) => boolean): Promise<string> {
      while (!done(text)) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        text += decoder.decode(value, { stream: true });
      }
      return text;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

test("buildAppLogic bundles src/app/logic.ts as Node ESM with a cwd-independent SHA-256 and NEEDS, leaving electron external", async () => {
  const bundle = await buildAppLogic();
  expect(bundle.needs).toBe(NEEDS);
  expect(bundle.hash).toBe(sha256(bundle.bytes));
  const text = new TextDecoder().decode(bundle.bytes);
  expect(text).toContain("attach");
  expect(text).toContain("NEEDS");

  // Running from another working directory produces the exact same bytes and
  // hash, and matches the compile-time macro helper byte-for-byte.
  const prevCwd = process.cwd();
  process.chdir(tmpdir());
  try {
    const fromTmp = await buildAppLogic();
    expect(fromTmp.hash).toBe(bundle.hash);
    expect(new TextDecoder().decode(fromTmp.bytes)).toBe(text);
    expect(buildAppLogicSync()).toBe(text);
  } finally {
    process.chdir(prevCwd);
  }

  // Also check a module that imports electron and node:* built-ins.
  const dir = await makeTempDir("ama-app-build-");
  const entry = join(dir, "logic.ts");
  await writeFile(
    entry,
    [
      'import { BaseWindow } from "electron";',
      'import { join } from "node:path";',
      "export const NEEDS = 2;",
      'export function attach() { return [BaseWindow, join("a", "b")]; }',
      "",
    ].join("\n"),
  );
  const custom = await buildAppLogic(entry, 2);
  const customText = new TextDecoder().decode(custom.bytes);
  expect(custom.needs).toBe(2);
  expect(custom.hash).toBe(sha256(custom.bytes));
  expect(customText).toMatch(/from\s+"electron"/);
  expect(customText).toMatch(/from\s+"node:path"/);
  expect(customText).toContain("export");
  expect(buildAppLogicSync(entry)).toBe(customText);
});

test("AppLogic builds once, serves GET /api/app/logic with ?hash check, and streams retry, code, and keep-alive on /api/app/events", async () => {
  let builds = 0;
  const payload = new TextEncoder().encode("export function attach() {}\n");
  const expectedHash = sha256(payload);
  const gate = Promise.withResolvers<void>();
  const app = new AppLogic(async () => {
    builds++;
    await gate.promise;
    return { bytes: payload, hash: expectedHash, needs: 3 };
  }, 25);
  const pages = new PageStreams();
  const local: Target = { id: "local", label: "storm", ssh: null };
  const store = new Store([local]);
  const refresher = new Refresher(store, [local], {
    client: {} as RefreshClient,
    concurrency: 1,
    machines: new Map(),
  });
  const server = serve({
    port: 0,
    store,
    refresher,
    targets: [local],
    cleaner: new Cleaner(store),
    switcher: new Switcher(store, new Map()),
    conversations: {} as ConversationReader,
    save: () => {},
    closed: new ClosedList([]),
    pages,
    app,
  });
  cleanups.push(() => {
    refresher.stop();
    server.stop(true);
  });

  // Host header protection and method checks apply to both routes.
  const badHost = await fetch(new URL(APP_ROUTES.logic, server.url), {
    headers: { Host: "evil.example:4781" },
  });
  expect(badHost.status).toBe(403);
  const badMethod = await fetch(new URL(APP_ROUTES.logic, server.url), {
    method: "POST",
  });
  expect(badMethod.status).toBe(405);
  const badEventsMethod = await fetch(new URL(APP_ROUTES.events, server.url), {
    method: "POST",
  });
  expect(badEventsMethod.status).toBe(405);

  // Open the app's SSE stream before the build resolves: retry arrives immediately.
  const ac = new AbortController();
  cleanups.push(() => ac.abort());
  const streamRes = await fetch(
    new URL(
      `${APP_ROUTES.events}?app-id=ama-1&code=${expectedHash}&bootstrap=3`,
      server.url,
    ),
    { signal: ac.signal },
  );
  expect(streamRes.status).toBe(200);
  expect(streamRes.headers.get("content-type")).toBe("text/event-stream");
  expect(streamRes.headers.get("cache-control")).toBe("no-store");

  const stream = sseReader(streamRes);
  expect(await stream.until((t) => t.includes("retry: 300\n\n"))).toStartWith(
    "retry: 300\n\n",
  );
  // Now resolve the build; `event: code` and a `: ping` keep-alive arrive.
  gate.resolve();
  const expectedCode: AppCode = { hash: expectedHash, needs: 3 };
  const received = await stream.until(
    (t) => t.includes("event: code\n") && t.includes(": ping\n\n"),
  );
  expect(received).toContain(
    `event: code\ndata: ${JSON.stringify(expectedCode)}\n\n`,
  );
  expect(received).toContain(": ping\n\n");

  // GET /api/pages lists the open app with its commit and bootstrap version.
  const listed = (await (
    await fetch(new URL("/api/pages", server.url))
  ).json()) as {
    app: AppCode | null;
    open: {
      id: string;
      page: string;
      code: string | null;
      bootstrap?: number | null;
      commit: string | null;
    }[];
  };
  expect(listed.app).toEqual(expectedCode);
  const openApp = listed.open.find((p) => p.id === "ama-1");
  expect(openApp).toMatchObject({
    id: "ama-1",
    page: "app",
    code: expectedHash,
    bootstrap: 3,
    commit: runningCode,
  });

  // GET /api/app/logic serves the bundle, and ?hash=H enforces the exact hash.
  const okRes = await fetch(new URL(APP_ROUTES.logic, server.url));
  expect(okRes.status).toBe(200);
  expect(okRes.headers.get("content-type")).toBe(
    "text/javascript; charset=utf-8",
  );
  expect(okRes.headers.get("cache-control")).toBe("no-store");
  expect(okRes.headers.get("x-ama-needs")).toBe("3");
  expect(okRes.headers.get("x-ama-hash")).toBe(expectedHash);
  expect(await okRes.text()).toBe("export function attach() {}\n");

  const matchRes = await fetch(
    new URL(`${APP_ROUTES.logic}?hash=${expectedHash}`, server.url),
  );
  expect(matchRes.status).toBe(200);
  expect(matchRes.headers.get("x-ama-needs")).toBe("3");
  expect(matchRes.headers.get("x-ama-hash")).toBe(expectedHash);
  expect(await matchRes.text()).toBe("export function attach() {}\n");

  const missRes = await fetch(
    new URL(`${APP_ROUTES.logic}?hash=deadbeef`, server.url),
  );
  expect(missRes.status).toBe(404);

  // The build ran only once across all requests.
  expect(builds).toBe(1);

  // Disconnecting removes the app from PageStreams.
  await stream.cancel();
  ac.abort();
  for (let i = 0; i < 40 && pages.list().open.length > 0; i++) {
    await Bun.sleep(10);
  }
  expect(pages.list().open).toEqual([]);
});

test("AppLogic handles a failed build without crashing: 500 on logic, null code", async () => {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const app = new AppLogic(async () => {
      throw new Error("syntax error in logic");
    });
    const res = await app.logicRoute(
      new Request(`http://127.0.0.1${APP_ROUTES.logic}`),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "could not build the app's logic",
    });
    expect(await app.code()).toBeNull();
    expect(errors).toHaveLength(1);
  } finally {
    console.error = origError;
  }
});

test("ama app --settings prints the app section of config.yaml as JSON, and ama app runs $AMA_APP", async () => {
  expect(USAGE).toContain("ama app [URL...]");
  expect(USAGE).toContain("ama app --settings");

  const dir = await makeTempDir("ama-app-cli-");
  const missing = join(dir, "missing.yaml");
  const configFile = join(dir, "config.yaml");
  await writeFile(
    configFile,
    "unknown-future-key: 1\napp:\n  url: https://storm.example.ts.net\n  spellcheck: [en-GB]\n",
  );
  const badConfig = join(dir, "bad.yaml");
  await writeFile(badConfig, "app:\n  url: ftp://wrong\n");

  // Missing config yields defaults.
  const outDefault: string[] = [];
  expect(
    await appCommand(["--settings"], { AMA_CONFIG: missing }, (line) =>
      outDefault.push(line),
    ),
  ).toBe(0);
  expect(JSON.parse(outDefault.join("\n"))).toEqual({
    url: null,
    spellcheck: ["en-US", "de-DE"],
  });

  // Existing config via --config ignores unrelated keys outside `app`.
  const outConfigured: string[] = [];
  expect(
    await appCommand(
      ["--settings", "--config", configFile],
      { AMA_CONFIG: missing },
      (line) => outConfigured.push(line),
    ),
  ).toBe(0);
  expect(JSON.parse(outConfigured.join("\n"))).toEqual({
    url: "https://storm.example.ts.net",
    spellcheck: ["en-GB"],
  });

  // --help and --settings --help print usage and exit 0.
  const helpLines: string[] = [];
  expect(await appCommand(["--help"], {}, (l) => helpLines.push(l))).toBe(0);
  expect(
    await appCommand(["--settings", "--help"], {}, (l) => helpLines.push(l)),
  ).toBe(0);
  expect(helpLines).toHaveLength(2);
  expect(helpLines[0]).toContain("ama app --settings");

  // Bad app config exits 1; extra positional for --settings exits 2.
  const errSpy = console.error;
  const errs: string[] = [];
  console.error = (...args: unknown[]) => errs.push(args.map(String).join(" "));
  try {
    expect(await appCommand(["--settings", "--config", badConfig], {})).toBe(1);
    expect(errs.at(-1)).toContain("http or https URL");
    expect(await appCommand(["--settings", "extra"], {})).toBe(2);
    // Unset AMA_APP says the Ama app is not installed.
    expect(await appCommand([], {})).toBe(1);
    expect(errs.at(-1)).toContain("not installed");
  } finally {
    console.error = errSpy;
  }

  // Subprocess dispatch via `src/main.ts` forwards arguments and exit code to $AMA_APP.
  const recordFile = join(dir, "args.txt");
  const fakeApp = join(dir, "fake-ama-app.sh");
  await writeFile(
    fakeApp,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(recordFile)}\nexit \${FAKE_EXIT:-0}\n`,
  );
  await chmod(fakeApp, 0o755);

  const ran = Bun.spawn(
    [
      process.execPath,
      MAIN,
      "app",
      "https://storm.example.ts.net/agents/storm/a1",
      "--user-data-dir=/tmp/test",
    ],
    {
      env: { ...process.env, AMA_APP: fakeApp, FAKE_EXIT: "7" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(await ran.exited).toBe(7);
  expect(await Bun.file(recordFile).text()).toBe(
    "https://storm.example.ts.net/agents/storm/a1\n--user-data-dir=/tmp/test\n",
  );
});
