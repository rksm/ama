// Browser check of registerKeys (src/page/keyboard.ts): a page registers
// its keys, drops them, and registers them again, and each key and click
// still runs its command once. `just keys` runs it with the other key
// checks. The page is a fixture of its own, test/fixtures/keys-register.html,
// so the check needs no dashboard and no agents.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  js,
  load,
  press,
  selected,
  startChrome,
  stopChrome,
  text,
  until,
} from "./browser.ts";
import { CHECK_MS } from "./fake-session.ts";
import page from "./fixtures/keys-register.html";

setDefaultTimeout(CHECK_MS);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  development: { hmr: false },
  routes: { "/": page },
  fetch: () => new Response("Not found", { status: 404 }),
});

beforeAll(async () => {
  // stopChrome removes Chrome's folder.
  const dir = mkdtempSync(join(tmpdir(), "ama-keys-register-"));
  await startChrome(dir, server.url.origin);
  await load(server.url.href);
  await until("typeof window.register === 'function'");
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await server.stop();
});

const runs = () => js<number>("window.runs");
const click = () =>
  js("document.querySelector('[data-command=count]').click()");

test("a page that drops its keys and registers them again runs each command once", async () => {
  await press("c");
  expect(await runs()).toBe(1);

  // A dropped page takes no keys, and its buttons run nothing.
  await js("window.drop()");
  await press("c");
  await click();
  expect(await runs()).toBe(1);

  await js("window.register()");
  await press("c");
  expect(await runs()).toBe(2);
  await click();
  expect(await runs()).toBe(3);
  await press("C-x");
  expect(await text("#echo")).toStartWith("C-x-");
  await press("c");
  expect(await runs()).toBe(4);
  expect(await text("kbd[data-key=count]")).toBe("c");

  // The selection stays inside the page's root.
  await press("n");
  await press("n");
  expect(await selected()).toEqual(["b"]);

  // The help and the palette list the page's commands once.
  await press("?");
  expect(
    await js<number>(
      "[...document.querySelectorAll('#help dd')].filter((dd) => dd.textContent === 'Count a run').length",
    ),
  ).toBe(1);
  await press("ESC");
  await until("!document.getElementById('help').open");
  await press("M-x");
  await until("document.querySelector('dialog:modal') !== null");
  expect(
    await js<number>(
      "[...document.querySelectorAll('dialog:modal li')].filter((li) => li.textContent.includes('Count a run')).length",
    ),
  ).toBe(1);
});
