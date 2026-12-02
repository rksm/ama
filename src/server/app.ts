// The server's side of Ama, the desktop app (BRIEF.org, "The backend's side"),
// plus the local `ama app` CLI command (BRIEF.org, "Config and `ama app`"):
// builds `src/app/logic.ts` into a Node ES module with `electron` left
// external, serves the bundle at `GET /api/app/logic` (`APP_ROUTES.logic`),
// and serves the app's Server-Sent Events stream at `GET /api/app/events`
// (`APP_ROUTES.events`).
//
// Startup time: L5 of BRIEF.org asks for a server restart in about 0.2 s, so
// the build runs asynchronously in the background (or on the first request) and
// its result is kept for the server's run. A compiled executable (`/$bunfs/`)
// has no source files on disk and reads the compile-time embedded bundle from
// `src/server/app-bundle.ts` instead. Source builds run `bun build` with a
// fixed working directory (`REPO_ROOT`) so the bundle's path comments and
// SHA-256 depend only on the code, never on the service's working directory or
// snapshot path.
//
// Protocol between the backend and the app's bootstrap (for `src/app/bootstrap.ts`):
//
// 1. Settings at launch:
//    `ama app --settings` prints config.yaml's `app` section as JSON (`AppSettings`).
//    It checks only the `app` section (and YAML syntax) so unrelated keys from
//    newer live code on another machine do not block launch. If it exits
//    non-zero (broken YAML or invalid `app` section), the bootstrap should fall
//    back to `{ url: null, spellcheck: ["en-US", "de-DE"] }` and report the error.
//
// 2. Logic stream:
//    `GET /api/app/events?app-id=<id>&code=<hash>&bootstrap=<n>`
//    - `app-id`: 1..36 chars of `[a-z0-9-]`, stable across reconnects of one app run.
//    - `code`: SHA-256 hex of the logic currently running in the app, or omitted before attach.
//    - `bootstrap`: positive integer matching `BOOTSTRAP` in `bootstrap.ts`.
//    The server immediately writes `retry: 300\n\n`, once the logic bundle is
//    ready writes `event: code\ndata: {"hash":"<sha256>","needs":<n>}\n\n` (`AppCode`),
//    and writes a `: ping\n\n` keep-alive comment every 60 s so idle connections
//    are not cut by Node's 5-minute undici `bodyTimeout` or intermediate proxies.
//    Node has no built-in `EventSource`, so the bootstrap parses `retry:`,
//    `event:`, and `data:` lines itself and ignores `:` comment lines (and may
//    use Electron's `net.fetch` or disable undici's `bodyTimeout`).
//    Each open stream is listed in `PageStreams` as kind `"app"` (`app/<id>` in
//    `ama live status`), with the server's commit when `code === hash`.
//    After the bootstrap successfully swaps to a new logic and attaches it, it
//    MUST close this stream and reopen it with `code=<new hash>` so the server
//    updates the entry and `ama live status` shows the new commit instead of
//    "older code".
//
// 3. Logic bundle:
//    `GET /api/app/logic` or `GET /api/app/logic?hash=<sha256>`
//    - Answers `200 OK` (`Content-Type: text/javascript; charset=utf-8`,
//      `Cache-Control: no-store`, `X-Ama-Needs: <needs>`, `X-Ama-Hash: <sha256>`)
//      with the Node ES module bytes so the bootstrap can check `NEEDS` before
//      importing.
//    - When `?hash=H` does not match the served bundle's SHA-256, answers `404`.
//
// 4. Live evaluation (`ama live eval app/<id> FILE`):
//    - The server sends `event: eval\ndata: <token>\n\n` on the app's open
//      `/api/app/events` stream (`<token>` is a single-use opaque string).
//    - The bootstrap fetches `GET /api/eval/<encodeURIComponent(token)>`.
//      The response is `200 OK` (`text/javascript; charset=utf-8`), an ES module
//      whose default export is `(host) => unknown | Promise<unknown>` and whose
//      runtime imports are limited to `electron` and Node's `node:*` built-ins.
//      (Returns `404` if the token is unknown, answered, or timed out after 60 s.)
//    - The bootstrap writes the JavaScript to a temporary `.mjs` file, imports
//      it with `import(pathToFileURL(file).href)` via `answerOf` from
//      `src/live/answer.ts` (passing `() => host`), and deletes the temp file.
//    - The bootstrap posts the JSON `EvalAnswer` back to
//      `POST /api/eval/<encodeURIComponent(token)>` with headers:
//        - `Content-Type: application/json`
//        - `Origin: <backend origin>` (required by `checkAction` in `checks.ts`,
//          since Node's `fetch` sends no `Origin` header by default)
//      and body `{"ok":true,"result":<json>}` or `{"ok":false,"error":"<msg>"}`.
//      The server answers `204 No Content`.

import { parseArgs } from "node:util";
import type { Server } from "bun";
import { NEEDS } from "../app/needs.ts";
import { type Env, configFile as machineConfigFile } from "../runner/paths.ts";
import type { AppCode } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  APP_LOGIC_ENTRY,
  appLogicBuildArgs,
  appLogicBuildCwd,
} from "./app-macro.ts";
import { errorResponse } from "./checks.ts";
import { readAppSettings } from "./config.ts";
import type { PageStreams } from "./page-streams.ts";

/** How often `/api/app/events` sends a `: ping` keep-alive comment while idle. */
const KEEP_ALIVE_MS = 60_000;

/** Usage of `ama app`. */
export const APP_USAGE = `Usage:
  ama app [URL...]
      Starts Ama, the desktop app ($AMA_APP), with any URLs or flags to pass
      along. Fails when $AMA_APP is not set.
  ama app --settings [--config FILE]
      Prints config.yaml's app section as JSON, for the app's bootstrap.
      --config defaults to $AMA_CONFIG, else ~/.config/all-my-agents/config.yaml.`;

/**
 * `ama app [URL...]` and `ama app --settings` (BRIEF.org, "Config and `ama app`").
 * Runs `$AMA_APP` with all arguments, or prints config.yaml's `app` section as JSON.
 */
export async function appCommand(
  args: string[],
  env: Env,
  say: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    say(APP_USAGE);
    return 0;
  }
  if (args[0] === "--settings") {
    let values: { settings?: boolean; config?: string; help?: boolean };
    let positionals: string[];
    try {
      ({ values, positionals } = parseArgs({
        args,
        options: {
          settings: { type: "boolean" },
          config: { type: "string" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }));
    } catch (err) {
      console.error(
        `ama app: ${errorMessage(err)}\nRun ama app --help for the usage.`,
      );
      return 2;
    }
    if (values.help) {
      say(APP_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      console.error(
        `ama app --settings takes no arguments, got ${JSON.stringify(positionals[0])}\nRun ama app --help for the usage.`,
      );
      return 2;
    }
    const file = values.config ?? machineConfigFile(env);
    try {
      say(JSON.stringify(readAppSettings(file), null, 2));
      return 0;
    } catch (err) {
      console.error(`ama app: ${file}: ${errorMessage(err)}`);
      return 1;
    }
  }
  const program = env.AMA_APP;
  if (!program) {
    console.error(
      "Ama, the desktop app, is not installed (AMA_APP is not set).",
    );
    return 1;
  }
  try {
    const child = Bun.spawn([program, ...args], {
      env: env as Record<string, string>,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return await child.exited;
  } catch (err) {
    console.error(`ama app: cannot run ${program}: ${errorMessage(err)}`);
    return 1;
  }
}

/** The built app logic bundle, its SHA-256 hex digest, and the bootstrap version it needs. */
export interface AppLogicBundle {
  /** UTF-8 bytes of the Node ES module bundle. */
  bytes: Uint8Array<ArrayBuffer>;
  /** SHA-256 of `bytes`, in lowercase hex. */
  hash: string;
  /** Minimum `BOOTSTRAP` version needed (`NEEDS` from `src/app/needs.ts`). */
  needs: number;
}

/** Whether this process runs from a `bun build --compile` executable. */
const isCompiled = () => import.meta.path.startsWith("/$bunfs/");

/**
 * Builds `src/app/logic.ts` (or a custom `entry` in tests) into an ES module
 * for Node with `electron` left external, and returns its bytes, SHA-256, and
 * `NEEDS`.
 *
 * In a compiled executable with the default entry, returns the compile-time
 * embedded bundle from `src/server/app-bundle.ts`. From source, spawns
 * `bun build` with a fixed `cwd` so the emitted path comments (and SHA-256)
 * never depend on the server's working directory or snapshot path.
 */
export async function buildAppLogic(
  entry = APP_LOGIC_ENTRY,
  needs = NEEDS,
): Promise<AppLogicBundle> {
  let bytes: Uint8Array<ArrayBuffer>;
  if (isCompiled() && entry === APP_LOGIC_ENTRY) {
    const { BUNDLED_LOGIC } = await import("./app-bundle.ts");
    bytes = new TextEncoder().encode(BUNDLED_LOGIC);
  } else {
    const child = Bun.spawn([process.execPath, ...appLogicBuildArgs(entry)], {
      cwd: appLogicBuildCwd(entry),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [raw, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) {
      const details = stderr.trim();
      throw new Error(
        `could not build ${entry}${details ? `: ${details}` : ""}`,
      );
    }
    bytes = new Uint8Array(raw);
  }
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return { bytes, hash, needs };
}

/**
 * Builds and serves the app's logic bundle and SSE stream for one server run.
 * The build runs at most once per instance (started in the background or on
 * first demand) so it never slows server startup.
 */
export class AppLogic {
  private pending: Promise<AppLogicBundle | null> | null = null;
  private readonly build: () => Promise<AppLogicBundle>;
  private readonly keepAliveMs: number;

  constructor(
    build: () => Promise<AppLogicBundle> = () => buildAppLogic(),
    keepAliveMs = KEEP_ALIVE_MS,
  ) {
    this.build = build;
    this.keepAliveMs = keepAliveMs;
  }

  /** Starts the build if needed and returns the bundle, or null on build failure. */
  get(): Promise<AppLogicBundle | null> {
    if (!this.pending) {
      this.pending = this.build().catch((err) => {
        console.error(`could not build the app's logic: ${errorMessage(err)}`);
        return null;
      });
    }
    return this.pending;
  }

  /** Resolves to `{ hash, needs }` once built, or null on build failure. */
  code(): Promise<AppCode | null> {
    return this.get().then((bundle) =>
      bundle ? { hash: bundle.hash, needs: bundle.needs } : null,
    );
  }

  /**
   * `GET /api/app/logic` (`APP_ROUTES.logic`): serves the Node ES module bundle.
   * With `?hash=H`, returns `404` when `H` does not match the served bundle's hash.
   */
  async logicRoute(req: Request): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    const bundle = await this.get();
    if (!bundle) return errorResponse(500, "could not build the app's logic");
    const wanted = new URL(req.url).searchParams.get("hash");
    if (wanted !== null && wanted !== bundle.hash) {
      return errorResponse(404, "no logic with that hash");
    }
    return new Response(bundle.bytes, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Ama-Needs": String(bundle.needs),
        "X-Ama-Hash": bundle.hash,
      },
    });
  }

  /**
   * `GET /api/app/events` (`APP_ROUTES.events`): the app's SSE stream.
   * Writes `retry: 300`, then `event: code` (`AppCode`), sends `: ping` while
   * idle, and registers the stream as kind `"app"` in `pages` so
   * `GET /api/pages`, `ama live status`, and `ama live eval app/<id>` see it.
   */
  eventStream(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
    pages: PageStreams,
  ): Response {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    server.timeout(req, 0);
    const encoder = new TextEncoder();
    let ended = false;
    let end = () => {};
    let ping: Timer | undefined;
    const close = () => {
      if (ended) return;
      ended = true;
      clearInterval(ping);
      end();
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => {
          if (ended) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            close(); // the app went away
          }
        };
        end = pages.startApp(req, write, this.code()).end;
        if (this.keepAliveMs > 0) {
          ping = setInterval(() => write(": ping\n\n"), this.keepAliveMs);
          ping.unref?.();
        }
      },
      cancel: () => {
        close();
      },
    });
    req.signal.addEventListener("abort", () => close(), { once: true });
    if (req.signal.aborted) close();
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }
}
