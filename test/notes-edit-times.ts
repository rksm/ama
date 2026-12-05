// The times of the notes page's edit (ORG-NOTES.org, D48 and F20), in
// headless Chrome on a test dashboard with made-up org files of about
// 200 kB and 2 MB. For each it prints, as lines that start with RESULT:
//
// - what one typed letter costs the page's main thread in the edit, less
//   what the page does while idle, as test/org-editor-check.ts on the branch
//   org-notes-editor measured the editor alone, after a first batch of
//   letters that warms the editor up; and the same with the document and
//   the tree taken out of the page, which is what the page adds;
// - how long the switch into the edit takes, and back by a reject and by an
//   accept of a changed text, each until the frame after it.
//
// Run it with `nix develop -c bun test ./test/notes-edit-times.ts`. Its name
// keeps it out of `just test` and `just keys`.

import { afterAll, beforeAll, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import { fakeSession } from "./fake-session.ts";

const session = fakeSession("notes-edit-times");
const FOLDER = join(session.dir, "state", "notes");
setDefaultTimeout(600_000);

/** A made-up org file of about `size` characters. The section in the middle holds the word MARKER. */
function orgFile(size: number): string {
  const section = (
    n: number,
  ) => `* TODO Section ${n}: the eviction schedule      :tidepool:cache:
:PROPERTIES:
:ID:         section-${n}
:END:
Tidepool evicts too late when memory fills quickly, and section ${n} says *by how much*. Under a burst of large values, the server passes its limit by up to /18 percent/ before the first eviction runs, as =tools/replay= shows. The cause is the schedule, see [[https://example.com/report/${n}][report ${n}]].

- [ ] Call the eviction loop from ~handle_set~ in section ${n}
- [X] Keep the timer as it is

| trace      | size   | over       |
|------------+--------+------------|
| batch-warm | 2.1 GB | 18 percent |

#+begin_src rust
fn evict(limit: usize) -> usize {
    limit / 50
}
#+end_src

** DONE Notes of section ${n}
The replay tool reads a trace and sends each command at the time that the trace gives it.

`;
  const count = Math.max(1, Math.round(size / section(0).length));
  let text = "#+TITLE: Tidepool report (made up)\n\n";
  for (let n = 0; n < count; n++)
    text += section(n).replace(
      "The cause",
      n === Math.floor(count / 2) ? "MARKER The cause" : "The cause",
    );
  return text;
}

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
const result = (o: object) => console.log(`RESULT ${JSON.stringify(o)}`);
const FIELD = `document.querySelector(".edit textarea")`;

beforeAll(async () => {
  session.start();
  mkdirSync(FOLDER, { recursive: true });
  dashboard = await startTestDashboard(session);
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp("Performance.enable", {});
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 60_000);

/** The page's main thread so far, in ms. */
async function taskMs(): Promise<number> {
  const { metrics } = await cdp<{ metrics: { name: string; value: number }[] }>(
    "Performance.getMetrics",
    {},
  );
  return (metrics.find((m) => m.name === "TaskDuration")?.value ?? 0) * 1000;
}

/** What one press of `key` costs the main thread, less what the page does while idle, over `n` presses. */
async function perKey(key: string, n: number): Promise<number> {
  const idle0 = await taskMs();
  await Bun.sleep(n * 90);
  const idle = (await taskMs()) - idle0;
  const start = await taskMs();
  for (let i = 0; i < n; i++) {
    await press(key);
    await Bun.sleep(90);
  }
  await Bun.sleep(100);
  return Math.round((((await taskMs()) - start - idle) / n) * 10) / 10;
}

/** Presses `keys`, waits until `done` holds, and returns the ms from before the keys until the frame after. */
async function switchMs(keys: string, done: string): Promise<number> {
  await js("window.t0 = performance.now()");
  await press(keys);
  await until(done);
  return Math.round(
    await js<number>(
      "new Promise((r) => requestAnimationFrame(() => r(performance.now() - window.t0)))",
    ),
  );
}

for (const size of [200_000, 2_000_000]) {
  test(`the edit of an org file of ${size} characters`, async () => {
    const text = orgFile(size);
    await Bun.write(join(FOLDER, "report.org"), text);
    await load(
      new URL(
        `/notes#${new URLSearchParams({ file: "report.org" })}`,
        dashboard?.url,
      ).href,
    );
    await until(`!!document.querySelector("#doc .org-section")`);
    await press("RET");
    // The cursor at the marker, in the middle of the window.
    await js(`(() => {
      const piece = [...document.querySelectorAll("#doc [data-s]")].find((p) => p.textContent.includes("MARKER"));
      const node = piece.firstChild;
      getSelection().collapse(node, node.data.indexOf("MARKER") + 3);
      piece.scrollIntoView({ block: "center" });
    })()`);
    const into = [];
    const back = [];
    for (let k = 0; k < 3; k++) {
      into.push(await switchMs("e", `!!${FIELD}`));
      await Bun.sleep(500);
      back.push(await switchMs("C-c C-k", `!${FIELD}`));
      await Bun.sleep(500);
    }
    await press("e");
    await until(`document.activeElement === ${FIELD}`);
    await Bun.sleep(500);
    const n = size > 1_000_000 ? 12 : 30;
    await perKey("x", n);
    const letter = await perKey("x", n);
    await js(
      `for (const part of document.querySelectorAll("#doc, .tree")) part.style.display = "none"`,
    );
    const alone = await perKey("x", n);
    await js(
      `for (const part of document.querySelectorAll("#doc, .tree")) part.style.display = ""`,
    );
    const accept = await switchMs("C-c C-c", `!${FIELD}`);
    result({
      size: text.length,
      letterMs: letter,
      aloneMs: alone,
      into,
      back,
      accept,
    });
  });
}
