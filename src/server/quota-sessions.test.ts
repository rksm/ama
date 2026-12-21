import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { cannedUsage } from "./fixtures/quota.ts";
import { LogBuffer } from "./log-buffer.ts";
import type { Target } from "./machine.ts";
import { ProxySessions, watchUsage } from "./quota-sessions.ts";

const HOUR = 3_600_000;
const here = { ssh: null } as Target;
const record = (id: string, account: string, at: number) => ({
  session_id: id,
  auth_id: account,
  model: "claude-opus-5-5",
  timestamp: new Date(at).toISOString(),
});

let dir = "";
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = "";
});

test("keeps each session's newest account, newest first, within the affinity's time", () => {
  const sessions = new ProxySessions(cannedUsage());
  const now = Date.parse("2026-12-05T12:00:00Z");
  sessions.take({ support_refresh: true });
  sessions.take(record("a", "claude-1.json", now - 3 * HOUR));
  sessions.take(record("a", "claude-2.json", now - HOUR));
  sessions.take(record("b", "claude-1.json", now - 2 * HOUR));
  sessions.take(record("old", "claude-1.json", now - 25 * HOUR));
  expect(sessions.list(now, null)).toEqual([
    {
      id: "a",
      account: "claude-2.json",
      model: "claude-opus-5-5",
      at: now - HOUR,
      agent: null,
    },
    {
      id: "b",
      account: "claude-1.json",
      model: "claude-opus-5-5",
      at: now - 2 * HOUR,
      agent: null,
    },
  ]);
  expect(sessions.list(now, 90 * 60_000).map((s) => s.id)).toEqual(["a"]);
});

test("names each session's agent as the lookup knows it now", () => {
  const agent = {
    name: "keys · fable",
    address: "/closed/storm/fable",
    closed: true,
  };
  const sessions = new ProxySessions(cannedUsage(), (id) =>
    id === "a" ? agent : null,
  );
  const now = Date.parse("2026-12-05T12:00:00Z");
  sessions.take(record("a", "claude-1.json", now));
  sessions.take(record("b", "claude-1.json", now));
  expect(sessions.list(now, null).map((s) => [s.id, s.agent])).toEqual([
    ["a", agent],
    ["b", null],
  ]);
});

test("starts the stream once, and again after it ended", async () => {
  let starts = 0;
  let end = () => {};
  const sessions = new ProxySessions(async (_config, _target, signal) => {
    starts++;
    await new Promise<void>((resolve) => {
      end = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  });
  const config = {} as Config["quota"];
  sessions.start(config, here);
  sessions.start(config, here);
  expect(starts).toBe(1);
  end();
  await Bun.sleep(0);
  sessions.start(config, here);
  expect(starts).toBe(2);
  sessions.stop();
});

test("tracks connected state and records stream connect and disconnect in its log buffer", async () => {
  const log = new LogBuffer(20);
  let end = () => {};
  const sessions = new ProxySessions(
    async (_config, _target, signal) => {
      await new Promise<void>((resolve) => {
        end = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    () => null,
    log,
  );
  expect(sessions.connected).toBe(false);
  sessions.start({} as Config["quota"], { ...here, label: "storm" });
  expect(sessions.connected).toBe(true);
  end();
  await Bun.sleep(0);
  expect(sessions.connected).toBe(false);
  const texts = log.slice().entries.map((e) => e.text);
  expect(texts.some((t) => t.includes("Connecting"))).toBe(true);
  expect(texts.some((t) => t.includes("disconnected"))).toBe(true);
});

test("subscribes with the key over the Redis protocol and reads each record", async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-quota-sessions-"));
  const keyFile = join(dir, "key");
  await writeFile(keyFile, "secret-key\n");
  const at = Date.parse("2026-12-05T12:00:00Z");
  let got = "";
  // A stand-in for the proxy's port: it answers the AUTH and the SUBSCRIBE
  // as the proxy does, and then sends one usage record.
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        got += data.toString();
        if (!got.includes("SUBSCRIBE")) return;
        const json = JSON.stringify(record("s1", "claude-1.json", at));
        socket.write(
          `+OK\r\n*3\r\n$9\r\nsubscribe\r\n$5\r\nusage\r\n:1\r\n*3\r\n$7\r\nmessage\r\n$5\r\nusage\r\n$${json.length}\r\n${json}\r\n`,
        );
      },
    },
  });
  const sessions = new ProxySessions(cannedUsage());
  const controller = new AbortController();
  const stream = watchUsage(
    { url: `http://127.0.0.1:${server.port}`, keyFile } as Config["quota"],
    here,
    controller.signal,
    (r) => {
      sessions.take(r);
      controller.abort();
    },
  );
  await stream;
  server.stop(true);
  expect(got).toBe(
    "*2\r\n$4\r\nAUTH\r\n$10\r\nsecret-key\r\n*2\r\n$9\r\nSUBSCRIBE\r\n$5\r\nusage\r\n",
  );
  expect(sessions.list(at, null)).toEqual([
    {
      id: "s1",
      account: "claude-1.json",
      model: "claude-opus-5-5",
      at,
      agent: null,
    },
  ]);
});

test("fails with the proxy's error, such as a wrong key", async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-quota-sessions-"));
  const keyFile = join(dir, "key");
  await writeFile(keyFile, "wrong\n");
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write("-ERR invalid management key\r\n");
      },
    },
  });
  await expect(
    watchUsage(
      { url: `http://127.0.0.1:${server.port}`, keyFile } as Config["quota"],
      here,
      new AbortController().signal,
      () => {},
    ),
  ).rejects.toThrow("ERR invalid management key");
  server.stop(true);
});
