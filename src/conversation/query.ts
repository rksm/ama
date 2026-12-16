// Queries (DATA-FEED.org, "Queries"): a reader runs on the machine that
// holds the transcripts, as `ama agent query KIND` (src/runner/queries.ts),
// and only its answer crosses the network. A machine whose ama knows no
// such query gets the remote read of old.

import { READ_TIMEOUT_MS, runScript, type Ssh } from "./read.ts";

/** What the script prints when the machine's ama knows no such query. */
const NO_QUERY = "AMA_NO_QUERY";

/**
 * The answer of the query `kind` with `input` on the machine of `ssh`, or
 * `read()` here: for this machine, and for one whose ama knows no such
 * query. `read` is the same reader, with its files over SSH. The query may
 * take `timeout` ms.
 */
export async function onMachine<T>(
  ssh: Ssh,
  kind: string,
  input: unknown,
  read: () => Promise<T>,
  signal?: AbortSignal,
  timeout = READ_TIMEOUT_MS,
): Promise<T> {
  if (ssh === null) return read();
  // The input is one line of JSON, so it never reads as the heredoc's end.
  // An older ama ends a command that it does not know with 2, and a shell
  // with 127 when it finds no ama. runScript reads 1 as no answer and 255
  // as no machine, so those become 3.
  const script = `ama agent query ${kind} <<'AMA_QUERY'
${JSON.stringify(input)}
AMA_QUERY
c=$?
case $c in 0) ;; 2|127) echo ${NO_QUERY} ;; 1|255) exit 3 ;; *) exit $c ;; esac
`;
  const out = await runScript(script, ssh, signal, `query ${kind}`, timeout);
  if (out === null || out.trim() === NO_QUERY) return read();
  return (JSON.parse(out) as { answer: T }).answer;
}
