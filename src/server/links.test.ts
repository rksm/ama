import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import { openLink } from "./links.ts";
import { Store } from "./state.ts";

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "links-route-test-"));
});

afterAll(() => rm(dir, { recursive: true, force: true }));

const request = (body: unknown) =>
  new Request("http://127.0.0.1/api/links/open", {
    method: "POST",
    body: JSON.stringify(body),
  });

test("POST /api/links/open runs the opener on an http or https URL, only while open-links is desktop", async () => {
  const store = new Store(7, []);
  const log = join(dir, "opener.log");
  // A stand-in opener that writes down the URL it gets.
  const opener = ["sh", "-c", `printf '%s\\n' "$1" >>${log}`, "opener"];
  const url = "https://github.com/rksm/herdr-dashboard/pull/1?tab=files";
  const browser = await openLink(request({ url }), store, opener);
  expect(browser.status).toBe(409);

  store.setConfig({ ...DEFAULT_CONFIG, openLinks: "desktop" }, null);
  const opened = await openLink(request({ url }), store, opener);
  expect(await opened.json()).toEqual({ url });
  expect(await readFile(log, "utf8")).toBe(`${url}\n`);

  const failed = await openLink(request({ url }), store, [
    "sh",
    "-c",
    "echo no browser >&2; false",
  ]);
  expect([failed.status, await failed.json()]).toEqual([
    502,
    { error: "sh failed: no browser" },
  ]);
  for (const body of [
    { url: "file:///etc/passwd" },
    { url: "javascript:alert(1)" },
    { url: "-x" },
    { url: 3 },
    {},
  ]) {
    const answer = await openLink(request(body), store, opener);
    expect([body, answer.status]).toEqual([body, 400]);
  }
  const noOpener = await openLink(request({ url }), store, undefined);
  expect(noOpener.status).toBe(409);
  expect(await readFile(log, "utf8")).toBe(`${url}\n`);
});
