// ama live eval (LIVE.org, "Evaluation"): runs a module file against a
// component's live object, and prints the result as JSON. The component
// imports the file, calls its default export with its live object, answers
// the result, and writes the evaluation into code/log.jsonl. The server's
// live object is the value that startDashboard returns. The server takes
// the file's path on a Unix socket in the runtime folder, which only
// Robert's processes reach: no HTTP route evaluates code.

import { chmod, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Env, runtimeDir } from "../runner/paths.ts";
import { LiveError, log, type Service } from "./apply.ts";

/** A component's answer to an evaluation: one line of JSON on the socket. */
export type EvalAnswer =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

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
 * Imports the module file as it is now, calls its default export with the
 * live object, and logs the evaluation with the file's text. Answers the
 * result as JSON data, or the error, and never throws.
 */
export async function evaluate(
  file: string,
  live: unknown,
  component: string,
  env: Env,
): Promise<EvalAnswer> {
  let source = "";
  let answer: EvalAnswer;
  try {
    // Bun keeps a module's code by its real path, also for a new query
    // string. Without the entry, the import reads the file again. The
    // modules that the file imports stay as they loaded first.
    const real = await realpath(file);
    source = await readFile(real, "utf8");
    delete require.cache[real];
    const module = await import(real);
    if (typeof module.default !== "function") {
      throw new Error(`${file} has no default export that is a function`);
    }
    const text = JSON.stringify(await module.default(live));
    answer = { ok: true, result: text === undefined ? null : JSON.parse(text) };
  } catch (err) {
    const error = err instanceof Error ? (err.stack ?? err.message) : err;
    answer = { ok: false, error: String(error) };
  }
  const detail = answer.ok ? JSON.stringify(answer.result) : answer.error;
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
 * Serves evaluations against the live object on the socket, until the
 * returned function closes it. A request is one line {"file": <absolute
 * path>}.
 */
export async function serveEval(
  socket: string,
  live: unknown,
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
      let file: unknown;
      try {
        file = JSON.parse(text.slice(0, end)).file;
      } catch {}
      const answer: EvalAnswer =
        typeof file === "string" && isAbsolute(file)
          ? await evaluate(file, live, "server", env)
          : { ok: false, error: 'a request is {"file": <absolute path>}' };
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
 * ama live eval: evaluates the file in the component, and prints the
 * result as JSON or the error. Returns the exit code.
 */
export async function evalCommand(
  component: string,
  file: string,
  service: Service,
  env: Env,
  say: (line: string) => void,
): Promise<number> {
  if (component !== "server") {
    throw new LiveError(
      `no component ${component}; ama live eval takes server`,
    );
  }
  const socket = serverSocket(env, new URL(service.url).port);
  const answer = await ask(socket, resolve(file));
  if (!answer.ok) {
    console.error(answer.error);
    return 1;
  }
  say(JSON.stringify(answer.result, null, 2));
  return 0;
}

/** Sends the file's path to the eval socket, and returns the answer. */
async function ask(socket: string, file: string): Promise<EvalAnswer> {
  const text = await new Promise<string>((resolve, reject) => {
    const conn = createConnection(socket);
    let text = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify({ file })}\n`));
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
