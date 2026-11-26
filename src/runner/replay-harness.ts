// A stand-in for a real harness in the adapter tests: it replays protocol
// lines that a live run recorded, so no test starts the real program. Run it
// with Bun:
//
//   bun replay-harness.ts <recording.jsonl> [the harness's arguments…]
//
// Each line of the recording is {"dir": "in" | "out" | "exit", "msg": …}.
// The replay writes each "out" line, waits at each "in" line for the next
// line on stdin, and checks that its type or method is the recorded one. An "out" line
// that answers a recorded command gets the ID that the adapter sent this
// time, and an ID inside a message's text the tag of this time's IDs. "exit"
// ends the process with its code. At the end of the recording
// it waits for stdin to close. A line that does not fit ends the replay with
// code 1 and the reason on stderr. It prints its arguments and each line it
// reads on stderr, so a test can check them in the adapter's log.

import { lines } from "./lines.ts";

const [file, ...args] = process.argv.slice(2);
if (!file) throw new Error("usage: bun replay-harness.ts <recording.jsonl>");
console.error(`args: ${JSON.stringify(args)}`);

type Line = { dir: string; msg: Record<string, unknown> };
const recording: Line[] = (await Bun.file(file).text())
  .split("\n")
  .filter(Boolean)
  .map((text) => JSON.parse(text));

const input = lines(Bun.stdin.stream());
/** The recorded IDs of commands, and the IDs that the adapter sent instead. */
const ids = new Map<unknown, unknown>();
/**
 * The tag that starts the recorded IDs, and this run's: an ID inside a
 * message's text, as of Pi's side question, takes this run's tag.
 */
let tags: [string, string] | null = null;
const TAG = /^([0-9a-f]{8})-/;

for (const { dir, msg } of recording) {
  if (dir === "out") {
    const id = ids.get(msg.id);
    const line = JSON.stringify(id === undefined ? msg : { ...msg, id });
    const text = tags ? line.replaceAll(tags[0], tags[1]) : line;
    process.stdout.write(`${text}\n`);
  } else if (dir === "in") {
    const next = await input.next();
    if (next.done) fail(`stdin closed before ${JSON.stringify(msg)}`);
    console.error(`in: ${next.value.slice(0, 500)}`);
    const got = JSON.parse(next.value);
    // Pi's lines name their type, and JSON-RPC's lines their method.
    if (got.type !== msg.type || got.method !== msg.method) {
      fail(`expected ${JSON.stringify(msg)}, got ${next.value}`);
    }
    if (msg.id !== undefined) ids.set(msg.id, got.id);
    const recorded = TAG.exec(String(msg.id))?.[1];
    const now = TAG.exec(String(got.id))?.[1];
    if (!tags && recorded && now) tags = [recorded, now];
  } else if (dir === "exit") {
    process.exit(Number(msg));
  }
}
// The rest of stdin, until it closes.
for await (const text of input) fail(`no more lines expected, got ${text}`);

function fail(reason: string): never {
  console.error(`replay: ${reason}`);
  process.exit(1);
}
