// A stand-in for `codex app-server` in the tests of the Codex adapter. It
// replays a recorded connection, a file of fixtures/codex/ with one line
// {t, dir, msg} per message. Each line that the adapter sends must be the
// recording's next "in" line, with the same method. The stand-in writes it to
// stderr, which the adapter logs, and then writes the "out" lines up to the
// next "in" line. A different line ends it with code 1. An "exit" line kills
// it with its signal, as a death of Codex in a turn. With several recordings,
// the n-th start in one working folder plays the n-th one, as when a switch
// starts Codex again. It counts its starts in the file codex-replay.starts
// there.
//
// Run: bun codex-replay.ts <recording>... [app-server]

const files = Bun.argv.slice(2).filter((arg) => arg.endsWith(".jsonl"));
let file = files[0] as string;
if (files.length > 1) {
  const starts = Number(
    await Bun.file("codex-replay.starts")
      .text()
      .catch(() => "0"),
  );
  await Bun.write("codex-replay.starts", String(starts + 1));
  file = files[starts] as string;
}
const recording: {
  dir: "in" | "out" | "exit";
  msg: Record<string, unknown>;
  signal?: NodeJS.Signals;
}[] = (await Bun.file(file).text())
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

let at = 0;
for await (const line of console) {
  if (!line) continue;
  const got = JSON.parse(line);
  // The recordings are from before the adapter named the folder of the
  // app's skills. Codex answers that request with an empty result.
  // "skills", not "in": the tests count the recording's lines by "in".
  if (got.method === "skills/extraRoots/set") {
    console.error(`skills ${line}`);
    await Bun.write(
      Bun.stdout,
      `${JSON.stringify({ id: got.id, result: {} })}\n`,
    );
    continue;
  }
  const want = recording[at];
  // The recordings are from before the adapter read the MCP servers at its
  // start and after each change: a read that the recording lacks gets an
  // empty list, under "mcp" for the same reason.
  if (
    got.method === "mcpServerStatus/list" &&
    want?.msg.method !== got.method
  ) {
    console.error(`mcp ${line}`);
    await Bun.write(
      Bun.stdout,
      `${JSON.stringify({ id: got.id, result: { data: [], nextCursor: null } })}\n`,
    );
    continue;
  }
  if (want?.dir !== "in" || want.msg.method !== got.method) {
    console.error(
      `replay: expected ${JSON.stringify(want?.msg ?? "the end")}, got ${line}`,
    );
    process.exit(1);
  }
  console.error(`in ${line}`);
  at += 1;
  let out = "";
  while (recording[at]?.dir === "out") {
    const msg = (recording[at] as (typeof recording)[number]).msg;
    // The answer to the adapter's request takes the ID that the adapter gave.
    const answer = msg.method === undefined && msg.id === want.msg.id;
    out += `${JSON.stringify(answer ? { ...msg, id: got.id } : msg)}\n`;
    at += 1;
  }
  // Written in full before a kill.
  await Bun.write(Bun.stdout, out);
  const signal = recording[at]?.signal;
  if (signal) process.kill(process.pid, signal);
}
