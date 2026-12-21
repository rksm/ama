import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import {
  checkFiles,
  listFiles,
  listFolders,
  openBlock,
  openFile,
} from "./files.ts";
import { record } from "./fixtures/record.ts";
import type { Target } from "./machine.ts";
import { agentOf } from "./records.ts";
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
  const store = new Store(targets);
  const body = {
    machine: "storm",
    cwd: dir,
    // A folder names no file here.
    paths: ["WIP.org:3", "missing.org", `${dir}/WIP.org`, "and/or", dir],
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

test("POST /api/files/open runs file-opener's command line on the file, and on a remote file's TRAMP path", async () => {
  const log = join(dir, "command.log");
  const store = new Store(targets);
  // A stand-in command line that writes down the path it gets.
  store.setConfig(
    { ...DEFAULT_CONFIG, fileOpener: `printf '%s\\n' >>${log}` },
    null,
  );
  const file = join(dir, "WIP.org");
  const open = (body: unknown) =>
    openFile(request(body), store, targets, undefined, undefined);
  const opened = await open({ machine: "storm", path: file });
  expect(await opened.json()).toEqual({ file });
  const remoteOpened = await open({ machine: "agent-1", path: file });
  expect(await remoteOpened.json()).toEqual({
    file: `/ssh:agent-1:${file}`,
  });
  // A folder, as the working directory that o offers.
  const folder = await open({ machine: "storm", path: dir });
  expect(await folder.json()).toEqual({ file: dir });
  // A line goes before the file as +<line>, also for a TRAMP path.
  await open({ machine: "storm", path: file, line: 12 });
  await open({ machine: "agent-1", path: file, line: 3 });
  expect(await readFile(log, "utf8")).toBe(
    `${file}\n/ssh:agent-1:${file}\n${dir}\n+12\n${file}\n+3\n/ssh:agent-1:${file}\n`,
  );

  for (const [body, status] of [
    [{ machine: "storm", path: join(dir, "gone.org") }, 404],
    [{ machine: "storm", path: "WIP.org" }, 400],
    [{ machine: "nowhere", path: file }, 404],
    [{ machine: "storm", path: file, line: 0 }, 400],
    [{ machine: "storm", path: file, line: -1 }, 400],
    [{ machine: "storm", path: file, line: 1.5 }, 400],
    [{ machine: "storm", path: file, line: "3" }, 400],
  ] as const) {
    const answer = await open(body);
    expect([body, answer.status]).toEqual([body, status]);
  }

  store.setConfig(
    { ...DEFAULT_CONFIG, fileOpener: "echo no Emacs >&2; false" },
    null,
  );
  const failed = await open({ machine: "storm", path: file });
  expect([failed.status, await failed.json()]).toEqual([
    502,
    { error: "the opener failed: no Emacs" },
  ]);

  store.setConfig({ ...DEFAULT_CONFIG, openFiles: false }, null);
  const off = await open({ machine: "storm", path: file });
  expect([off.status, await off.json()]).toEqual([
    409,
    { error: "config.yaml turns open-files off" },
  ]);
});

test("POST /api/files/open opens a file of this machine with the desktop's opener by default", async () => {
  const log = join(dir, "opener.log");
  const store = new Store(targets);
  // A stand-in for xdg-open that writes down the path it gets.
  const opener = ["sh", "-c", 'printf "%s\\n" "$1" >>"$0"', log];
  const file = join(dir, "WIP.org");
  const opened = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    opener,
    undefined,
  );
  expect(await opened.json()).toEqual({ file });
  // The desktop's opener knows no line.
  await openFile(
    request({ machine: "storm", path: file, line: 7 }),
    store,
    targets,
    opener,
    undefined,
  );
  expect(await readFile(log, "utf8")).toBe(`${file}\n${file}\n`);

  const remote = await openFile(
    request({ machine: "agent-1", path: file }),
    store,
    targets,
    opener,
    undefined,
  );
  expect(remote.status).toBe(409);
  const noOpener = await openFile(
    request({ machine: "storm", path: file }),
    store,
    targets,
    undefined,
    undefined,
  );
  expect(noOpener.status).toBe(409);
});

test("POST /api/files/open with browser: true opens a file of this machine with the browser, whatever file-opener says", async () => {
  const log = join(dir, "browser.log");
  const store = new Store(targets);
  store.setConfig({ ...DEFAULT_CONFIG, fileOpener: "false" }, null);
  // A stand-in for the browser that writes down the path it gets.
  const browser = ["sh", "-c", 'printf "%s\\n" "$1" >>"$0"', log];
  const file = join(dir, "WIP.org");
  const open = (machine: string) =>
    openFile(
      request({ machine, path: file, browser: true, line: 4 }),
      store,
      targets,
      ["false"],
      browser,
    );
  expect(await (await open("storm")).json()).toEqual({ file });
  expect(await readFile(log, "utf8")).toBe(`${file}\n`);
  expect((await open("agent-1")).status).toBe(409);
});

test("POST /api/blocks/open writes the text to a read-only file, opens it with block-viewer, and deletes the files older than a day", async () => {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = dir;
  try {
    const log = join(dir, "viewer.log");
    const store = new Store(targets);
    // A stand-in command line that writes down the path it gets.
    store.setConfig(
      {
        ...DEFAULT_CONFIG,
        conversation: {
          ...DEFAULT_CONFIG.conversation,
          blockViewer: `printf '%s\\n' >>${log}`,
        },
      },
      null,
    );
    const open = (body: unknown) => openBlock(request(body), store, undefined);
    const first = await open({ text: "# A reply\n" });
    const { file } = await first.json();
    expect(await readFile(log, "utf8")).toBe(`${file}\n`);
    expect(await readFile(file, "utf8")).toBe("# A reply\n");
    expect((await stat(file)).mode & 0o777).toBe(0o444);

    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(file, old, old);
    const second = await (await open({ text: "A prompt." })).json();
    expect(await readdir(join(dir, "ama-blocks"))).toEqual([
      second.file.split("/").at(-1),
    ]);

    expect((await open({ block: "x" })).status).toBe(400);
    store.setConfig(
      {
        ...DEFAULT_CONFIG,
        conversation: {
          ...DEFAULT_CONFIG.conversation,
          blockViewer: "echo no Emacs >&2; false",
        },
      },
      null,
    );
    const failed = await open({ text: "x" });
    expect([failed.status, await failed.json()]).toEqual([
      502,
      { error: "the viewer failed: no Emacs" },
    ]);
    store.setConfig(DEFAULT_CONFIG, null);
    expect((await open({ text: "x" })).status).toBe(409);
  } finally {
    if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = runtimeDir;
  }
});

test("GET files lists the files in the agent's folder, and their folders, as git or find sees them", async () => {
  // A git repository with a tracked, an untracked, and an ignored file.
  const repo = join(dir, "repo");
  await mkdir(join(repo, "src/page"), { recursive: true });
  await mkdir(join(repo, "build"));
  await writeFile(join(repo, ".gitignore"), "build/\n");
  await writeFile(join(repo, "build/out.js"), "");
  await writeFile(join(repo, "src/page/main.ts"), "");
  await writeFile(join(repo, "README.md"), "");
  await Bun.$`git -C ${repo} init -q && git -C ${repo} add src`.quiet();
  // A folder outside git, with a hidden folder.
  const plain = join(dir, "plain");
  await mkdir(join(plain, ".cache"), { recursive: true });
  await mkdir(join(plain, "a"));
  await writeFile(join(plain, ".cache/x"), "");
  await writeFile(join(plain, "a/b.txt"), "");

  const store = new Store(targets);
  const snapshot = (cwds: string[]) => ({
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: cwds.map((cwd, i) => ({
      id: `w1:p${i + 1}`,
      workspaceId: "w1",
      harness: "claude",
      status: "idle" as const,
      seq: 1,
      cwd,
      unread: false,
      runner: agentOf(record({})).runner,
    })),
  });
  store.applySnapshot("local", snapshot([repo, plain, join(dir, "gone")]));
  store.applySnapshot("m1", snapshot([plain]));
  const list = async (machine: string, pane: string) => {
    const res = await listFiles(
      new Request("http://127.0.0.1/"),
      { machine, pane },
      store,
      targets,
    );
    return [res.status, await res.json()];
  };
  expect(await list("storm", "w1:p1")).toEqual([
    200,
    [".gitignore", "README.md", "src/", "src/page/", "src/page/main.ts"],
  ]);
  expect(await list("storm", "w1:p2")).toEqual([200, ["a/", "a/b.txt"]]);
  expect(await list("agent-1", "w1:p1")).toEqual([200, ["a/", "a/b.txt"]]);
  expect(await list("storm", "w1:p3")).toEqual([200, []]);
  expect((await list("storm", "w1:p9"))[0]).toBe(404);
});

test("GET files?folder= lists what an absolute folder holds, hidden files too", async () => {
  const folder = join(dir, "abs");
  await mkdir(join(folder, ".hidden"), { recursive: true });
  await mkdir(join(folder, "sub/deeper"), { recursive: true });
  await writeFile(join(folder, "a file.txt"), "");
  const store = new Store(targets);
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [
      {
        id: "w1:p1",
        workspaceId: "w1",
        harness: "claude",
        status: "idle" as const,
        seq: 1,
        cwd: dir,
        unread: false,
        runner: agentOf(record({})).runner,
      },
    ],
  });
  const list = async (path: string) => {
    const url = `http://127.0.0.1/?folder=${encodeURIComponent(path)}`;
    const res = await listFiles(
      new Request(url),
      { machine: "storm", pane: "w1:p1" },
      store,
      targets,
    );
    return [res.status, await res.json()];
  };
  const [status, paths] = await list(`${folder}/`);
  expect(status).toBe(200);
  expect([...paths].sort()).toEqual(
    [".hidden/", "a file.txt", "sub/"].map((name) => `${folder}/${name}`),
  );
  expect(await list(`${folder}/gone/`)).toEqual([200, []]);
  for (const bad of ["relative/", "~", "$HOME", "$1/", "~/sub"])
    expect((await list(bad))[0]).toBe(400);
});

test("GET files?folder= expands ~/ and environment variables, and $ lists the variables of files and folders", async () => {
  const home = join(dir, "env-home");
  await mkdir(join(home, "sub/deeper"), { recursive: true });
  await writeFile(join(home, "notes.txt"), "");
  // Stands in for SSH to a machine with just these variables.
  const machine: Target = {
    id: "m3",
    label: "agent-3",
    ssh: [
      "env",
      "-i",
      `PATH=${process.env.PATH}`,
      `HOME=${home}`,
      `SUB=${home}/sub`,
      `NOTES=${home}/notes.txt`,
      `GONE=${home}/gone`,
      "WORD=sub",
    ],
  };
  const store = new Store([machine]);
  store.applySnapshot("m3", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: "/work" }],
    agents: [
      {
        id: "w1:p1",
        workspaceId: "w1",
        harness: "claude",
        status: "idle" as const,
        seq: 1,
        cwd: home,
        unread: false,
        runner: agentOf(record({})).runner,
      },
    ],
  });
  const list = async (path: string) => {
    const url = `http://127.0.0.1/?folder=${encodeURIComponent(path)}`;
    const res = await listFiles(
      new Request(url),
      { machine: "agent-3", pane: "w1:p1" },
      store,
      [machine],
    );
    return [res.status, [...(await res.json())].sort()];
  };
  expect(await list("~/")).toEqual([200, ["~/notes.txt", "~/sub/"]]);
  expect(await list("~/sub/")).toEqual([200, ["~/sub/deeper/"]]);
  expect(await list("$SUB/")).toEqual([200, ["$SUB/deeper/"]]);
  expect(await list("$HOME/sub/")).toEqual([200, ["$HOME/sub/deeper/"]]);
  // An unset variable must not list the root.
  expect(await list("$UNSET/")).toEqual([200, []]);
  expect(await list("$")).toEqual([200, ["$HOME/", "$NOTES", "$SUB/"]]);
});

test("GET /api/folders/<machine> lists 5 levels of folders under the home folder, without hidden ones, node_modules, and target", async () => {
  const home = join(dir, "home");
  for (const folder of [
    "a/b/c/d/e/f",
    "a/node_modules/x",
    "a/target/debug",
    ".config/herdr",
    "my folder",
  ])
    await mkdir(join(home, folder), { recursive: true });
  await writeFile(join(home, "a/file.txt"), "");
  // Stands in for SSH to a machine whose home folder is `home`.
  const machine: Target = {
    id: "m2",
    label: "agent-2",
    ssh: ["env", `HOME=${home}`],
  };
  const res = await listFolders(new Request("http://127.0.0.1/"), "agent-2", [
    machine,
  ]);
  const { home: answered, folders } = (await res.json()) as {
    home: string;
    folders: string[];
  };
  expect(answered).toBe(home);
  expect(folders.sort()).toEqual([
    "~/a/",
    "~/a/b/",
    "~/a/b/c/",
    "~/a/b/c/d/",
    "~/a/b/c/d/e/",
    "~/my folder/",
  ]);
  const missing = await listFolders(
    new Request("http://127.0.0.1/"),
    "nowhere",
    [machine],
  );
  expect(missing.status).toBe(404);
});
