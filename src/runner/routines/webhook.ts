// `ama routine webhook --port PORT`: ama's own listener for webhooks
// (ROUTINES.org, "Pushed events", D34, P22). A routine's `listen` runs it, so
// it runs in the routine's listener unit (units.ts, ensureListener), which
// puts each line that it prints into the routine's inbox. It takes POSTs on
// 127.0.0.1 under a secret path, and `tailscale serve` on the machine opens
// the port to the tailnet. The secret is in ama's record of the routine, not
// in the routine's folder, where a run could read it.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { writeSync } from "node:fs";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "../../shared/errors.ts";
import type { Env } from "../paths.ts";

const USAGE = `Usage:
  ama routine webhook --port PORT

Takes POSTs on 127.0.0.1:PORT under the routine's secret path, and prints
each as one event line: {"id": "<SHA-256 of the body>", "body": <the body>}.
The body is JSON when it parses, and else text. A sender's retry of the same
body is the same event, which the seen-list drops. A routine's listen runs
it. The secret
path is the file webhook-secret in ama's record of the routine, which the
listener's unit names in $AMA_ROUTINE_DIR. The first start writes it.`;

/** The file in ama's record of the routine that holds the path's secret. */
export const SECRET_FILE = "webhook-secret";

/** The largest body that it takes, as the largest output of a watch script. */
const MAX_BODY = 1_000_000;

export async function webhookCommand(
  args: string[],
  env: Env,
): Promise<number> {
  let port: number;
  try {
    const { values } = parseArgs({
      args,
      options: { port: { type: "string" }, help: { type: "boolean" } },
      strict: true,
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("give --port with a port number");
    }
  } catch (error) {
    console.error(`ama routine webhook: ${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }
  const dir = env.AMA_ROUTINE_DIR;
  if (!dir) {
    console.error(
      "ama routine webhook: runs only as a routine's listener, which names $AMA_ROUTINE_DIR",
    );
    return 2;
  }
  const file = join(dir, SECRET_FILE);
  // A blocking write, so that a request gets its 202 only once its line is
  // out, and a reader that lags holds the sender back. A reader that is gone
  // ends the listener: no request gets a 202 for a lost line.
  // lessismore: the event command takes the routine's lock for each line,
  // which a tick holds for its whole run, so a full pipe holds every
  // request until the tick ends. Revisit when a sender times out on it.
  serveWebhook(port, await webhookSecret(file), (line) => {
    try {
      writeSync(1, `${line}\n`);
    } catch (error) {
      console.error(`ama routine webhook: ${errorMessage(error)}`);
      process.exit(1);
    }
  });
  console.error(
    `ama routine webhook: takes POSTs on 127.0.0.1:${port}, under the path in ${file}`,
  );
  // It serves until a signal ends it.
  return new Promise(() => {});
}

/**
 * The secret in the file, which this writes first when it is missing. The
 * secret goes in under its name whole, by a link from a file of its own, so
 * that a kill never leaves an empty secret, which would open the path "/".
 */
export async function webhookSecret(file: string): Promise<string> {
  // A new name, so that a file that a kill left never shares the secret's inode.
  const own = `${file}.${crypto.randomUUID()}`;
  await writeFile(own, randomBytes(32).toString("base64url"), {
    mode: 0o600,
    flag: "wx",
  });
  try {
    await link(own, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await rm(own);
  }
  const secret = (await readFile(file, "utf8")).trim();
  if (secret.length < 32) throw new Error(`${file} holds no secret`);
  return secret;
}

/**
 * Serves the webhook on 127.0.0.1 only, and hands each POST to /<secret> to
 * `print` as one event line. Every other request gets a 404.
 */
export function serveWebhook(
  port: number,
  secret: string,
  print: (line: string) => void,
): Bun.Server<undefined> {
  const path = Buffer.from(`/${secret}`);
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_BODY,
    async fetch(request) {
      const given = Buffer.from(new URL(request.url).pathname);
      const right =
        given.length === path.length && timingSafeEqual(given, path);
      if (request.method !== "POST" || !right) {
        return new Response("not found\n", { status: 404 });
      }
      const text = await request.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Text stays text.
      }
      // The ID is a hash of the body, so that a sender's retry of the same
      // body is the same event, which the seen-list drops.
      // lessismore: the headers stay out of the event. Revisit when a sender
      // names what matters only in a header, as GitHub's X-GitHub-Event does.
      const id = createHash("sha256").update(text).digest("hex");
      print(JSON.stringify({ id, body }));
      return new Response(null, { status: 202 });
    },
  });
}
