// A stand-in for a runner of an older version, for test/dashboard-units.ts.
// Run it as an agent's unit: `bun test/old-runner.ts <id> <session>`. It
// opens the closed agent with a record that names the protocol before this
// one, answers get with the record, and refuses every other request as
// unknown, as an old runner refuses one that came after it. SIGTERM closes
// the agent, as a runner's does, so Restart finds what it expects.

import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { agentDir, sessionPaths, socketFile } from "../src/runner/paths.ts";
import { PROTO, readRecord, writeRecord } from "../src/runner/record.ts";
import { bootId } from "../src/runner/units.ts";

const [id = "", session = ""] = process.argv.slice(2);
const env = process.env;
const paths = sessionPaths(session, env);
const dir = agentDir(paths, id);
const record = await readRecord(dir);
if (!record) throw new Error(`no agent ${id}`);
Object.assign(record, {
  proto: PROTO - 1,
  activity: "idle",
  requests: [],
  seq: record.seq + 1,
  closed: null,
  run: {
    pid: process.pid,
    version: "old",
    startedAt: Date.now(),
    bootId: bootId(env),
  },
});
await writeRecord(dir, record);

const socket = socketFile(paths, id);
await mkdir(paths.sockets, { recursive: true, mode: 0o700 });
await rm(socket, { force: true });
const server = createServer({ allowHalfOpen: true }, (conn) => {
  let text = "";
  conn.setEncoding("utf8");
  conn.on("error", () => {});
  conn.on("end", () => conn.end());
  conn.on("data", (chunk) => {
    text += chunk;
    if (!text.includes("\n")) return;
    const { type } = JSON.parse(text);
    const answer =
      type === "get"
        ? { ok: true, record }
        : {
            ok: false,
            error: "unknown_request",
            message: `no request ${type}`,
          };
    conn.end(`${JSON.stringify(answer)}\n`);
  });
});
server.listen(socket);

process.on("SIGTERM", async () => {
  record.activity = "closed";
  record.closed = {
    at: Date.now(),
    by: "signal",
    reason: "SIGTERM",
    turn: false,
    call: null,
  };
  await writeRecord(dir, record);
  server.close();
  process.exit(0);
});
