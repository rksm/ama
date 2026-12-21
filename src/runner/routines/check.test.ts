import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckResult, failureText, runCheck } from "./check.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-check-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const limits = { ms: 1_000, bytes: 2_000, events: 5 };

async function check(script: string): Promise<CheckResult> {
  const file = join(dir, "trigger");
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return runCheck(file, dir, process.env, limits);
}

const kind = (r: CheckResult) => (r.ok ? "ok" : r.failure.kind);

test("a check that works prints events, or none", async () => {
  const r = await check(
    `pwd >&2; echo '{"id":"a","title":"A","price":3}'; echo; echo '{"id":"b","drop":"too dear"}'`,
  );
  expect(r.ok && r.lines).toEqual([
    { id: "a", title: "A", price: 3 },
    { id: "b", drop: "too dear" },
  ]);
  expect(kind(await check("true"))).toBe("ok");
});

test("a check keeps the end of its stderr, also one that worked", async () => {
  expect((await check("echo 'token expires soon' >&2")).stderr).toBe(
    "token expires soon",
  );
  expect((await check("true")).stderr).toBe("");
  const long = await check("yes x | head -c 3000 | tr -d '\\n' >&2; exit 1");
  expect(long.stderr).toBe("x".repeat(500));
});

test("each kind of failed check", async () => {
  const exit = await check("echo 'no login' >&2; exit 3");
  expect(exit.ok ? null : exit.failure).toEqual({
    kind: "exit",
    detail: "exit 3",
  });
  // The log book and the messages get the end of stderr with it.
  expect(exit.ok ? null : failureText(exit)).toBe("exit: exit 3: no login");
  expect(kind(await check("echo hello"))).toBe("not-json");
  expect(kind(await check("echo '[1]'"))).toBe("not-json");
  expect(kind(await check(`echo '{"title":"x"}'`))).toBe("no-id");
  expect(kind(await check(`echo '{"id":7}'`))).toBe("no-id");
  expect(kind(await check("exec sleep 5"))).toBe("timeout");
  expect(kind(await check("head -c 5000 /dev/zero | tr '\\\\0' x"))).toBe(
    "too-big",
  );
  expect(
    kind(
      await check(`for i in 1 2 3 4 5 6; do echo "{\\"id\\":\\"$i\\"}"; done`),
    ),
  ).toBe("too-many");
  expect(
    kind(await runCheck(join(dir, "missing"), dir, process.env, limits)),
  ).toBe("start");
});

test("a missing program of the #! line names that line", async () => {
  const file = join(dir, "trigger");
  await writeFile(file, "#!/no/such/bash\necho hi\n");
  await chmod(file, 0o755);
  const r = await runCheck(file, dir, process.env, limits);
  expect(r.ok ? null : r.failure).toEqual({
    kind: "start",
    detail: "the program of its first line #!/no/such/bash is missing",
  });
});
