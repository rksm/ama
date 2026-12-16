import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onMachine } from "./query.ts";

const dir = mkdtempSync(join(tmpdir(), "ama-query-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An SSH prefix whose machine runs `ama` as the script `body`, which gets the query's words and input. */
function machine(name: string, body: string): string[] {
  const bin = join(dir, name);
  mkdirSync(bin);
  writeFileSync(join(bin, "ama"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "ama"), 0o755);
  return ["env", `PATH=${bin}:${process.env.PATH}`];
}

const local = async (): Promise<unknown> => "read here";

test("a machine answers the query, and gets the words and the input", async () => {
  const ssh = machine(
    "answers",
    `printf '{"answer":{"args":"%s","input":%s}}' "$*" "$(cat)"`,
  );
  expect(await onMachine(ssh, "turns", { a: "x\ny" }, local)).toEqual({
    args: "agent query turns",
    input: { a: "x\ny" },
  });
});

test("this machine and a machine whose ama knows no such query read with the old reader", async () => {
  expect(await onMachine(null, "turns", {}, local)).toBe("read here");
  const older = machine(
    "older",
    "echo 'ama: no command agent query' >&2; exit 2",
  );
  expect(await onMachine(older, "turns", {}, local)).toBe("read here");
  // No ama at all: the shell ends with 127.
  const none = ["env", `PATH=${join(dir, "empty")}:/bin:/usr/bin`];
  expect(await onMachine(none, "turns", {}, local)).toBe("read here");
});

test("a query that fails is an error, not a read of old", async () => {
  const fails = machine("fails", "echo 'ama agent query: broken' >&2; exit 1");
  await expect(onMachine(fails, "turns", {}, local)).rejects.toThrow(
    "query turns failed (3): ama agent query: broken",
  );
});
