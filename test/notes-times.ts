// The times of the notes folder at the size that the design plans for
// (ORG-NOTES.org, F2): 2,001 made-up org files with about 17 MB and 80,000
// headings. 2,000 files have 20 headings each, and one has 40,000. It prints
// how long the walk with its stats, the read of all files, and the parse of
// their headings take, each as the median of five runs, and removes its
// folder.
//
// Run it with `bun test/notes-times.ts`. Its name keeps it out of `just test`.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUIET_MS, readText, walkFolder } from "../src/notes/files.ts";
import { parseOrg } from "../src/shared/org.ts";

/** A made-up note of about 215 bytes, as ORG-NOTES.org's "Files" shows one. */
function note(file: number, n: number): string {
  return [
    `* TODO How does replay ${file}.${n} pick its speed? :replay:`,
    ":PROPERTIES:",
    `:ID:         how-does-replay-pick-speed-${file}-${n}`,
    ":AMA_SOURCE: ama:storm:cache-eviction-k3p9x#52040.0.mx7l3b2c",
    ":END:",
    "Does it sleep through the gaps?",
    "",
  ].join("\n");
}

function notes(file: number, count: number): string {
  let text = `#+TITLE: Made-up notes ${file}\n\n`;
  for (let n = 0; n < count; n++) text += note(file, n);
  return text;
}

/** Runs `run` five times and gives the median time in ms, with one decimal. */
async function median(run: () => Promise<unknown>): Promise<string> {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  const [, , middle = 0] = times.sort((a, b) => a - b);
  return middle.toFixed(1);
}

const dir = mkdtempSync(join(tmpdir(), "ama-notes-times-"));
try {
  let bytes = 0;
  const put = (path: string, text: string) => {
    writeFileSync(join(dir, path), text);
    bytes += Buffer.byteLength(text);
  };
  for (let folder = 0; folder < 20; folder++) {
    mkdirSync(join(dir, `projects/p${folder}`), { recursive: true });
    for (let file = 0; file < 100; file++)
      put(`projects/p${folder}/n${file}.org`, notes(folder * 100 + file, 20));
  }
  put("journal.org", notes(2000, 40_000));
  // The read waits for a file that is not quiet yet.
  await Bun.sleep(2 * QUIET_MS);

  const paths = [...(await walkFolder(dir)).files.keys()];
  const walk = await median(() => walkFolder(dir));
  const readInTurn = await median(async () => {
    for (const path of paths) await readText(dir, path);
  });
  const readAtOnce = await median(() =>
    Promise.all(paths.map((path) => readText(dir, path))),
  );
  const largest = await median(() => readText(dir, "journal.org"));
  const texts = await Promise.all(
    paths.map(async (path) => (await readText(dir, path))?.text ?? ""),
  );
  const parse = await median(async () => {
    for (const text of texts) parseOrg(text);
  });
  console.log(
    [
      `${paths.length} files with ${(bytes / 1e6).toFixed(1)} MB and 80,000 headings in ${dir}`,
      `(Bun ${Bun.version} on ${process.platform})`,
      `the walk with its stats:       ${walk} ms`,
      `the read of all files in turn: ${readInTurn} ms`,
      `the read of all files at once: ${readAtOnce} ms`,
      `the read of the largest file:  ${largest} ms`,
      `the parse of all headings:     ${parse} ms`,
    ].join("\n"),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
