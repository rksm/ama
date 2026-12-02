// The base of the live code (BRIEF.org, "Design of the live changes") with real units:
// a test service that runs nix/launcher.sh, with nix/rollback.sh as its
// ExecStopPost on Linux or through nix/launchd-serve.sh on macOS as
// nix/module.nix has it, a session of fake agents, and applies of commits in a
// scratch copy of this worktree. Run it with `just live`, in the dev shell: the
// gate needs just, tsc, and biome. Its name keeps it out of `just test`, since
// it needs systemd or launchd.
//
// The check's own are the session ama-test-<pid>-1, the state, runtime, and
// dashboard folders and the config file in a temp dir, a free port, the
// service ama-live-test-<pid>-1, and the units of the agents that it starts.
// It stops exactly these, also when it fails. For the live sync, a stand-in
// for ssh first on the PATH reaches the machine b: state and runtime folders
// of its own in the temp dir, without a dashboard service.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ApplyEntry, readLog } from "../src/live/apply.ts";
import {
  codeDir,
  git,
  movePointer,
  readPointer,
  tryRun,
} from "../src/live/code.ts";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import type { AgentRecord } from "../src/runner/record.ts";
import { killUnit, restartService, writePlist } from "../src/runner/units.ts";

const DARWIN = process.platform === "darwin";
const CHECKOUT = realpathSync(new URL("..", import.meta.url).pathname);
const BUN = process.execPath;
const root = realpathSync(await mkdtemp(join(tmpdir(), "ama-live-")));
// macOS limits Unix socket paths to 104 bytes, and $TMPDIR is 49 bytes long
// (BRIEF.org, "launchd and the Macs"), so keep the test's sockets under /tmp.
const runDir = DARWIN
  ? realpathSync(await mkdtemp(join("/tmp", "ama-live-run-")))
  : join(root, "run");
const repo = join(root, "repo");
const bin = join(root, "bin");
/** The stand-in for ssh, which the service finds first on its PATH. */
const sshBin = join(root, "ssh-bin");
const session = `ama-test-${process.pid}-1`;
const service = DARWIN
  ? `ama-live-test-${process.pid}-1`
  : `ama-live-test-${process.pid}-1.service`;
const guiTarget = `gui/${process.getuid?.()}/${service}`;
const port = freePort();
const url = `http://127.0.0.1:${port}`;
/** The agents that this check started, whose units it kills. */
const started: string[] = [];
/** The holder of the agent "old", which every apply keeps. */
let holderOfOld = 0;

// The caller's own agent variables would make a parent or pick a session.
const own = Object.entries(process.env).filter(
  ([key]) => !/^(AMA_|HERDR_|GIT_)/.test(key),
);
const env: Record<string, string> = {
  ...(Object.fromEntries(own) as Record<string, string>),
  AMA_STATE_DIR: join(root, "state"),
  AMA_RUNTIME_DIR: runDir,
  AMA_CONFIG: join(root, "config.yaml"),
  AMA_UNIT: service,
  AMA_URL: url,
  PATH: `${sshBin}:${process.env.PATH}`,
  // Robert's git config may sign commits or run hooks.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "live check",
  GIT_AUTHOR_EMAIL: "live@check",
  GIT_COMMITTER_NAME: "live check",
  GIT_COMMITTER_EMAIL: "live@check",
};

/** The machine b's own variables, which no service runs on. */
const machineB = {
  AMA_STATE_DIR: join(root, "b-state"),
  AMA_RUNTIME_DIR: join(runDir, "b"),
  AMA_UNIT: DARWIN
    ? `ama-live-test-${process.pid}-none`
    : `ama-live-test-${process.pid}-none.service`,
};

beforeAll(async () => {
  await copyWorktree(repo);
  await git(repo, ["init", "--quiet", "--initial-branch=main"], env);
  await git(repo, ["add", "--all"], env);
  await git(repo, ["commit", "--quiet", "-m", "The worktree under check"], env);

  // The launcher and rollback scripts as nix/package.nix installs them.
  await mkdir(bin);
  const launcher = await readFile(join(CHECKOUT, "nix", "launcher.sh"), "utf8");
  await writeFile(
    join(bin, "ama"),
    launcher.replaceAll("@bun@", BUN).replaceAll("@build@", join(bin, "build")),
  );
  // A compiled build, as the package's, since it runs no Bun commands.
  await runCommand(
    BUN,
    "build",
    join(CHECKOUT, "src", "main.ts"),
    "--compile",
    "--production",
    "--outfile",
    join(bin, "build"),
  );
  await copyFile(join(CHECKOUT, "nix", "rollback.sh"), join(bin, "rollback"));
  await copyFile(
    join(CHECKOUT, "nix", "launchd-serve.sh"),
    join(bin, "launchd-serve"),
  );
  await mkdir(sshBin);
  // It drops ssh's options and the host, and runs the command here as the
  // machine b, whose ama is the launcher.
  await writeFile(
    join(sshBin, "ssh"),
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case $1 in
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
export ${Object.entries(machineB)
      .map(([key, value]) => `${key}='${value}'`)
      .join(" ")} PATH='${bin}':"$PATH"
exec sh -c "$*"
`,
  );
  await chmod(join(sshBin, "ssh"), 0o755);
  for (const file of ["ama", "rollback", "launchd-serve"]) {
    await chmod(join(bin, file), 0o755);
  }
  await writeFile(env.AMA_CONFIG as string, "summaries:\n  provider: none\n");

  const serveArgs = [
    join(bin, "ama"),
    "serve",
    "--port",
    String(port),
    "--session",
    session,
    "--config",
    env.AMA_CONFIG as string,
    "--state-dir",
    join(root, "dashboard"),
  ];
  // The service as nix/module.nix has it, with a quicker restart.
  if (DARWIN) {
    const plist = join(root, "service.plist");
    await writePlist(plist, {
      Label: service,
      ProgramArguments: [join(bin, "launchd-serve"), ...serveArgs],
      EnvironmentVariables: {
        AMA_STATE_DIR: env.AMA_STATE_DIR as string,
        AMA_RUNTIME_DIR: env.AMA_RUNTIME_DIR as string,
        PATH: env.PATH as string,
        NODE_ENV: "production",
      },
      WorkingDirectory: root,
      RunAtLoad: true,
      KeepAlive: true,
      ThrottleInterval: 1,
      StandardOutPath: join(root, "service.log"),
      StandardErrorPath: join(root, "service.log"),
    });
    await runCommand(
      "launchctl",
      "bootstrap",
      `gui/${process.getuid?.()}`,
      plist,
    );
  } else {
    await runCommand(
      "systemd-run",
      "--user",
      "--collect",
      "--quiet",
      `--unit=${service}`,
      "-p",
      "Restart=on-failure",
      "-p",
      "RestartSec=200ms",
      "-p",
      "StartLimitIntervalSec=0",
      "-p",
      `ExecStopPost=${join(bin, "rollback")}`,
      ...["AMA_STATE_DIR", "AMA_RUNTIME_DIR", "PATH"].map(
        (key) => `--setenv=${key}=${env[key]}`,
      ),
      "--setenv=NODE_ENV=production",
      ...serveArgs,
    );
  }
  await waitFor(
    async () => (await serverCode()) === join(bin, "build"),
    "the server",
  );
  const workspace = Bun.spawn(
    [
      BUN,
      join(CHECKOUT, "src", "main.ts"),
      "workspace",
      "create",
      "--id",
      "w",
      "--name",
      "w",
      "--folder",
      root,
      "--session",
      session,
    ],
    { env, stdout: "ignore" },
  );
  if ((await workspace.exited) !== 0) throw new Error("no workspace");
  await startAgent("old");
  holderOfOld = (await record("old")).run?.holder?.pid as number;
}, 60_000);

afterAll(async () => {
  let stillLoaded = false;
  if (DARWIN) {
    await runCommand("launchctl", "bootout", guiTarget).catch(() => {});
    stillLoaded = true;
    for (let i = 0; i < 100; i++) {
      const check = await tryRun(["launchctl", "print", guiTarget], "/", env);
      if (check.code !== 0) {
        stillLoaded = false;
        break;
      }
      await Bun.sleep(50);
    }
  } else {
    await runCommand("systemctl", "--user", "stop", service).catch(() => {});
  }
  for (const id of started) {
    await killUnit(session, id, env).catch(() => {});
  }
  if (stillLoaded) {
    throw new Error(
      `launchd job ${guiTarget} did not unload; kept ${root} — run launchctl bootout ${guiTarget}`,
    );
  }
  await rm(root, { recursive: true, force: true });
  if (DARWIN) await rm(runDir, { recursive: true, force: true });
});

test("eval runs a module against the live object of the package's build", async () => {
  const file = join(root, "probe.ts");
  // The build cannot import a package from disk, so a module reaches its
  // state only through the live object.
  await writeFile(
    file,
    "export default (live) => ({ url: String(live.url), machine: live.store.state().targets[0].id });\n",
  );
  const out = await live(repo, "eval", "server", file);
  expect(out.code, out.text).toBe(0);
  expect(JSON.parse(out.text)).toEqual({ url: `${url}/`, machine: "local" });
  await writeFile(
    file,
    "export default () => { throw new Error('on purpose'); };\n",
  );
  const thrown = await live(repo, "eval", "server", file);
  expect(thrown.code).toBe(1);
  expect(thrown.text).toContain("on purpose");
  expect(await serverCode()).toBe(join(bin, "build"));
}, 60_000);

test("the first apply starts branch live from main and makes it live, and the server serves its pages", async () => {
  const base = await head(repo);
  const refused = await live(repo, "apply");
  expect(refused.code, refused.text).toBe(1);
  expect(refused.text).toContain("not of main");
  await git(repo, ["switch", "--quiet", "-c", "meta"], env);
  // A first apply that fails the gate must not create the live branch.
  await change(
    repo,
    "src/live/gate.ts",
    'export const typeError: number = "text";\n',
  );
  await commitAll(repo, "Break before live exists");
  const badFirst = await live(repo, "apply");
  expect(badFirst.code, badFirst.text).toBe(1);
  expect(badFirst.text).toContain(
    "no branch live yet; an apply that goes live starts it from main",
  );
  expect(
    (
      await tryRun(
        ["git", "rev-parse", "--verify", "refs/heads/live"],
        repo,
        env,
      )
    ).code,
  ).not.toBe(0);
  await git(repo, ["reset", "--quiet", "--hard", base], env);

  // The package's build runs this apply, which creates branch live from main.
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(0);
  expect(out.text).toContain(
    "no branch live yet; an apply that goes live starts it from main",
  );
  expect(out.text).toContain("started branch live from main");
  expect(await rev(repo, "live")).toBe(base);
  expect(readPointer(env, "current")).toBe(base);
  expect(readPointer(env, "last-good")).toBe(base);
  expect(await serverCode()).toBe(base);
  // The snapshot's pages build in production mode, with the linked modules.
  const page = await (await fetch(url)).text();
  const script = page.match(/<script[^>]* src="(\/[^"]+)"/)?.[1];
  expect(script).toBeDefined();
  const res = await fetch(`${url}${script}`);
  expect(res.ok).toBe(true);
  expect((await res.text()).length).toBeGreaterThan(1000);
  // The runner from the checkout took the new logic, on the same holder.
  const old = await record("old");
  expect(old.run?.version).toBe(base);
  expect(old.run?.holder?.pid).toBe(holderOfOld);
  expect(old.closed).toBeNull();
  // Nothing new: nothing restarts.
  expect((await live(repo, "apply")).text).toContain("is live already");
}, 600_000);

test("a good commit goes live, and the agents run on", async () => {
  const before = await record("old");
  await change(repo, "src/live/gate.ts", "\n// A good change.\n");
  const commit = await commitAll(repo, "A good change");
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(0);
  expect(await rev(repo, "live")).toBe(commit);
  expect(readPointer(env, "current")).toBe(commit);
  expect(readPointer(env, "last-good")).toBe(commit);
  expect(await serverCode()).toBe(commit);
  const after = await record("old");
  expect(after.closed).toBeNull();
  expect(after.run?.pid).toBe(before.run?.pid as number);
  // A runner that starts through the launcher runs the live commit.
  await startAgent("new", [join(bin, "ama")]);
  expect((await record("new")).run?.version).toBe(commit);
}, 600_000);

test("a commit that fails the gate changes nothing", async () => {
  const failures: [string, string, string][] = [
    [
      "src/live/gate.ts",
      'export const typeError: number = "text";\n',
      "just check",
    ],
    [
      "src/page/frame.html",
      '<script type="module" src="./missing.ts"></script>\n',
      "the build of the pages",
    ],
    [
      "src/live/merge.ts",
      'if (Date.now() > 0) throw new Error("a throw at load time");\n',
      "the load check",
    ],
    [
      "src/live/gate.test.ts",
      'test("fails", () => expect(1).toBe(2));\n',
      "the tests next to the changed files",
    ],
  ];
  const live0 = await rev(repo, "live");
  for (const [file, text, step] of failures) {
    await git(repo, ["reset", "--quiet", "--hard", "live"], env);
    await change(repo, file, text);
    await commitAll(repo, `Break ${step}`);
    const out = await live(repo, "apply");
    expect(out.code, out.text).toBe(1);
    expect(out.text).toContain(`${step} failed, so nothing changed`);
    expect(await rev(repo, "live")).toBe(live0);
    expect(readPointer(env, "current")).toBe(live0);
    expect(await serverCode()).toBe(live0);
  }
  const results = (await readLog(env))
    .slice(-4)
    .map((e) => [e.result, e.detail]);
  expect(results).toEqual(failures.map(([, , step]) => ["gate", step]));
}, 600_000);

let crashing = "";

test("a commit that fails its health check goes back to last-good", async () => {
  const good = await rev(repo, "live");
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
  // Past the load check, which ends at --help.
  await change(
    repo,
    "src/main.ts",
    'if (port > 0) throw new Error("a server that does not start");\n',
    "const dashboard = await startDashboard({",
  );
  crashing = await commitAll(repo, "Break the server's start");
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(1);
  expect(out.text).toContain("the health check failed");
  expect(await rev(repo, "live")).toBe(good);
  expect(readPointer(env, "current")).toBe(good);
  expect(readPointer(env, "last-good")).toBe(good);
  expect(await serverCode()).toBe(good);
  // The commit stays in the worktree.
  expect(await head(repo)).toBe(crashing);
  expect((await readLog(env)).at(-1)?.result).toBe("health");
}, 600_000);

test("two applies at once: the second waits, and rebases onto the first", async () => {
  const before = await rev(repo, "live");
  const worktrees = [join(root, "one"), join(root, "two")];
  for (const [i, dir] of worktrees.entries()) {
    await git(
      repo,
      ["worktree", "add", "--quiet", "-b", `w${i}`, dir, "live"],
      env,
    );
    await change(dir, `docs/live/note-${i}.org`, `A note of worker ${i}.\n`);
    await commitAll(dir, `Add note ${i}`);
  }
  const outs = await Promise.all(worktrees.map((dir) => live(dir, "apply")));
  for (const out of outs) expect(out.code, out.text).toBe(0);
  expect(outs.some((out) => out.text.includes("this one waits"))).toBe(true);
  const after = await rev(repo, "live");
  expect(
    await git(repo, ["rev-list", "--count", `${before}..${after}`], env),
  ).toBe("2\n");
  expect(readPointer(env, "current")).toBe(after);
  expect(await serverCode()).toBe(after);
  expect(
    await git(repo, ["show", `${after}:docs/live/note-0.org`], env),
  ).toContain("worker 0");
  expect(
    await git(repo, ["show", `${after}:docs/live/note-1.org`], env),
  ).toContain("worker 1");
}, 600_000);

test("a change of the runner's logic reloads each runner, which keeps its holder", async () => {
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
  const before = await record("new");
  // A file of the logic without tests of its own, so the gate stays short.
  await replace(
    repo,
    "src/runner/held.ts",
    "the holder sent no hello",
    "the holder sent no hello line",
  );
  const commit = await commitAll(repo, "Change a line of the runner's log");
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(0);
  expect(out.text).toContain("2 runners take the new logic");
  for (const id of ["old", "new"]) {
    const now = await record(id);
    expect(now.closed).toBeNull();
    expect(now.run?.version).toBe(commit);
  }
  const now = await record("new");
  expect(now.run?.holder?.pid).toBe(before.run?.holder?.pid as number);
  expect(now.run?.pid).not.toBe(before.run?.pid as number);
  expect((await record("old")).run?.holder?.pid).toBe(holderOfOld);
}, 600_000);

test("a runner whose new logic does not start makes the apply go back", async () => {
  const good = await rev(repo, "live");
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
  // An attach that fails, and tries to end the harness first, only in this
  // check's session, so that the gate's tests pass.
  await change(
    repo,
    "src/runner/fake.ts",
    `  if (attach && options.env.AMA_SESSION === "${session}") {\n    child.kill("SIGKILL");\n    await child.exited;\n    throw new Error("an attach that fails");\n  }\n`,
    "\n  /** The requests that wait",
  );
  await commitAll(repo, "Break the runner's attach");
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(1);
  expect(out.text).toContain("these runners did not take the new logic");
  expect(readPointer(env, "current")).toBe(good);
  for (const id of ["old", "new"]) {
    const now = await record(id);
    expect(now.closed).toBeNull();
    // The holder went back to the snapshot that ran before.
    expect(now.run?.version).toBe(good);
    expect(now.notes.at(-1)?.text).toContain("the new logic did not start");
  }
  expect((await record("old")).run?.holder?.pid).toBe(holderOfOld);
  // The harness lived on: it takes a prompt.
  const turns = (await record("old")).turns;
  await agent("prompt", "old", "hi");
  expect(JSON.parse(await agent("wait", "old")).turns).toBe(turns + 1);
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
}, 600_000);

test("after a kill, and after a commit that crashes at its start, the service runs last-good", async () => {
  const good = readPointer(env, "last-good") as string;
  const pid = await mainPid();
  expect(pid).not.toBe("");
  if (DARWIN) {
    // Kill the server child of the wrapper so launchd-serve sees SIGKILL and
    // runs rollback, matching Linux where SIGKILL hits the server itself.
    const childPid = await childOf(pid);
    if (childPid) {
      process.kill(childPid, "SIGKILL");
    } else {
      await runCommand("launchctl", "kill", "SIGKILL", guiTarget);
    }
  } else {
    await runCommand("systemctl", "--user", "kill", "--signal=KILL", service);
  }
  await waitFor(async () => {
    const now = await mainPid();
    return now !== "" && now !== pid && (await serverCode()) === good;
  }, "the server after a kill");
  // No apply runs: the crashing commit's snapshot becomes current by hand.
  await movePointer(env, "current", crashing);
  const err = await restartService(service, env);
  if (err) throw new Error(err);
  await waitFor(
    async () =>
      readPointer(env, "current") === good && (await serverCode()) === good,
    "the way back to last-good",
  );
}, 120_000);

test("undo reverts the last apply with a new commit and applies it", async () => {
  const last = (await readLog(env)).findLast(
    (e): e is ApplyEntry => e.kind !== "eval" && e.result === "live",
  );
  if (!last) throw new Error("no apply went live");
  await git(repo, ["reset", "--quiet", "--hard", last.from], env);
  const out = await live(repo, "undo");
  expect(out.code, out.text).toBe(0);
  const undone = await rev(repo, "live");
  expect(await rev(repo, `${undone}^`)).toBe(last.to);
  expect(await rev(repo, `${undone}^{tree}`)).toBe(
    await rev(repo, `${last.from}^{tree}`),
  );
  expect(await git(repo, ["log", "-1", "--format=%s", undone], env)).toContain(
    "Undo the apply of",
  );
  expect(readPointer(env, "current")).toBe(undone);
  expect((await readLog(env)).at(-1)).toMatchObject({
    kind: "undo",
    result: "live",
  });
}, 600_000);

test("status names the code of the server and of each runner, and the log each apply", async () => {
  const current = readPointer(env, "current") as string;
  const out = await live(repo, "status");
  expect(out.code, out.text).toBe(0);
  expect(out.text).toContain(`server    ${current.slice(0, 7)}\n`);
  // Each runner's logic took the live commit, and its holder keeps the
  // code that it started with: the checkout's, or the package's build.
  const now = current.slice(0, 7);
  expect(out.text).toContain(
    `${session}/old  ${now}  holder ${BUN}  (not live)`,
  );
  expect(out.text).toMatch(
    new RegExp(
      `${session}/new  ${now}  holder ${join(bin, "build")}  \\(not live\\)`,
    ),
  );
  const log = await live(repo, "log");
  expect(log.text.trim().split("\n")).toHaveLength((await readLog(env)).length);
  // The agents ran on through every restart.
  for (const id of ["old", "new"]) expect((await record(id)).closed).toBeNull();
  expect(await readdir(codeDir(env))).toContain("modules");
}, 60_000);

test("eval reaches the snapshot's own modules, and the log keeps each evaluation", async () => {
  const current = readPointer(env, "current") as string;
  const file = join(root, "probe.ts");
  await writeFile(
    file,
    `import { Store } from "${join(codeDir(env), current, "src", "server", "state.ts")}";
import { Store as Copy } from "${CHECKOUT}/src/server/state.ts";
export default (live) => ({ same: live.store instanceof Store, copy: live.store instanceof Copy });\n`,
  );
  const out = await live(repo, "eval", "server", file);
  expect(out.code, out.text).toBe(0);
  expect(JSON.parse(out.text)).toEqual({ same: true, copy: false });
  const log = await live(repo, "log");
  expect(log.text).toContain(
    `eval  server ${file}  ok: {"same":true,"copy":false}`,
  );
}, 60_000);

test("an apply of a merge commit on top of live keeps the merge commit intact, and undo reverts it", async () => {
  const before = await rev(repo, "live");
  const baseMain = await rev(repo, "main");
  // Simulate another machine's commit merged onto main and then merged into live.
  const remote = join(root, "remote-branch");
  await git(
    repo,
    ["worktree", "add", "--quiet", "-b", "other-machine", remote, baseMain],
    env,
  );
  await change(
    remote,
    "docs/live/other-machine.org",
    "From another machine.\n",
  );
  const otherCommit = await commitAll(remote, "From another machine");
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
  await git(
    repo,
    ["merge", "--no-ff", "--no-edit", "--quiet", otherCommit],
    env,
  );
  const mergeCommit = await head(repo);
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(0);
  expect(await rev(repo, "live")).toBe(mergeCommit);
  expect(
    (await git(repo, ["log", "-1", "--format=%P", "live"], env))
      .trim()
      .split(" "),
  ).toEqual([before, otherCommit]);
  expect(await serverCode()).toBe(mergeCommit);

  // Undo after applying a merge commit restores the tree before the merge.
  const undoneOut = await live(repo, "undo");
  expect(undoneOut.code, undoneOut.text).toBe(0);
  const undone = await rev(repo, "live");
  expect(await rev(repo, `${undone}^`)).toBe(mergeCommit);
  expect(await rev(repo, `${undone}^{tree}`)).toBe(
    await rev(repo, `${before}^{tree}`),
  );
  expect(await serverCode()).toBe(undone);
}, 600_000);

test("the live sync brings another machine to the live commit at each connect, --here keeps a commit here, and a take refuses a commit that lacks what runs", async () => {
  const onB = { ...env, ...machineB };
  const first = readPointer(env, "last-good") as string;
  await writeFile(
    env.AMA_CONFIG as string,
    `summaries:\n  provider: none\nmachines:\n  - {label: b, ssh: b, session: ${session}-b}\n`,
  );
  // The server follows the change of config.yaml, connects to b, and
  // pushes its live commit there.
  await waitFor(
    async () => readPointer(onB, "last-good") === first,
    "the live sync of the first commit",
    90_000,
  );
  expect(readPointer(onB, "current")).toBe(first);
  await waitFor(
    async () =>
      (await live(repo, "status")).text.includes(
        `machine b  ${first.slice(0, 7)} is live`,
      ),
    "the status of b",
  );

  // A commit applied with --here stays here.
  await git(repo, ["reset", "--quiet", "--hard", "live"], env);
  await change(repo, "src/live/gate.ts", "\n// Only here.\n");
  const here = await commitAll(repo, "Only here");
  const kept = await live(repo, "apply", "--here");
  expect(kept.code, kept.text).toBe(0);
  expect(readPointer(env, "here")).toBe(here);
  await waitFor(async () => {
    const state = (await (await fetch(`${url}/api/state`)).json()) as {
      targets: { id: string; status: string }[];
    };
    return state.targets.some((t) => t.id === "b" && t.status === "online");
  }, "b after the restart");
  await Bun.sleep(5000);
  expect(readPointer(onB, "last-good")).toBe(first);

  // The next apply goes everywhere again, with the commit before it.
  await change(repo, "src/live/gate.ts", "\n// Everywhere.\n");
  const everywhere = await commitAll(repo, "Everywhere");
  const out = await live(repo, "apply");
  expect(out.code, out.text).toBe(0);
  expect(readPointer(env, "here")).toBeNull();
  await waitFor(
    async () => readPointer(onB, "last-good") === everywhere,
    "the live sync of the next commit",
    90_000,
  );
  expect((await readLog(onB)).at(-1)).toMatchObject({
    kind: "take",
    from: first,
    to: everywhere,
    result: "live",
  });

  // A commit that b holds already changes nothing, and one that lacks what
  // b runs is refused.
  const behindB = Bun.spawn([join(bin, "ama"), "live", "take", here], {
    env: onB,
    stdout: "pipe",
  });
  expect(await behindB.exited).toBe(0);
  expect(await new Response(behindB.stdout).text()).toContain(
    `${everywhere.slice(0, 7)} is live, which holds ${here.slice(0, 7)}`,
  );
  await git(repo, ["reset", "--quiet", "--hard", first], env);
  await change(repo, "src/live/gate.ts", "\n// Elsewhere.\n");
  const elsewhere = await commitAll(repo, "Elsewhere");
  const bRepo = join(machineB.AMA_STATE_DIR, "code", "repo.git");
  await git(repo, ["push", "--quiet", bRepo, `${elsewhere}:refs/heads/x`], env);
  const refused = Bun.spawn([join(bin, "ama"), "live", "take", elsewhere], {
    env: onB,
    stderr: "pipe",
  });
  expect(await refused.exited).toBe(1);
  expect(await new Response(refused.stderr).text()).toContain(
    `this machine runs ${everywhere.slice(0, 7)}, which ${elsewhere.slice(0, 7)} lacks`,
  );
  expect(readPointer(onB, "last-good")).toBe(everywhere);
}, 600_000);

/** Copies the worktree's files that git tracks or would track, as they are now. */
async function copyWorktree(to: string) {
  const files = (
    await git(CHECKOUT, ["ls-files", "-co", "--exclude-standard", "-z"], env)
  )
    .split("\0")
    .filter(Boolean);
  for (const file of files) {
    if (!existsSync(join(CHECKOUT, file))) continue;
    await mkdir(dirname(join(to, file)), { recursive: true });
    await copyFile(join(CHECKOUT, file), join(to, file));
  }
}

/** Runs ama live through the launcher in `dir`, and returns its exit code and output. */
async function live(dir: string, ...args: string[]) {
  const child = Bun.spawn([join(bin, "ama"), "live", ...args], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, text: stdout + stderr };
}

/** Starts a fake agent with `ama`, by default the checkout's code. */
async function startAgent(
  id: string,
  ama = [BUN, join(CHECKOUT, "src", "main.ts")],
) {
  started.push(id);
  const profile = {
    harness: "fake",
    name: "fake",
    command: BUN,
    args: [FAKE_HARNESS],
    env: {},
  };
  const child = Bun.spawn(
    [
      ...ama,
      "agent",
      "start",
      "--id",
      id,
      "--profile",
      "-",
      "--folder",
      root,
      "--workspace",
      "w",
      "--session",
      session,
    ],
    {
      env,
      stdin: new TextEncoder().encode(JSON.stringify(profile)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if ((await child.exited) !== 0) {
    throw new Error(
      `the start of ${id} failed: ${await new Response(child.stderr).text()}`,
    );
  }
}

/** Runs `ama agent <command> <id> ...` of the checkout, and returns its output. */
async function agent(command: string, id: string, ...args: string[]) {
  const child = Bun.spawn(
    [
      BUN,
      join(CHECKOUT, "src", "main.ts"),
      "agent",
      command,
      id,
      ...args,
      "--session",
      session,
    ],
    { env, stdout: "pipe" },
  );
  return new Response(child.stdout).text();
}

async function record(id: string): Promise<AgentRecord> {
  const child = Bun.spawn(
    [
      BUN,
      join(CHECKOUT, "src", "main.ts"),
      "agent",
      "get",
      id,
      "--session",
      session,
    ],
    {
      env,
      stdout: "pipe",
    },
  );
  return JSON.parse(await new Response(child.stdout).text());
}

/** The code that the server names in /api/state, once it shows this machine online. */
async function serverCode(): Promise<string | null> {
  try {
    const state = (await (await fetch(`${url}/api/state`)).json()) as {
      code: string;
      targets: { id: string; status: string }[];
    };
    const local = state.targets.find((t) => t.id === "local");
    return local?.status === "online" ? state.code : null;
  } catch {
    return null;
  }
}

async function mainPid(): Promise<string> {
  if (DARWIN) {
    const child = Bun.spawn(["launchctl", "print", guiTarget], {
      env,
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(child.stdout).text();
    return /^\tpid = (\d+)$/m.exec(out)?.[1] ?? "";
  }
  const child = Bun.spawn(
    ["systemctl", "--user", "show", "-p", "MainPID", "--value", service],
    {
      stdout: "pipe",
    },
  );
  return (await new Response(child.stdout).text()).trim();
}

/** First direct child PID of `ppid`, or null. Used on macOS to signal the server under launchd-serve. */
async function childOf(ppid: string): Promise<number | null> {
  const res = await tryRun(["ps", "-ax", "-o", "pid=,ppid="], "/", env);
  if (res.code !== 0) return null;
  for (const line of res.stdout.split("\n")) {
    const [p, parent] = line.trim().split(/\s+/);
    if (parent === ppid && p) return Number(p);
  }
  return null;
}

/** Replaces text in a file. */
async function replace(dir: string, file: string, from: string, to: string) {
  const path = join(dir, file);
  const old = await readFile(path, "utf8");
  if (!old.includes(from)) throw new Error(`${file} has no ${from}`);
  await writeFile(path, old.replace(from, to));
}

/** Adds text to a file, at its end or before a line. */
async function change(
  dir: string,
  file: string,
  text: string,
  before?: string,
) {
  const path = join(dir, file);
  if (!before) {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, text);
    return;
  }
  const old = await readFile(path, "utf8");
  if (!old.includes(before)) throw new Error(`${file} has no line ${before}`);
  await writeFile(path, old.replace(before, `${text}${before}`));
}

async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, ["add", "--all"], env);
  await git(dir, ["commit", "--quiet", "-m", message], env);
  return head(dir);
}

const head = (dir: string) => rev(dir, "HEAD");

async function rev(dir: string, name: string): Promise<string> {
  return (await git(dir, ["rev-parse", name], env)).trim();
}

async function runCommand(...command: string[]): Promise<void> {
  const child = Bun.spawn(command, { env, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) {
    throw new Error(
      `${command.join(" ")}: ${await new Response(child.stderr).text()}`,
    );
  }
}

async function waitFor(
  check: () => Promise<boolean>,
  what: string,
  ms = 20_000,
) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function freePort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const { port } = probe;
  probe.stop(true);
  return port as number;
}
