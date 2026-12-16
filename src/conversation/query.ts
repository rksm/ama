// Queries (DATA-FEED.org, "Queries"): a reader runs on the machine that
// holds the transcripts, as `ama agent query KIND` (src/runner/queries.ts),
// and only its answer crosses the network.

import { errorMessage } from "../shared/errors.ts";
import { READ_TIMEOUT_MS, runScript, type Ssh } from "./read.ts";

/**
 * The answer of the query `kind` with `input` on a remote machine, or
 * `readLocal()` on this machine (`ssh === null`). A remote machine runs only
 * `ama agent query`: an ama that does not know `kind` throws an error naming
 * the machine and the kind. The query may take `timeout` ms.
 */
export function onMachine<T = unknown>(
  ssh: readonly string[],
  kind: string,
  input: unknown,
  readLocal?: null,
  signal?: AbortSignal,
  timeout?: number,
): Promise<T>;
export function onMachine<T>(
  ssh: Ssh,
  kind: string,
  input: unknown,
  readLocal: () => Promise<T>,
  signal?: AbortSignal,
  timeout?: number,
): Promise<T>;
export async function onMachine<T>(
  ssh: Ssh,
  kind: string,
  input: unknown,
  readLocal?: (() => Promise<T>) | null,
  signal?: AbortSignal,
  timeout = READ_TIMEOUT_MS,
): Promise<T> {
  if (ssh === null) {
    if (!readLocal)
      throw new Error(`query ${kind} needs a local reader on this machine`);
    return readLocal();
  }
  // The input is one line of JSON, so it never reads as the heredoc's end.
  // An older ama ends a command or kind that it does not know with 2, and a
  // shell with 127 when it finds no ama; both become 1 so runScript returns
  // null. runScript reads 1 as null and 255 as an unreachable machine, so
  // those from ama itself become 3.
  const script = `ama agent query ${kind} <<'AMA_QUERY'
${JSON.stringify(input)}
AMA_QUERY
c=$?
case $c in 0) ;; 2|127) exit 1 ;; 1|255) exit 3 ;; *) exit $c ;; esac
`;
  const machine = ssh.at(-1) ?? "remote machine";
  const out = await runScript(script, ssh, signal, `query ${kind}`, timeout);
  if (out === null) {
    throw new Error(
      `${machine}'s ama has no query ${kind}; the next live sync brings it`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch (err) {
    throw new Error(
      `${machine} returned bad JSON for query ${kind}: ${errorMessage(err)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || !("answer" in parsed)) {
    throw new Error(
      `${machine} returned an unexpected answer for query ${kind}`,
    );
  }
  return (parsed as { answer: T }).answer;
}
