// The server's side of Ama, the desktop app (APP.org, "The backend's side"):
// builds `src/app/logic.ts` into a Node ES module with `electron` left
// external, serves the bundle at `GET /api/app/logic` (`APP_ROUTES.logic`),
// and serves the app's Server-Sent Events stream at `GET /api/app/events`
// (`APP_ROUTES.events`).
//
// Startup time: L5 of BRIEF.org asks for a server restart in about 0.2 s, so
// the build runs asynchronously in the background (or on the first request) and
// its result is kept for the server's run. A compiled executable (`/$bunfs/`)
// has no source files on disk and reads the compile-time embedded bundle from
// `src/server/app-bundle.ts` instead.
//
// Protocol between the backend and the app's bootstrap (for `src/app/bootstrap.ts`):
//
// 1. Logic stream:
//    `GET /api/app/events?app-id=<id>&code=<hash>&bootstrap=<n>`
//    - `app-id`: 1..36 chars of `[a-z0-9-]`, stable across reconnects of one app run.
//    - `code`: SHA-256 hex of the logic currently running in the app, or omitted before attach.
//    - `bootstrap`: positive integer matching `BOOTSTRAP` in `bootstrap.ts`.
//    The server immediately writes `retry: 300\n\n`, and once the logic bundle is
//    ready writes `event: code\ndata: {"hash":"<sha256>","needs":<n>}\n\n` (`AppCode`).
//    Each open stream is listed in `PageStreams` as kind `"app"` (`app/<id>` in
//    `ama live status`), with the server's commit when `code === hash`.
//
// 2. Logic bundle:
//    `GET /api/app/logic` or `GET /api/app/logic?hash=<sha256>`
//    - Answers `200 OK` (`Content-Type: text/javascript; charset=utf-8`,
//      `Cache-Control: no-store`) with the Node ES module bytes.
//    - When `?hash=H` does not match the served bundle's SHA-256, answers `404`.
//
// 3. Live evaluation (`ama live eval app/<id> FILE`):
//    - The server sends `event: eval\ndata: <token>\n\n` on the app's open
//      `/api/app/events` stream (`<token>` is a single-use opaque string).
//    - The bootstrap fetches `GET /api/eval/<encodeURIComponent(token)>`.
//      The response is `200 OK` (`text/javascript; charset=utf-8`), an ES module
//      whose default export is `(host) => unknown | Promise<unknown>` and whose
//      runtime imports are limited to `electron` and Node's `node:*` built-ins.
//      (Returns `404` if the token is unknown, answered, or timed out after 60 s.)
//    - The bootstrap writes the JavaScript to a temporary `.mjs` file, imports it
//      with `import(pathToFileURL(file).href)`, runs its default export against
//      the bootstrap's `host` object (matching `answerOf` in `src/live/answer.ts`:
//      JSON-round-tripping the result, turning `undefined` into `null`, and
//      catching throws into `{ ok: false, error }`), and deletes the temp file.
//    - The bootstrap posts the JSON `EvalAnswer` back to
//      `POST /api/eval/<encodeURIComponent(token)>` with headers:
//        - `Content-Type: application/json`
//        - `Origin: <backend origin>` (required by `checkAction` in `checks.ts`,
//          since Node's `fetch` sends no `Origin` header by default)
//      and body `{"ok":true,"result":<json>}` or `{"ok":false,"error":"<msg>"}`.
//      The server answers `204 No Content`.

import type { Server } from "bun";
import { NEEDS } from "../app/needs.ts";
import type { AppCode } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import { APP_LOGIC_ENTRY } from "./app-macro.ts";
import { errorResponse } from "./checks.ts";
import { type PageStreams, RETRY } from "./page-streams.ts";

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
 * `NEEDS`. In a compiled executable with the default entry, returns the
 * compile-time embedded bundle from `src/server/app-bundle.ts`.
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
    const result = await Bun.build({
      entrypoints: [entry],
      target: "node",
      format: "esm",
      external: ["electron"],
    });
    if (!result.success) {
      const details = result.logs.map((l) => l.message).join("; ");
      throw new Error(
        `could not build ${entry}${details ? `: ${details}` : ""}`,
      );
    }
    const output = result.outputs[0];
    if (!output) throw new Error(`build of ${entry} produced no output`);
    bytes = new Uint8Array(await output.arrayBuffer());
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
  private resolved: AppLogicBundle | null = null;
  private readonly build: () => Promise<AppLogicBundle>;

  constructor(build: () => Promise<AppLogicBundle> = () => buildAppLogic()) {
    this.build = build;
  }

  /** The served `AppCode`, once the build succeeded, or null before / on error. */
  get current(): AppCode | null {
    return this.resolved
      ? { hash: this.resolved.hash, needs: this.resolved.needs }
      : null;
  }

  /** Starts the build if needed and returns the bundle, or null on build failure. */
  get(): Promise<AppLogicBundle | null> {
    if (!this.pending) {
      this.pending = this.build().then(
        (bundle) => {
          this.resolved = bundle;
          return bundle;
        },
        (err) => {
          console.error(
            `could not build the app's logic: ${errorMessage(err)}`,
          );
          return null;
        },
      );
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
      },
    });
  }

  /**
   * `GET /api/app/events` (`APP_ROUTES.events`): the app's SSE stream.
   * Writes `retry: 300`, then `event: code` (`AppCode`), and registers the
   * stream as kind `"app"` in `pages` so `GET /api/pages`, `ama live status`,
   * and `ama live eval app/<id>` see it.
   */
  eventStream(
    req: Request,
    server: Pick<Server<undefined>, "timeout">,
    pages: PageStreams | undefined,
  ): Response {
    if (req.method !== "GET") return errorResponse(405, "use GET");
    server.timeout(req, 0);
    const encoder = new TextEncoder();
    let ended = false;
    let end = () => {};
    const close = () => {
      if (ended) return;
      ended = true;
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
        const appCode = this.code();
        if (pages) {
          end = pages.startApp(req, write, appCode, this.current).end;
        } else {
          write(RETRY);
          void appCode.then((code) => {
            if (code && !ended) {
              write(`event: code\ndata: ${JSON.stringify(code)}\n\n`);
            }
          });
        }
      },
      cancel: () => {
        close();
      },
    });
    req.signal.addEventListener("abort", () => close(), { once: true });
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  }
}
