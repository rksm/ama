// Queries (DATA-FEED.org, "Queries"): a reader runs on the machine that
// holds the transcripts, as `ama agent query KIND` (src/runner/queries.ts),
// and only its answer crosses the network.

import { errorMessage } from "../shared/errors.ts";
import { READ_TIMEOUT_MS, runScript, type Ssh } from "./read.ts";

/**
 * `readLocal()` on this machine (`ssh === null`), and the answer of the
 * query `kind` with `input` on another (askMachine).
 */
export function onMachine<T>(
  ssh: Ssh,
  kind: string,
  input: unknown,
  readLocal: () => Promise<T>,
  signal?: AbortSignal,
  timeout = READ_TIMEOUT_MS,
): Promise<T> {
  return ssh === null
    ? readLocal()
    : askMachine<T>(ssh, kind, input, signal, timeout);
}

/**
 * The answer of the query `kind` with `input` on the machine of `ssh`. An
 * ama that does not know `kind` is an error, which the next live sync
 * fixes. The query may take `timeout` ms.
 */
export async function askMachine<T>(
  ssh: readonly string[],
  kind: string,
  input: unknown,
  signal?: AbortSignal,
  timeout = READ_TIMEOUT_MS,
): Promise<T> {
  // The input is one line of JSON, so it never reads as the heredoc's end.
  // An ama ends a command or kind that it does not know with 2, and a shell
  // with 127 when it finds no ama: both become 1, which runScript reads as
  // no answer. It reads 255 as no machine, so 1 and 255 of ama become 3.
  const script = `ama agent query ${kind} <<'AMA_QUERY'
${JSON.stringify(input)}
AMA_QUERY
c=$?
case $c in 0) ;; 2|127) exit 1 ;; 1|255) exit 3 ;; *) exit $c ;; esac
`;
  const machine = ssh.at(-1);
  const out = await runScript(script, ssh, signal, `query ${kind}`, timeout);
  if (out === null) {
    throw new Error(
      `${machine}'s ama has no query ${kind}; the next live sync brings it`,
    );
  }
  try {
    return (JSON.parse(out) as { answer: T }).answer;
  } catch (err) {
    throw new Error(
      `${machine} answered query ${kind} with bad JSON: ${errorMessage(err)}`,
    );
  }
}
