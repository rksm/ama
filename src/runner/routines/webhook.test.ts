import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveWebhook, webhookSecret } from "./webhook.ts";

let dir = "";
let server: Bun.Server<undefined> | null = null;

afterEach(async () => {
  server?.stop(true);
  server = null;
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("the secret is written once, readable only by its owner", async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-webhook-"));
  const file = join(dir, "webhook-secret");
  const secret = await webhookSecret(file);
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(await webhookSecret(file)).toBe(secret);
  expect(await readdir(dir)).toEqual(["webhook-secret"]);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await writeFile(file, "");
  expect(webhookSecret(file)).rejects.toThrow("holds no secret");
});

test("a POST to the secret path prints one event line, and every other request gets a 404", async () => {
  const lines: string[] = [];
  server = serveWebhook(0, "s3cret", (line) => lines.push(line));
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body: string) =>
    fetch(`${base}${path}`, { method: "POST", body });

  expect((await post("/s3cret", '{"a":1,\n"b":"x"}')).status).toBe(202);
  expect((await post("/s3cret", "plain\ntext")).status).toBe(202);
  expect((await post("/wrong", "{}")).status).toBe(404);
  expect((await post("/s3cret/more", "{}")).status).toBe(404);
  expect((await fetch(`${base}/s3cret`)).status).toBe(404);
  // A retry of the same body.
  expect((await post("/s3cret", "plain\ntext")).status).toBe(202);

  expect(lines).toHaveLength(3);
  expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  const [first, second, retry] = lines.map((line) => JSON.parse(line));
  expect(first.body).toEqual({ a: 1, b: "x" });
  expect(second.body).toBe("plain\ntext");
  expect(first.id).not.toBe(second.id);
  expect(retry.id).toBe(second.id);
  expect(server.hostname).toBe("127.0.0.1");
});
