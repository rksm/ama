// ama live eval (BRIEF.org, "Evaluation"): runs a module file against a
// component's live object, and prints the result as JSON. The component
// imports the file, calls its default export with its live object, answers
// the result, and writes the evaluation into code/log.jsonl. The server's
// live object is the value that startDashboard returns. The server takes
// the file's path on a Unix socket in the runtime folder, which only
// Robert's processes reach: no HTTP route evaluates code. A runner's logic
// takes it as a request eval on the agent's socket (runner.ts).

import { chmod, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { send } from "../runner/commands.ts";
import {
  type Env,
  runtimeDir,
  sessionName,
  sessionPaths,
} from "../runner/paths.ts";
import type { PageStreams } from "../server/page-streams.ts";
import { errorMessage } from "../shared/errors.ts";
import { answerOf, type EvalAnswer } from "./answer.ts";
import { LiveError, log, type Service } from "./apply.ts";

/** How much of a result or an error the log keeps. */
const LOGGED = 10_000;

/**
 * The eval socket of the server on `port`. The port names it, so a test's
 * server never takes the socket of Robert's.
 */
export function serverSocket(env: Env, port: string): string {
  return join(runtimeDir(env), `server-${port}.sock`);
}

/**
 * Runs the module file as it is now in the component, which `run` does with
 * the file's real path and text, and logs the evaluation with the file's
 * text. Answers the result as JSON data, or the error, and never throws.
 */
export async function evaluate(
  component: string,
  file: string,
  env: Env,
  run: (real: string, source: string) => Promise<EvalAnswer>,
): Promise<EvalAnswer> {
  let source = "";
  let answer: EvalAnswer;
  try {
    const real = await realpath(file);
    source = await readFile(real, "utf8");
    answer = await run(real, source);
  } catch (err) {
    answer = {
      ok: false,
      error: errorMessage(err),
    };
  }
  // String: a page's answer has its shape checked, but not its result.
  const detail = String(
    answer.ok ? JSON.stringify(answer.result) : answer.error,
  );
  await log(env, {
    at: Date.now(),
    kind: "eval",
    component,
    file,
    source,
    result: answer.ok ? "ok" : "error",
    detail: detail.slice(0, LOGGED),
  }).catch((err: Error) =>
    console.error(`ama: cannot log the evaluation of ${file}: ${err.message}`),
  );
  return answer;
}

/**
 * Imports the module at its real path in this process, as it is now, and
 * answers what its default export makes of the live object: in the server,
 * and in a runner's logic.
 */
export function importAnswer(
  real: string,
  live: () => unknown,
): Promise<EvalAnswer> {
  // Bun keeps a module's code by its real path, also for a new query
  // string. Without the entry, the import reads the file again. The modules
  // that the file imports stay as they loaded first.
  delete require.cache[real];
  return answerOf(() => import(real), live);
}

/** Whether `specifier` is an allowed runtime import in an `app/<id>` eval module. */
const isAppImport = (specifier: string): boolean =>
  specifier === "electron" ||
  (specifier.startsWith("node:") && isBuiltin(specifier));

/** Runs the module at its real path in the server, in a page, or in the desktop app. */
function run(
  component: string,
  real: string,
  source: string,
  live: { pages: PageStreams },
): Promise<EvalAnswer> {
  if (component === "server") return importAnswer(real, () => live);
  const page = /^page\/(.+)$/.exec(component)?.[1];
  const app = /^app\/(.+)$/.exec(component)?.[1];
  if (page || app) {
    // The transpiler keeps an import whose names only types use, unless told.
    const transpiler = new Bun.Transpiler({
      loader: "ts",
      trimUnusedImports: true,
    });
    const js = transpiler.transformSync(source);
    const imports = transpiler.scanImports(js).map((i) => i.path);
    if (page) {
      // The page imports the module from the server's origin, so its own
      // imports would resolve there: a page's module imports only types.
      if (imports.length > 0) {
        throw new Error(
          `a page's module imports only types, and this one imports ${imports.join(", ")}`,
        );
      }
      return live.pages.evaluate(page, js, "frame");
    }
    // The app's bootstrap writes the fetched JS to a temp .mjs file and
    // imports it in Electron's Node main process (protocol in src/server/app.ts),
    // so only `electron` and `node:*` built-in modules may be imported.
    const disallowed = imports.filter((i) => !isAppImport(i));
    if (disallowed.length > 0) {
      throw new Error(
        `an app's module imports only types, electron, and node:* built-ins, and this one imports ${disallowed.join(", ")}`,
      );
    }
    return live.pages.evaluate(app as string, js, "app");
  }
  throw new Error(
    `no component ${component}; the server takes server, page/<id>, or app/<id>`,
  );
}

/**
 * Serves evaluations on the socket, until the returned function closes it.
 * A request is one line {"component": <name>, "file": <absolute path>}.
 */
export async function serveEval(
  socket: string,
  live: { pages: PageStreams },
  env: Env,
): Promise<() => void> {
  // A folder for Robert only, as the runners' sockets have.
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  await chmod(dirname(socket), 0o700);
  // The socket's port is this server's, so a socket there is left from a
  // server that ended.
  await rm(socket, { force: true });
  const server = createServer((conn) => {
    let text = "";
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("data", async (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      conn.removeAllListeners("data");
      let request: { component?: unknown; file?: unknown } | null = null;
      try {
        request = JSON.parse(text.slice(0, end));
      } catch {}
      const component = request?.component;
      const file = request?.file;
      const answer: EvalAnswer =
        typeof component === "string" &&
        typeof file === "string" &&
        isAbsolute(file)
          ? await evaluate(component, file, env, (real, source) =>
              run(component, real, source, live),
            )
          : {
              ok: false,
              error:
                'a request is {"component": <name>, "file": <absolute path>}',
            };
      conn.end(`${JSON.stringify(answer)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return () => server.close();
}

/**
 * ama live eval: evaluates the file in the component, server or page/<id>,
 * and prints the result as JSON or the error. Returns the exit code.
 */
export async function evalCommand(
  component: string,
  file: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
): Promise<number> {
  // runner/<session>/<id> as ama live status names it, or runner/<id> in
  // this machine's session.
  const runner = /^runner\/(?:([^/]+)\/)?([^/]+)$/.exec(component);
  const answer = runner
    ? await askRunner(runner[1], runner[2] as string, resolve(file), env)
    : await ask(serverSocket(env, new URL(service.url).port), {
        component,
        file: resolve(file),
      });
  if (!answer.ok) {
    console.error(answer.error);
    return 1;
  }
  say(JSON.stringify(answer.result, null, 2));
  return 0;
}

/**
 * Sends the request eval to the logic of the agent's runner, which logs it,
 * and returns its answer.
 */
async function askRunner(
  session: string | undefined,
  id: string,
  file: string,
  env: Env,
): Promise<EvalAnswer> {
  try {
    const paths = sessionPaths(sessionName(session, env), env);
    const answer = await send(paths, id, { type: "eval", file });
    return answer.ok
      ? { ok: true, result: answer.result }
      : { ok: false, error: String(answer.message ?? answer.error) };
  } catch (err) {
    throw new LiveError(
      `runner/${id}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

/** Sends the request to the eval socket, and returns the answer. */
async function ask(
  socket: string,
  request: { component: string; file: string },
): Promise<EvalAnswer> {
  const text = await new Promise<string>((resolve, reject) => {
    const conn = createConnection(socket);
    let text = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on("data", (chunk) => {
      text += chunk;
    });
    conn.on("end", () => resolve(text));
    conn.on("error", reject);
  }).catch((err: Error) => {
    throw new LiveError(
      `the server takes no evaluation at ${socket}: ${err.message}`,
    );
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new LiveError("the server closed without a whole answer");
  }
}
