// Native checks of Ama in a private headless GNOME Wayland session with IBus
// (ported from the Tauri trial's native.ts): typing and chords, C-x C-f, M-x,
// C-SPC/C-w/C-y/C-z, C-y pasting another program's text and image, w m d
// copying selected text as a Markdown file that another program reads, hidden tabs
// staying unread until selected, focus and splits across tab switches and
// reloads, rename-tab and window title, shared drafts across tabs, C-PgDn /
// C-PgUp / C-TAB / C-S-TAB, M-← / M-→ history navigation, and close-tab /
// closing the last tab quitting the app.
//
// Run with `just app ./test/app-native.ts`.
// Needs: Linux with GNOME headless session (test/gnome-session.ts), builds the
// app with `bun build` and runs electron_45 (or $AMA_APP when set).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  appArgs,
  buildApp,
  cleanUp,
  evalInPage,
  framePages,
  type Gnome,
  startGnome,
  tool,
  untilIs,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(90_000);

/** The prompt box of the active window. */
const BOX = `(document.querySelector(".window.active #dock textarea") ?? document.querySelector("#dock textarea"))`;
const AGENTS = ["a1", "a2"];

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let gnome: Gnome | undefined;
let appCmd: string[] = [];
let fakeAma = "";
let client = 0;

beforeAll(async () => {
  session = fakeSession("app-native");
  session.start();
  await session.workspace("w", "desktop");
  for (const id of AGENTS) await session.agent(id, "w");
  // Enable Emacs selection for C-SPC / C-w and rebind M-← to palette on /closed.
  await Bun.write(
    join(session.dir, "config.yaml"),
    "emacs-selection: true\nkeys:\n  closed:\n    history-back: []\n    palette: [M-x, M-←]\n",
  );
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === AGENTS.length;
  }, "the fake agents");
  await fetch(new URL("/", dashboard.url));
  // Start one after another so a failed build never leaks a running GNOME session.
  appCmd = await buildApp(session.dir);
  fakeAma = await writeFakeAma(session.dir, dashboard.url.origin);
  gnome = await startGnome(join(session.dir, "gnome"));
  // What another program copies: plain text and a 2x2 PNG image.
  await Bun.write(join(session.dir, "copied.txt"), "text from outside");
  await Bun.write(
    join(session.dir, "copied.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEX/AAAZ4gk3AAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
      "base64",
    ),
  );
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
const inPage = <T>(page: string, expression: string) =>
  evalInPage<T>(dashboard?.pages, page, expression);

function pageAt(path: string): string {
  const open = pages().filter((p) => p.path === path);
  if (open.length !== 1) {
    throw new Error(`${open.length} open pages at ${path}`);
  }
  return (open[0] as { id: string }).id;
}

const until = (
  what: string,
  check: () => Promise<boolean> | boolean,
  ms = 10_000,
) => waitFor(check, what, ms);

interface Seen {
  id: string;
  path: string | null;
  visible: boolean;
  focus: boolean;
}

const seen = () =>
  Promise.all(
    pages().map(
      async (p): Promise<Seen> => ({
        id: p.id,
        ...(await inPage<{ path: string; visible: boolean; focus: boolean }>(
          p.id,
          `{ path: location.pathname, visible: document.visibilityState === "visible", focus: document.hasFocus() }`,
        )),
      }),
    ),
  );

async function current(): Promise<Seen> {
  const pages = await seen();
  const shown = pages.filter((p) => p.visible || p.focus);
  if (shown.length !== 1 || !shown[0]?.visible || !shown[0].focus) {
    throw new Error(
      `not one shown page with the focus: ${JSON.stringify(pages)}`,
    );
  }
  return shown[0];
}

const untilCurrent = (path: string) =>
  untilIs(`${path} shown with the focus`, async () => {
    const pages = await seen();
    return pages
      .filter((p) => p.visible || p.focus)
      .map(
        (p) =>
          `${p.path} ${p.visible ? "shown" : "hidden"} ${p.focus ? "focus" : "-"}`,
      );
  }, [`${path} shown focus`]);

const boxValue = (page: string) => inPage<string>(page, `${BOX}.value`);
const boxFocused = (page: string) =>
  inPage<boolean>(
    page,
    `document.hasFocus() && document.activeElement === ${BOX}`,
  );
const unread = async (agent: string) => {
  const view = (await (
    await fetch(new URL("api/agents", dashboard?.url))
  ).json()) as AgentsJson;
  return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === agent)
    ?.unread;
};
const nativeTitle = async () =>
  (await gnome?.windows())?.find((w) => w.focus)?.title;

async function clearBox(page: string) {
  await gnome?.press("C-x h");
  await gnome?.press("Backspace");
  await untilIs("an empty box", () => boxValue(page), "");
}

const conversation = (agent: string) => `/agents/local/${agent}`;
const url = (agent: string) =>
  new URL(conversation(agent), dashboard?.url).href;

// ---------------------------------------------------------------------------
// The checks (run in order on one Ama instance, as a person uses it)

test("launching with multiple CLI URLs loads all tabs and focuses only the selected one", async () => {
  if (!gnome) throw new Error("gnome not started");
  client = await gnome.spawn(
    appArgs(appCmd, join(session.dir, "user-data"), "wayland", [
      url("a1"),
      url("a2"),
    ]),
    // TMPDIR keeps the files of w m d in the check's folder.
    { AMA_BIN: fakeAma, TMPDIR: session.dir },
  );
  await until("two pages", () => pages().length === 2, 30_000);
  // The last CLI URL (a2) is selected and focused; earlier a1 stays hidden and unfocused.
  await untilCurrent(conversation("a2"));
  const a1 = pageAt(conversation("a1"));
  const a2 = pageAt(conversation("a2"));
  await until("focus in a2's box", () => boxFocused(a2));
  expect(
    (await seen()).find((p) => p.path === conversation("a1")),
  ).toMatchObject({ visible: false, focus: false });
  // Switch back to a1 so the remaining checks run on a1.
  await gnome.press("C-S-TAB");
  await untilCurrent(conversation("a1"));
  await until("focus in a1's box", () => boxFocused(a1));
  expect(
    (await seen()).find((p) => p.path === conversation("a2")),
  ).toMatchObject({ visible: false, focus: false });
  expect(await inPage<string>(a1, "document.title")).toBe("a1 · desktop");
  await untilIs("native window title", nativeTitle, "a1 · desktop");
  expect(await gnome.processes()).toContain("ibus-daemon");
});

test("text typed at a normal pace and slowly goes in whole, including chord letters", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  await gnome.type("hello from gnome", 60);
  await untilIs("the typed text", () => boxValue(a1), "hello from gnome");
  await clearBox(a1);
  // Each pair is a chord when pressed within 100 ms.
  const slow = "h, mh vm dh bf pn";
  await gnome.type(slow, 250);
  await untilIs("the slow text", () => boxValue(a1), slow);
  await clearBox(a1);
});

test("h and , pressed together run the chord iy-go-to-char", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  await gnome.type("one, two, three", 60);
  await untilIs("the text", () => boxValue(a1), "one, two, three");
  await gnome.press("C-a");
  const [h, comma] = [gnome.code("h"), gnome.code(",")];
  await gnome.keys([
    [h, true, 15],
    [h, false, 10],
    [comma, true, 15],
    [comma, false, 60],
  ]);
  await until(
    "Go to char: in the echo area",
    async () =>
      (await inPage<string>(
        a1,
        `document.querySelector("#echo")?.textContent`,
      )) === "Go to char: ",
  );
  await gnome.type(",X", 80);
  await untilIs(
    "X after the first comma",
    () => boxValue(a1),
    "one,X two, three",
  );
  await clearBox(a1);
});

test("C-x C-f lists files, M-x opens the palette, and C-g closes each", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  const listShown = () =>
    inPage<boolean>(
      a1,
      `!document.querySelector(".window.active #dock .completion, #dock .completion").hidden`,
    );
  await gnome.press("C-x C-f");
  await until("the file list", listShown);
  await gnome.press("C-g");
  await until("no file list", async () => !(await listShown()));
  await gnome.press("M-x");
  await until("the palette", () =>
    inPage<boolean>(a1, `document.getElementById("palette")?.open ?? false`),
  );
  await gnome.press("C-g");
  await until(
    "no palette",
    async () =>
      !(await inPage<boolean>(
        a1,
        `document.getElementById("palette")?.open ?? false`,
      )),
  );
  await until("focus back in the box", () => boxFocused(a1));
});

test("C-SPC marks, C-w kills into the ring and leaves the tab open, C-y yanks, and C-z undoes", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  await gnome.type("alpha beta", 60);
  await untilIs("the text", () => boxValue(a1), "alpha beta");
  await gnome.press("C-a C-SPC M-f");
  await gnome.press("C-w");
  await untilIs("the killed word", () => boxValue(a1), " beta");
  expect(pageAt(conversation("a1"))).toBe(a1);
  await gnome.press("C-e C-y");
  await untilIs("the yanked word", () => boxValue(a1), " betaalpha");
  await gnome.press("C-z");
  await untilIs("the undone yank", () => boxValue(a1), " beta");
  await clearBox(a1);
});

test("C-y pastes another program's text and then its image at the first press", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  await inPage(
    a1,
    `(() => {
      window.reads = [];
      const clipboard = navigator.clipboard, read = clipboard.read.bind(clipboard);
      clipboard.read = async () => {
        const items = await read().catch((err) => { window.reads.push(String(err)); throw err; });
        window.reads.push(items.map((i) => i.types.join(",")).join(";"));
        return items;
      };
    })()`,
  );
  const withReads = async (err: Error) => {
    throw new Error(
      `${err.message}; the page's reads: ${JSON.stringify(await inPage(a1, "window.reads.splice(0)"))}`,
    );
  };
  await gnome.copy(join(session.dir, "copied.txt"), "text/plain;charset=utf-8");
  await until("focus still in the box", () => boxFocused(a1));
  await gnome.press("C-y");
  await untilIs(
    "the outside text",
    () => boxValue(a1),
    "text from outside",
  ).catch(withReads);
  await clearBox(a1);
  await gnome.copy(join(session.dir, "copied.png"), "image/png");
  await until("focus still in the box", () => boxFocused(a1));
  await gnome.press("C-y");
  await untilIs(
    "the image's placeholder and thumbnail",
    () =>
      inPage<[string, number]>(
        a1,
        `[${BOX}.value, document.querySelectorAll("#dock .prompt-image img").length]`,
      ),
    ["[Image #1] ", 1],
    20_000,
  ).catch(withReads);
  await clearBox(a1);
});

test("C-V (Ctrl+Shift+V) pastes another program's text under emacs-selection, while C-v does not", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  await gnome.copy(join(session.dir, "copied.txt"), "text/plain;charset=utf-8");
  await until("focus still in the box", () => boxFocused(a1));
  await gnome.press("C-v");
  await Bun.sleep(200);
  expect(await boxValue(a1)).toBe("");
  await gnome.press("C-V");
  await untilIs(
    "the Ctrl+Shift+V paste",
    () => boxValue(a1),
    "text from outside",
  );
  await clearBox(a1);
});

test("w m d puts the selected text on the clipboard as a Markdown file, which another program reads as a file", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  const text = "# Plan notes\n\n| a | b |\n|---|---|\n| 1 | 2 |";
  await gnome.press("ESC");
  await inPage(
    a1,
    `(() => {
      const pre = document.createElement("pre");
      pre.id = "md-copy";
      pre.textContent = ${JSON.stringify(text)};
      document.body.append(pre);
      getSelection().selectAllChildren(pre);
    })()`,
  );
  await gnome.press("w m d");
  await untilIs(
    "the echo",
    () => inPage<string>(a1, `document.querySelector("#echo").textContent`),
    `Copied Plan notes.md, ${text.length} characters, as a file`,
  );
  // Another program reads the clipboard, as Slack's paste does.
  const types = join(session.dir, "pasted-types.txt");
  const uris = join(session.dir, "pasted-uris.txt");
  await gnome.spawn([
    "sh",
    "-c",
    '"$0" --list-types >"$1.part" && mv "$1.part" "$1"; "$0" --no-newline --type text/uri-list >"$2.part" && mv "$2.part" "$2"',
    await tool("wl-clipboard", "wl-paste"),
    types,
    uris,
  ]);
  await until("the other program's paste", () => Bun.file(uris).exists());
  expect((await readFile(types, "utf8")).split("\n")).toContain(
    "text/uri-list",
  );
  const file = fileURLToPath((await readFile(uris, "utf8")).trim());
  expect(basename(file)).toBe("Plan notes.md");
  expect(await readFile(file, "utf8")).toBe(text);
  await inPage(a1, `document.getElementById("md-copy").remove()`);
  await gnome.press("RET");
  await until("focus back in the box", () => boxFocused(a1));
});

test("a hidden tab leaves new activity unread; selecting it gives it focus and marks it read", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a1 = pageAt(conversation("a1"));
  const a1Box = await boxValue(a1);
  await session.prompt("a2", "hello");
  await until("a2 unread", async () => (await unread("a2")) === true);
  await Bun.sleep(1_500);
  expect(await unread("a2")).toBe(true);
  await gnome.press("C-TAB");
  await untilCurrent(conversation("a2"));
  await until("a2 read", async () => (await unread("a2")) === false);
  const a2 = pageAt(conversation("a2"));
  await until("focus in a2's box", () => boxFocused(a2));
  await gnome.type("for a2", 60);
  await untilIs("a2's text", () => boxValue(a2), "for a2");
  expect(await boxValue(a1)).toBe(a1Box);
  await untilIs("native window title on a2", nativeTitle, "a2 · desktop");
});

test("a split stays in its tab, and the box keeps its text, cursor, and focus across a switch and reload", async () => {
  if (!gnome) throw new Error("gnome not started");
  const windows = (page: string) =>
    inPage<number>(
      page,
      `document.querySelectorAll(".windows .window").length`,
    );
  const a2 = pageAt(conversation("a2"));
  await gnome.press("C-a C-f");
  await gnome.press("C-x 2");
  await until("two windows in a2", async () => (await windows(a2)) === 2);
  expect(await windows(pageAt(conversation("a1")))).toBe(1);
  await gnome.press("C-S-TAB");
  await untilCurrent(conversation("a1"));
  await gnome.press("C-TAB");
  await untilCurrent(conversation("a2"));
  expect(await windows(a2)).toBe(2);
  await until("focus back in a2's box", () => boxFocused(a2));
  await gnome.type("!", 60);
  await untilIs("text at cursor", () => boxValue(a2), "f!or a2");
  await inPage(a2, "setTimeout(() => location.reload(), 50) && null");
  await until(
    "a2 reloaded",
    () => pages().some((p) => p.path === conversation("a2") && p.id !== a2),
    20_000,
  );
  await until(
    "two windows after reload",
    async () => (await windows(pageAt(conversation("a2")))) === 2,
  );
  await gnome.press("C-x 1");
});

test("rename-tab names the tab, the window's title follows it, and the name stays across a switch and reload", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a2 = pageAt(conversation("a2"));
  await gnome.press("C-x t r");
  await until("rename palette open", () =>
    inPage<boolean>(a2, `document.getElementById("palette")?.open ?? false`),
  );
  await gnome.type("renamed", 40);
  await gnome.press("RET");
  await untilIs(
    "the page's title",
    () => inPage<string>(a2, "document.title"),
    "renamed",
  );
  await untilIs("the window's title", nativeTitle, "renamed");
  await gnome.press("C-S-TAB");
  await untilCurrent(conversation("a1"));
  await gnome.press("C-TAB");
  await untilCurrent(conversation("a2"));
  await untilIs("the window's title after switch", nativeTitle, "renamed");
  await inPage(a2, "setTimeout(() => location.reload(), 50) && null");
  await until("a2 reloaded", () =>
    pages().some((p) => p.path === conversation("a2") && p.id !== a2),
  );
  await untilIs(
    "the name after reload",
    () => inPage<string>(pageAt(conversation("a2")), "document.title"),
    "renamed",
  );
});

test("a new tab opens by C-T, and an agent's draft shows in both of its tabs", async () => {
  if (!gnome) throw new Error("gnome not started");
  const a2 = pageAt(conversation("a2"));
  await clearBox(a2);
  await gnome.press("C-S-TAB");
  await untilCurrent(conversation("a1"));
  const a1 = pageAt(conversation("a1"));
  await clearBox(a1);
  await gnome.type("shared draft", 60);
  await untilIs("the draft", () => boxValue(a1), "shared draft");
  await gnome.press("C-T");
  await untilCurrent("/");
  await inPage(
    pageAt("/"),
    `setTimeout(() => location.assign(${JSON.stringify(conversation("a1"))}), 50) && null`,
  );
  await until(
    "a1 in two tabs",
    () => pages().filter((p) => p.path === conversation("a1")).length === 2,
    20_000,
  );
  const other = (
    pages().find((p) => p.path === conversation("a1") && p.id !== a1) as {
      id: string;
    }
  ).id;
  await until("the draft in the new tab", async () =>
    (await boxValue(other)).startsWith("shared draft"),
  );
  await gnome.press("C-e");
  await gnome.type(" plus", 60);
  await untilIs("the old tab follows", () => boxValue(a1), "shared draft plus");
  await clearBox(other);
});

test("C-PgDn and C-PgUp switch tabs from inside the prompt box, and wrap", async () => {
  if (!gnome) throw new Error("gnome not started");
  // Tabs in strip order: [a1 (0), other a1 (1, selected), a2 (2)].
  // (C-T opened the new tab right after the selected tab a1.)
  const second = (await current()).id;
  const first = pages().find(
    (p) => p.path === conversation("a1") && p.id !== second,
  )?.id;
  if (!first) throw new Error("missing original a1 tab");
  const third = pageAt(conversation("a2"));
  await until("focus in second tab's box", () => boxFocused(second));
  for (const [key, page] of [
    ["C-PgDn", third],
    ["C-PgDn", first],
    ["C-PgUp", third],
    ["C-PgUp", second],
  ] as const) {
    await gnome.press(key);
    await untilIs(
      `the tab after ${key}`,
      async () => (await current()).id,
      page,
    );
    await until(`focus in box after ${key}`, () => boxFocused(page));
  }
});

test("M-← and M-→ step back and forward in the selected tab only, and prefix or config bindings stay the page's", async () => {
  if (!gnome) throw new Error("gnome not started");
  // Tabs in strip order: [a1 (0), other a1 (1, selected), a2 (2)].
  const second = (await current()).id;
  const first = pages().find(
    (p) => p.path === conversation("a1") && p.id !== second,
  )?.id;
  const third = pageAt(conversation("a2"));
  const paths = async () => {
    const pages = await seen();
    return [first, second, third].map(
      (id) => pages.find((p) => p.id === id)?.path,
    );
  };
  const selected = async () => (await current()).id;

  // Go to overview in third (a2) and second (other a1) tabs.
  await gnome.press("C-PgDn");
  await untilIs("third tab selected", selected, third);
  await gnome.press("ESC q");
  await gnome.press("C-PgUp");
  await untilIs("second tab selected", selected, second);
  await gnome.press("ESC q");
  await untilIs("second and third on overview", paths, [
    conversation("a1"),
    "/",
    "/",
  ]);

  for (const [key, path] of [
    ["M-←", conversation("a1")],
    ["M-→", "/"],
    ["M-←", conversation("a1")],
  ] as const) {
    await gnome.press(key);
    await untilIs(`tabs after ${key}`, paths, [conversation("a1"), path, "/"]);
    expect(await selected()).toBe(second);
    if (path !== "/") {
      await until("focus in a1's box", () => boxFocused(second));
    }
  }

  // Third tab steps back to a2; C-x M-→ stays undefined and does not go forward.
  await gnome.press("C-PgDn");
  await untilIs("third tab again", selected, third);
  await gnome.press("M-←");
  await untilIs("third tab back on a2", paths, [
    conversation("a1"),
    conversation("a1"),
    conversation("a2"),
  ]);
  await gnome.press("C-x M-→");
  await until(
    "C-x M-→ undefined",
    async () =>
      (await inPage<string>(
        third,
        `document.getElementById("echo").textContent`,
      )) === "C-x M-→ is undefined",
  );
  await Bun.sleep(500);
  expect(await paths()).toEqual([
    conversation("a1"),
    conversation("a1"),
    conversation("a2"),
  ]);

  // On /closed, config.yaml binds M-← to the palette instead of history-back.
  const palette = () =>
    inPage<boolean>(third, `document.getElementById("palette")?.open ?? false`);
  await gnome.press("M-x");
  await until("palette", palette);
  await gnome.type("closed-open");
  await gnome.press("RET");
  await untilIs("third tab on /closed", paths, [
    conversation("a1"),
    conversation("a1"),
    "/closed",
  ]);
  await gnome.press("M-←");
  await until("palette from M-← on /closed", palette);
  await Bun.sleep(500);
  expect(await paths()).toEqual([
    conversation("a1"),
    conversation("a1"),
    "/closed",
  ]);
  await gnome.press("C-g");
  await until("palette closed", async () => !(await palette()));
  await gnome.press("C-x ←");
  await untilIs("third tab back on a2", paths, [
    conversation("a1"),
    conversation("a1"),
    conversation("a2"),
  ]);
  await gnome.press("C-PgUp");
  await untilIs("second tab at the end", selected, second);
});

test("C-TAB / C-S-TAB wrap, C-x t 0 closes and selects a neighbor, and closing the last tab quits Ama", async () => {
  if (!gnome) throw new Error("gnome not started");
  // Tabs in strip order: [a1 (0), other a1 (1, selected), a2 (2)].
  const second = (await current()).id;
  await gnome.press("C-TAB");
  await untilCurrent(conversation("a2"));
  const third = (await current()).id;
  await gnome.press("C-TAB");
  await untilCurrent(conversation("a1"));
  const first = (await current()).id;
  expect(first).not.toBe(second);
  await gnome.press("C-S-TAB");
  await until(
    "third tab via wrap back",
    async () => (await current()).id === third,
  );

  // Close the first tab after navigating inside it; next tab (other a1) is selected.
  await gnome.press("C-TAB");
  await until("first tab", async () => (await current()).id === first);
  await gnome.press("ESC q");
  await untilCurrent("/");
  await gnome.press("C-x t 0");
  await until("first tab closed", () => !pages().some((p) => p.id === first));
  await until(
    "second tab selected after close",
    async () => (await current()).id === second,
  );

  for (let left = pages().length; left > 0; left--) {
    await gnome.press("ESC C-x t 0");
    await until(`${left - 1} tabs`, () => pages().length === left - 1);
  }
  await until("app ended", async () => !(await gnome?.alive(client)));
  client = 0;
});
