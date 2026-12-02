// Window moves in Ama on GNOME Wayland (ported from the Tauri trial's
// windmove.ts): checks s-p, s-n, s-f, s-b, and C-x o between split windows
// and prompt boxes with windmove-prompts on and focus-prompt off, plus typing
// p and C-s-p (move-text-up).
//
// Run with `just app ./test/app-windmove.ts`.
// Needs: Linux with GNOME headless session (test/gnome-session.ts), builds the
// app with `bun build` and runs electron_45 (or $AMA_APP when set).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  buildApp,
  cleanUp,
  type Gnome,
  startGnome,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(120_000);

/**
 * The keys, and the expected state after each: window count, active window
 * index, and where focus is (document order).
 */
const STEPS: [keys: string, state: string][] = [
  // A conversation without a transcript focuses its box at once, also with
  // focus-prompt false.
  ["", "1 windows, active 0, focus box 0"],
  // In one window, s-p goes from the box to the page, s-n back, and at the
  // edges they stay.
  ["s-n", "1 windows, active 0, focus box 0"],
  ["s-n", "1 windows, active 0, focus box 0"],
  ["s-p", "1 windows, active 0, focus page"],
  ["s-p", "1 windows, active 0, focus page"],
  // Two windows, one above the other: the top one stays active. s-n goes
  // page, box, the page below, its box; s-p goes back up, through the box
  // of the window above.
  ["C-x 2", "2 windows, active 0, focus page"],
  ["s-n", "2 windows, active 0, focus box 0"],
  ["s-n", "2 windows, active 1, focus page"],
  ["s-n", "2 windows, active 1, focus box 1"],
  ["s-p", "2 windows, active 1, focus page"],
  ["s-p", "2 windows, active 0, focus box 0"],
  ["s-p", "2 windows, active 0, focus page"],
  // A third window right of the top one, last in the document. A window
  // that is entered again takes the focus that it had.
  ["C-x 3", "3 windows, active 0, focus page"],
  ["s-f", "3 windows, active 2, focus page"],
  ["s-b", "3 windows, active 0, focus page"],
  ["s-n", "3 windows, active 0, focus box 0"],
  ["s-f", "3 windows, active 2, focus page"],
  ["s-b", "3 windows, active 0, focus box 0"],
  ["C-x o", "3 windows, active 2, focus page"],
  ["C-x o", "3 windows, active 1, focus page"],
  ["C-x o", "3 windows, active 0, focus box 0"],
];

/** The state of the frame, in the words of STEPS. */
const STATE = `(() => {
  const all = [...document.querySelectorAll(".windows .window")];
  const active = all.indexOf(document.querySelector(".window.active"));
  const el = document.activeElement;
  const box = el?.tagName === "TEXTAREA" && el.closest("#dock");
  const focus = box ? "box " + all.indexOf(el.closest(".window")) : "page";
  return all.length + " windows, active " + active + ", focus " + focus;
})()`;

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let gnome: Gnome | undefined;
let appCmd: string[] = [];
let fakeAma = "";

beforeAll(async () => {
  session = fakeSession("app-windmove");
  session.start();
  await session.workspace("w", "desktop");
  await session.agent("a1", "w");
  await Bun.write(
    join(session.dir, "config.yaml"),
    "windmove-prompts: true\nconversation:\n  focus-prompt: false\n",
  );
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === 1;
  }, "fake agent a1");
  await fetch(new URL("/", dashboard.url));
  [appCmd, fakeAma, gnome] = await Promise.all([
    buildApp(session.dir),
    writeFakeAma(session.dir, dashboard.url.origin),
    startGnome(join(session.dir, "gnome")),
  ]);
}, 180_000);

afterAll(
  () =>
    cleanUp(
      () => gnome?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    ),
  30_000,
);

const framePages = () =>
  (dashboard?.pages.list().open ?? []).filter((p) => p.page === "frame");

async function inPage<T>(page: string, expression: string): Promise<T> {
  if (!dashboard) throw new Error("dashboard not started");
  const answer = await dashboard.pages.evaluate(
    page,
    `export default async () => (${expression});`,
  );
  if (!answer.ok) throw new Error(answer.error);
  return answer.result as T;
}

test("s-p, s-n, s-f, s-b, and C-x o move between split windows and prompt boxes, and C-s-p moves lines", async () => {
  if (!dashboard || !gnome) throw new Error("fixture not started");
  const userDataDir = join(session.dir, "user-data");
  mkdirSync(userDataDir, { recursive: true });
  const url = new URL("agents/local/a1", dashboard.url).href;
  const pid = await gnome.spawn(
    [
      ...appCmd,
      "--ozone-platform=wayland",
      "--password-store=basic",
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
      url,
    ],
    { AMA_BIN: fakeAma },
  );

  try {
    await waitFor(() => framePages().length === 1, "the page", 30_000);
    const page = framePages()[0]?.id ?? "";
    await waitFor(
      async () => (await inPage<boolean>(page, "document.hasFocus()")) === true,
      "the page's focus",
    );
    await waitFor(
      async () => (await inPage<string>(page, STATE)) === STEPS[0]?.[1],
      "initial focused prompt box",
    );

    const states: [string, string][] = [];
    for (const [keys, expected] of STEPS) {
      if (keys) await gnome.press(keys);
      await Bun.sleep(250);
      let state = "";
      for (
        const end = Date.now() + 3_000;
        Date.now() < end;
        await Bun.sleep(100)
      ) {
        state = await inPage<string>(page, STATE);
        if (state === expected) break;
      }
      states.push([keys, state]);
    }
    expect(states).toEqual(STEPS);

    const box = () =>
      inPage<string>(page, `document.activeElement?.value ?? "(not a field)"`);
    await gnome.type("p", 60);
    await Bun.sleep(250);
    const typed = await box();
    await gnome.press("C-j");
    await gnome.type("q", 60);
    await gnome.press("C-s-p");
    await Bun.sleep(250);
    expect([typed, await box()]).toEqual(["p", "q\np"]);
  } finally {
    await gnome.kill(pid);
    await waitFor(
      async () => !(await gnome?.alive(pid)) && framePages().length === 0,
      "app closed after windmove check",
    );
  }
});
