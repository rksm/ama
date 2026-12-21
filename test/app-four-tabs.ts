// Four conversation tabs in Ama on the loopback HTTP address (ported from the
// Tauri trial's four-tabs.ts): checks that four conversation tabs open at once
// on http://127.0.0.1 receive live updates, send a typed prompt to the fake
// agent, stream its reply, and all answer without stalling.
//
// Run with `just app ./test/app-four-tabs.ts`.
// Needs: Linux with GNOME headless session (test/gnome-session.ts), builds the
// app with `bun build` and runs electron_45 (or $AMA_APP when set).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  appArgs,
  buildApp,
  cleanUp,
  framePages,
  type Gnome,
  startGnome,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(90_000);

const AGENTS = ["a1", "a2", "a3", "a4"];

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let gnome: Gnome | undefined;
let appCmd: string[] = [];
let fakeAma = "";
let client = 0;

beforeAll(async () => {
  session = fakeSession("app-four-tabs");
  session.start();
  await session.workspace("w", "desktop");
  for (const id of AGENTS) await session.agent(id, "w");
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === AGENTS.length;
  }, "the four fake agents");
  // Warm up Bun's page bundle before Electron opens four tabs at once.
  await fetch(new URL("/", dashboard.url));
  // Start one after another so a failed build never leaks a running GNOME session.
  appCmd = await buildApp(session.dir);
  fakeAma = await writeFakeAma(session.dir, dashboard.url.origin);
  gnome = await startGnome(join(session.dir, "gnome"));
}, 180_000);

afterAll(
  () =>
    cleanUp(
      () => (client ? gnome?.kill(client) : undefined),
      () => gnome?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    ),
  30_000,
);

const pages = () => framePages(dashboard?.pages);

/** Runs an expression in a page, or gives null when it does not answer within 5 s. */
const inPage = (page: string, expression: string) =>
  Promise.race([
    dashboard?.pages
      .evaluate(page, `export default async () => (${expression});`)
      .then((a) => (a.ok ? a.result : null)) ?? Promise.resolve(null),
    Bun.sleep(5_000).then(() => null),
  ]);

test("four conversation tabs on loopback HTTP receive live updates and send prompts without stalling", async () => {
  if (!dashboard || !gnome) throw new Error("fixture not started");
  const firstUrl = new URL(`agents/local/${AGENTS[0]}`, dashboard.url).href;
  // Launch with a1 and open a2..a4 via new-tab to avoid the multi-URL CLI
  // launch focus bug in src/app/logic.ts (tracked in test/app-native.ts).
  client = await gnome.spawn(
    appArgs(appCmd, join(session.dir, "user-data"), "wayland", [firstUrl]),
    { AMA_BIN: fakeAma },
  );

  await waitFor(() => pages().length === 1, "first conversation tab", 30_000);
  const firstPage = pages()[0]?.id ?? "";
  await waitFor(
    async () =>
      (await inPage(
        firstPage,
        `Boolean(window.amaApp) && document.readyState === "complete"`,
      )) === true,
    "first tab bridge ready",
    15_000,
  );
  for (let i = 1; i < AGENTS.length; i++) {
    await inPage(
      firstPage,
      `window.amaApp.call("new-tab", { address: ${JSON.stringify(`/agents/local/${AGENTS[i]}`)} })`,
    );
    await waitFor(
      () => pages().length === i + 1,
      `tab ${i + 1} (${AGENTS[i]})`,
      20_000,
    );
  }
  const opened = pages().length;

  // The last opened tab (a4) is selected; verify its prompt box takes focus.
  const activeAgent = AGENTS[AGENTS.length - 1] as string;
  const activePath = `/agents/local/${activeAgent}`;
  const activePage = pages().find((p) => p.path === activePath)?.id ?? "";
  expect(activePage).not.toBe("");

  await waitFor(
    async () =>
      (await inPage(
        activePage,
        `document.visibilityState === "visible" && document.hasFocus() && document.activeElement?.tagName === "TEXTAREA"`,
      )) === true,
    `focus in ${activeAgent}'s prompt box`,
    10_000,
  ).catch(async (err) => {
    const states = await Promise.all(
      pages().map(async (p) => ({
        path: p.path,
        state: await inPage(
          p.id,
          `({ vis: document.visibilityState, focus: document.hasFocus(), active: document.activeElement?.tagName })`,
        ),
      })),
    );
    throw new Error(
      `${err instanceof Error ? err.message : err}; pages=${JSON.stringify(states)}`,
    );
  });

  const start = Date.now();
  await gnome.type("say s1 1500 loopback words arrive; work 3000", 20);
  await gnome.press("RET");

  let sent: number | null = null;
  for (
    const end = start + 10_000;
    Date.now() < end && sent === null;
    await Bun.sleep(100)
  ) {
    const log = await session.log(activeAgent).catch(() => "");
    if (log.includes("got: say s1 1500 loopback words arrive")) {
      sent = Date.now() - start;
    }
  }

  let streamed = "";
  for (
    const end = Date.now() + 10_000;
    Date.now() < end && !streamed.includes("arrive");
    await Bun.sleep(200)
  ) {
    streamed = String(
      (await inPage(
        activePage,
        `document.getElementById("streamed")?.textContent ?? ""`,
      )) ?? "",
    );
  }

  const answering = (
    await Promise.all(
      pages().map((p) => inPage(p.id, "document.visibilityState")),
    )
  ).filter((state) => state !== null).length;

  expect(opened).toBe(4);
  expect(sent).not.toBeNull();
  expect(streamed).toContain("loopback words arrive");
  expect(answering).toBe(4);
});
