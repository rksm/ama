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
import { NoAnswer } from "./read.ts";

const dir = mkdtempSync(join(tmpdir(), "ama-query-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * An SSH prefix whose machine runs `ama` as the script `body`, which gets the
 * query's words and input. Uses a tiny wrapper script whose last argument is
 * `name`, matching sshPrefix's layout where `ssh.at(-1)` names the machine.
 */
function machine(name: string, body: string): string[] {
  const bin = join(dir, name);
  mkdirSync(bin);
  writeFileSync(join(bin, "ama"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "ama"), 0o755);
  const ssh = join(bin, "fake-ssh");
  // Drop the fake host argument (last of prefix) and exec the remote command.
  writeFileSync(
    ssh,
    `#!/bin/sh\nshift\nPATH=${JSON.stringify(`${bin}:${process.env.PATH}`)} exec "$@"\n`,
  );
  chmodSync(ssh, 0o755);
  return [ssh, name];
}

const neverLocal = async (): Promise<unknown> => {
  throw new Error("local reader must not run for a remote machine");
};

test("a machine answers the query, and gets the words and the input", async () => {
  const ssh = machine(
    "answers",
    `printf '{"answer":{"args":"%s","input":%s}}' "$*" "$(cat)"`,
  );
  expect(await onMachine(ssh, "turns", { a: "x\ny" }, neverLocal)).toEqual({
    args: "agent query turns",
    input: { a: "x\ny" },
  });
  // Remote-only callers can omit the local reader.
  expect(
    await onMachine<{ args: string; input: { a: number } }>(
      ssh,
      "turns",
      { a: 1 },
      null,
    ),
  ).toEqual({
    args: "agent query turns",
    input: { a: 1 },
  });
});

test("this machine reads locally, and a remote machine without the query errors", async () => {
  expect(await onMachine(null, "turns", {}, async () => "read here")).toBe(
    "read here",
  );
  const older = machine("agent-3", "echo 'ama: no query words' >&2; exit 2");
  await expect(onMachine(older, "words", {}, neverLocal)).rejects.toThrow(
    "agent-3's ama has no query words; the next live sync brings it",
  );
  // No ama at all: the shell ends with 127.
  const noAma = join(dir, "no-ama-ssh");
  writeFileSync(
    noAma,
    `#!/bin/sh\nshift\nPATH=${JSON.stringify(`${join(dir, "empty")}:/bin:/usr/bin`)} exec "$@"\n`,
  );
  chmodSync(noAma, 0o755);
  await expect(
    onMachine([noAma, "agent-4"], "words", {}, neverLocal),
  ).rejects.toThrow(
    "agent-4's ama has no query words; the next live sync brings it",
  );
});

test("a query failure, unreachable machine, or bad JSON rejects without reading locally", async () => {
  const fails = machine("fails", "echo 'ama agent query: broken' >&2; exit 1");
  await expect(onMachine(fails, "turns", {}, neverLocal)).rejects.toThrow(
    "query turns failed (3): ama agent query: broken",
  );

  // SSH exit 255 stays a NoAnswer.
  const down = join(dir, "down-ssh");
  writeFileSync(down, "#!/bin/sh\necho 'ssh: unreachable' >&2; exit 255\n");
  chmodSync(down, 0o755);
  await expect(
    onMachine([down, "agent-5"], "turns", {}, neverLocal),
  ).rejects.toThrow(NoAnswer);

  // Bad JSON and missing answer field both fail cleanly.
  const badJson = machine("agent-6", "printf 'not json'");
  await expect(onMachine(badJson, "words", {}, neverLocal)).rejects.toThrow(
    "agent-6 returned bad JSON for query words",
  );
  const noAnswer = machine("agent-7", "printf '{}'");
  await expect(onMachine(noAnswer, "words", {}, neverLocal)).rejects.toThrow(
    "agent-7 returned an unexpected answer for query words",
  );
});
