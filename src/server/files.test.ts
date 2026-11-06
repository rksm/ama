import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Target } from "../herdr/client.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { checkFiles, openFile } from "./files.ts";
import { Store } from "./state.ts";

let dir: string;
const local: Target = { id: "local", label: "storm", ssh: null };
// Stands in for SSH: runs the command here, and its last word names the
// machine, as an SSH target does.
const remote: Target = {
  id: "m1",
  label: "agent-1",
  ssh: ["sh", "-c", 'exec "$@"', "agent-1"],
};
const targets = [local, remote];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "files-route-test-"));
  await writeFile(join(dir, "WIP.org"), "");
});

afterAll(() => rm(dir, { recursive: true, force: true }));

const request = (body: unknown) =>
  new Request("http://127.0.0.1/api/files", {
    method: "POST",
    body: JSON.stringify(body),
  });

test("POST /api/files answers with the paths that name files, unless open-files is off", async () => {
  const store = new Store(7, targets);
  const body = {
    machine: "storm",
    cwd: dir,
    paths: ["WIP.org:3", "missing.org", `${dir}/WIP.org`, "and/or"],
  };
  const res = await checkFiles(request(body), store, targets);
  expect(await res.json()).toEqual({ files: [join(dir, "WIP.org")] });

  for (const [bad, status] of [
    [{ ...body, machine: "nowhere" }, 404],
    [{ ...body, cwd: 3 }, 400],
    [{ ...body, paths: "WIP.org" }, 400],
    [{ ...body, paths: [1] }, 400],
  ] as const) {
    const answer = await checkFiles(request(bad), store, targets);
    expect([bad, answer.status]).toEqual([bad, status]);
  }

  store.setConfig({ ...DEFAULT_CONFIG, openFiles: false }, null);
  const off = await checkFiles(request(body), store, targets);
  expect(await off.json()).toEqual({ files: [] });
});

test("POST /api/files/open runs the editor on the file, and on a remote file's TRAMP path", async () => {
  const store = new Store(7, targets);
  const log = join(dir, "editor.log");
  // A stand-in editor that writes down the path it gets.
  const editor = `printf '%s\\n' >>${log}`;
  const file = join(dir, "WIP.org");
  const opened = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    editor,
  );
  expect(await opened.json()).toEqual({ file });
  const remoteOpened = await openFile(
    request({ machine: "agent-1", path: file }),
    store,
    targets,
    editor,
  );
  expect(await remoteOpened.json()).toEqual({
    file: `/ssh:agent-1:${file}`,
  });
  expect(await readFile(log, "utf8")).toBe(`${file}\n/ssh:agent-1:${file}\n`);

  const failed = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    "echo no Emacs >&2; false",
  );
  expect([failed.status, await failed.json()]).toEqual([
    502,
    { error: "the editor failed: no Emacs" },
  ]);
  for (const [body, status] of [
    [{ machine: "storm", path: join(dir, "gone.org") }, 404],
    [{ machine: "storm", path: "WIP.org" }, 400],
    [{ machine: "nowhere", path: file }, 404],
  ] as const) {
    const answer = await openFile(request(body), store, targets, editor);
    expect([body, answer.status]).toEqual([body, status]);
  }
  const noEditor = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    undefined,
  );
  expect(noEditor.status).toBe(409);

  store.setConfig({ ...DEFAULT_CONFIG, openFiles: false }, null);
  const off = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    editor,
  );
  expect([off.status, await off.json()]).toEqual([
    409,
    { error: "config.yaml turns open-files off" },
  ]);
});
