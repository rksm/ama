import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveCommand } from "./commands.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

test("ama live status lists connected apps as app/<id> with their commit or older code", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ama-status-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

  const commit = "1234567890abcdef1234567890abcdef12345678";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/api/state": () => Response.json({ code: commit }),
      "/api/pages": () =>
        Response.json({
          served: null,
          app: { hash: "h-now", needs: 2 },
          open: [
            {
              id: "p1",
              page: "frame",
              path: "/agents/storm/a1",
              code: "s1",
              commit,
              since: 1,
            },
            {
              id: "ama-1",
              page: "app",
              path: null,
              code: "h-now",
              bootstrap: 2,
              commit,
              since: 2,
            },
            {
              id: "ama-2",
              page: "app",
              path: null,
              code: "h-old",
              bootstrap: 1,
              commit: null,
              since: 3,
            },
          ],
        }),
    },
  });
  cleanups.push(() => server.stop(true));

  const lines: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  try {
    const exit = await liveCommand(["status", "--url", server.url.origin], {
      AMA_STATE_DIR: stateDir,
    });
    expect(exit).toBe(0);
  } finally {
    logSpy.mockRestore();
  }
  const output = lines.join("\n");
  expect(output).toContain("page/p1 frame /agents/storm/a1  1234567");
  expect(output).toContain("app/ama-1  1234567  (not live)  bootstrap 2");
  expect(output).toContain("app/ama-2  older code  bootstrap 1, needs 2");
});

test("ama live log --json prints the live-change entries as JSON and rejects --json elsewhere", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ama-live-log-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

  const codeDir = join(stateDir, "code");
  await mkdir(codeDir, { recursive: true });
  const entries = [
    {
      at: 1796470000000,
      kind: "apply",
      from: "1111111111111111111111111111111111111111",
      to: "2222222222222222222222222222222222222222",
      result: "ok",
    },
    {
      at: 1796470005000,
      kind: "eval",
      component: "server",
      file: "/tmp/check.ts",
      result: "ok",
      detail: "42",
    },
  ];
  await writeFile(
    join(codeDir, "log.jsonl"),
    `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );

  const lines: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(
      await liveCommand(["log", "--json", "--session", "default"], {
        AMA_STATE_DIR: stateDir,
      }),
    ).toBe(0);
    expect(JSON.parse(lines.join("\n"))).toEqual(entries);

    expect(
      await liveCommand(["status", "--json"], { AMA_STATE_DIR: stateDir }),
    ).toBe(2);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});
