// The Routines pages over the machine's real side (ROUTINES.org, step 4), in
// headless Chrome: a test dashboard reads a scratch repo of routines with
// `ama routine list --json` (machineRoutines in src/server/routines.ts), and
// the page's pause, run, trial switch, correction, undo, the routine
// editor's start of a routine with a trigger, talk to the keeper, "allow
// for this routine", the mark of an unknown action, and apply of a script
// change run `ama routine` there.
//
// The repo ($AMA_ROUTINES_DIR) holds one made-up routine, errand, whose
// trigger script finds nothing, and whose runs are fake agents outside the
// sandbox. It is on, on trial, and one tick has checked it. This process points HOME,
// AMA_CONFIG, and AMA_ROUTINES_DIR at the session's folder, so the
// dashboard's machine commands read nothing of Robert's.
//
// A second session stands in for another machine, yonder, as in
// test/keys-machines.ts: its "SSH" is `env` with folders of its own, so
// the last test moves errand there through the dashboard.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { createRoutine } from "../src/runner/routines/files.ts";
import { SELF } from "../src/runner/units.ts";
import type { Target } from "../src/server/machine.ts";
import type { RoutinesJson } from "../src/server/routines.ts";
import {
  js,
  keysOf,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
const yonder = fakeSession("keys-yonder");
/** Yonder's config, which names a bot for messages only once a test adds it. */
const yonderConfig = join(yonder.dir, "config.yaml");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

const LEDGER = ".routines:not(.routines-log):not(.routine-open)";
const LOG = ".routines-log";
const OPENED = ".routine-open";

/** Runs `ama routine …` in the session, as Robert does on the machine. */
async function routine(...args: string[]): Promise<void> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !["AMA_AGENT", "AMA_SESSION", "AMA_WORKSPACE"].includes(key),
    ),
  );
  const child = Bun.spawn(
    [...SELF, "routine", ...args, "--session", session.name],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [err, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`ama routine ${args.join(" ")}: ${err}`);
}

/** The routine `name` as the server read it last. */
const routineView = async (name = "errand") =>
  (
    (await (await fetch(new URL("api/routines", base))).json()) as RoutinesJson
  ).routines.find((r) => r.name === name);

beforeAll(async () => {
  await session.start();
  const repo = join(session.dir, "routines");
  const config = join(session.dir, "machine-config.yaml");
  await writeFile(
    config,
    // The keeper runs on the profile claude, which runs the fake harness here.
    `profiles:\n${["routine-fake", "claude"].map((p) => `  ${p}:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`).join("")}`,
  );
  Object.assign(process.env, {
    HOME: session.dir,
    AMA_CONFIG: config,
    AMA_ROUTINES_DIR: repo,
  });
  const folder = await createRoutine(repo, "errand", process.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nDo the errand.\n",
  );
  await writeFile(join(folder, "trigger"), "#!/bin/sh\n");
  await chmod(join(folder, "trigger"), 0o755);
  await routine("resume", "errand");
  // Only Claude Code keeps a sandbox (P19), so errand runs outside it.
  await appendFile(join(repo, "SANDBOX.yaml"), "errand:\n  sandbox: off\n");
  await routine("commit", "errand", "--sandbox");
  await routine("tick");
  // Yonder can run errand, but for a bot: a test session never reaches
  // Telegram, so the bot that a test adds has a stand-in token.
  await writeFile(
    yonderConfig,
    `profiles:\n  routine-fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`,
  );
  const yonderBin = join(yonder.dir, "bin");
  await mkdir(yonderBin);
  await writeFile(
    join(yonderBin, "ama"),
    `#!/bin/sh\nexec ${SELF.map((w) => JSON.stringify(w)).join(" ")} "$@"\n`,
  );
  await chmod(join(yonderBin, "ama"), 0o755);
  await mkdir(join(yonder.dir, "ama-run"));
  await writeFile(
    join(yonder.dir, "ama-run", "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
  const yonderTarget: Target = {
    id: "yonder",
    label: "yonder",
    session: yonder.name,
    ssh: [
      "env",
      `HOME=${yonder.dir}`,
      `AMA_STATE_DIR=${join(yonder.dir, "ama-state")}`,
      `AMA_RUNTIME_DIR=${join(yonder.dir, "ama-run")}`,
      `AMA_CONFIG=${yonderConfig}`,
      `AMA_ROUTINES_DIR=${join(yonder.dir, "routines")}`,
      `PATH=${yonderBin}:${process.env.PATH ?? ""}`,
    ],
  };
  dashboard = await startTestDashboard(session, 0, [yonderTarget]);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
  await yonder.stop();
}, 30_000);

test("the Ledger and the log book show the machine's routine, and pause, run, and the trial work from the page", async () => {
  await load(base);
  await until(`document.querySelector(".overview")`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routines-open");
  await press("RET");
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
  expect(await keysOf(`${LEDGER} #rows .routine`)).toEqual(["local/errand"]);
  expect(await text(`${LEDGER} #rows .routine .state`)).toBe("on");
  expect(await text(`${LEDGER} #rows .routine .trial`)).toBe("trial");

  // Under the heading of No workspace, errand is the second row.
  expect(await keysOf(`${LEDGER} #rows > [data-key]`)).toEqual([
    "workspace No workspace",
    "local/errand",
  ]);
  // The log book shows every routine: errand's turn-on and its quiet check.
  await press("n n");
  await until(
    `document.querySelector("${LOG} #scope")?.textContent === "all routines"`,
  );
  await until(
    `document.querySelector("${LOG} #rows")?.textContent.includes("Turned errand on, on trial.")`,
  );
  expect(await text(`${LOG} #rows`)).toContain("1 check");

  // P pauses it for an hour on the machine.
  await press("P");
  await until(`document.getElementById("palette").open`);
  await press("RET");
  await until(
    `document.querySelector("${LEDGER} #rows .routine .state")?.textContent === "paused"`,
  );
  expect((await routineView())?.record?.paused?.until).toBeGreaterThan(
    Date.now(),
  );
  await until(
    `document.querySelector("${LOG} #rows")?.textContent.includes("Paused until")`,
  );

  // r runs it now, past the pause: a run's agent starts, which the
  // overview hides.
  await press("r");
  await until(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines[0]?.record?.openRun === 1)`,
  );
  expect((await routineView())?.runs.map((r) => r.agent)).toEqual([
    "errand-r1",
  ]);

  // RET opens it, and t t takes it off trial on the machine.
  await press("RET");
  const trial = `document.querySelector('${OPENED} [data-key="setup trial"] .v')?.firstChild.textContent`;
  await until(`${trial}?.startsWith("on")`);
  await press("t t");
  await until(`${trial}?.startsWith("off")`);
  expect((await routineView())?.record?.trial).toBeNull();

  await load(base);
  await until(`document.querySelector(".overview")`);
  await until(
    `fetch("/api/agents").then((r) => r.json()).then((v) => v.groups.flatMap((g) => g.agents).some((a) => a.agentId === "errand-r1"))`,
  );
  const shown = await js<string[]>(
    `[...document.querySelectorAll(".overview #rows tr.agent")].map((tr) => tr.dataset.key)`,
  );
  expect(shown.some((k) => k?.includes("errand-r1"))).toBe(false);
});

const AMA = `${process.execPath} ${new URL("../src/main.ts", import.meta.url).pathname}`;

/** Ends errand's run `n` with the verdict done after `script`, and ticks until ama closed and committed it. */
async function finish(n: number, script = ""): Promise<void> {
  const id = `errand-r${n}`;
  await session.ama([
    "agent",
    "prompt",
    id,
    `${script}\nrun ${AMA} routine done done errand did it`,
  ]);
  await session.ama(["agent", "wait", id, "--timeout", "30"]);
  await routine("tick");
  await waitFor(
    async () => JSON.parse(await session.ama(["agent", "get", id])).closed,
    `${id} closes`,
  );
  await routine("tick");
  // A GET reads the routines anew, and sends them to the page.
  await fetch(new URL("api/routines", base));
}

/** Waits up to 30 s for an expression in the page, as a keeper's start takes a while. */
const slowly = (expression: string) =>
  waitFor(() => js<boolean>(expression), expression, 30_000);

test("a correction from the page reopens the run, u undoes what it learned, and the routine editor's start with a trigger opens the new keeper", async () => {
  await routine("resume", "errand");
  await finish(1);
  expect((await routineView())?.record?.openRun).toBeNull();

  // w on the run's result sends the correction to the run, which opens again.
  await load(new URL("routines/log", base).href);
  const wrong = `${LOG} #rows [data-act='wrong-result']`;
  await until(`document.querySelector("${wrong}")`);
  await js(`document.querySelector("${wrong}").closest(".entry").click()`);
  await press("w");
  await until(`document.getElementById("palette").open`);
  await type("Tidy the desk too");
  await press("RET");
  // The record opens the run before its agent resumes and gets the line,
  // so the page's word after the machine's answer is the sign.
  await slowly(
    `document.getElementById("echo").textContent.includes("Sent the correction of run 1")`,
  );
  expect((await routineView())?.record?.openRun).toBe(1);

  // What the corrected run writes into memory.md is "Learned", and u undoes it.
  await finish(1, "run echo 'tidy the desk' >> memory.md");
  expect((await routineView())?.memory).toBe("tidy the desk\n");
  const learned = `${LOG} #rows .entry.k-change`;
  await slowly(
    `document.querySelector("${learned}")?.textContent.includes("Learned")`,
  );
  await js(`document.querySelector("${learned}").click()`);
  // The run's commit carries no diff: TAB fetches it from the machine's
  // ama routine show --commit.
  await press("TAB");
  await slowly(
    `document.querySelector("${learned} .diff")?.textContent.includes("+tidy the desk")`,
  );
  await press("u");
  await until(`document.querySelector("dialog:has(#confirm-question)").open`);
  await press("y");
  await slowly(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines.find((v) => v.name === "errand")?.memory === "")`,
  );

  // Start routine makes chores with a trigger in the routine editor, and
  // opens its keeper's conversation.
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  const editor = ".window.active .routine-editor";
  await until(
    `location.pathname === "/routines/new" && document.activeElement?.closest("${editor} .task-editor")`,
  );
  await type("Do the chores.");
  await js(`(() => {
    const name = document.querySelector('${editor} [data-field="name"]');
    name.focus();
    name.value = "chores";
    name.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await js(
    `document.querySelector('${editor} [data-act="want-trigger"][data-arg="1"]').click()`,
  );
  await js(
    `document.querySelector('${editor} [data-act="hint"][data-arg="mail"]').click()`,
  );
  expect(await text(`${editor} [data-out="commit-label"]`)).toBe(
    "Start & open keeper",
  );
  await press("C-c C-c");
  await slowly(`location.pathname.endsWith("/chores-keeper")`);
  expect((await routineView("chores"))?.folder).toBe(
    join(process.env.AMA_ROUTINES_DIR ?? "", "chores"),
  );

  // Talking to the closed keeper from the opened routine resumes it.
  await session.ama(["agent", "close", "chores-keeper"]);
  await load(new URL("routines/local/chores", base).href);
  await until(`document.querySelector("${OPENED} #title")`);
  await press("K");
  await slowly(`location.pathname.endsWith("/chores-keeper")`);
  expect(
    JSON.parse(await session.ama(["agent", "get", "chores-keeper"])).closed,
  ).toBeNull();

  // Once the keeper committed chores with its limits, P on the opened
  // routine turns it on, on trial, on the machine.
  const chores = join(process.env.AMA_ROUTINES_DIR ?? "", "chores");
  await writeFile(
    join(chores, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nDo the chores.\n",
  );
  await routine("commit", "chores", "-m", "Chores with limits");
  await load(new URL("routines/local/chores", base).href);
  await slowly(
    `document.querySelector("${OPENED} #pause")?.textContent.includes("turn on")`,
  );
  await press("P");
  await slowly(
    // Its keeper is open, but its work is committed: no run waits for it.
    `document.querySelector("#echo")?.textContent.includes("Turned chores on, on trial") && !document.querySelector("#echo")?.textContent.includes("no run starts")`,
  );
  expect((await routineView("chores"))?.record?.trial).not.toBeNull();
  await until(
    `document.querySelector("${OPENED} #pause")?.textContent.includes("pause")`,
  );
}, 180_000);

/** Whether errand's view, read anew, passes `check`. */
const errand = (check: string) =>
  `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines.find((v) => v.name === "errand")).then((v) => ${check})`;

test("allow for this routine, a mark of an unknown action, and apply of a script change run on the machine", async () => {
  // Run 2 asks for a permission, which "allow for this routine" answers
  // and writes into may.run.
  await routine("run", "errand");
  await waitFor(
    async () => (await routineView())?.record?.openRun === 2,
    "run 2 opens",
  );
  await session.ama(["agent", "prompt", "errand-r2", "ask permission"]);
  await load(new URL("agents/local/errand-r2", base).href);
  const allow = ".conversation #run-verdict [data-allow]";
  await slowly(`!!document.querySelector("${allow}")`);
  await js(`document.querySelector("${allow}").click()`);
  // A confirm shows the rule that goes into may.run first.
  await until(`document.querySelector("dialog:has(#confirm-question)").open`);
  expect(await text("dialog:has(#confirm-question) [data-title]")).toBe(
    "make test",
  );
  await press("y");
  await slowly(errand(`v.settings.may.run.includes("make test")`));
  await waitFor(
    async () =>
      JSON.parse(await session.ama(["agent", "get", "errand-r2"])).requests
        .length === 0,
    "the question's answer",
  );

  // The run asks for a script change, and its outside action loses its
  // result: the once command dies after the intent.
  const trigger = join(session.dir, "new-trigger");
  await finish(
    2,
    [
      `run printf '#!/bin/sh\\necho new\\n' > ${trigger}`,
      `run ${AMA} routine change trigger ${trigger} --reason 'Say new'`,
      `run ${AMA} routine once mail-1 -- sh -c 'kill -9 $PPID'`,
    ].join("\n"),
  );
  const view = await routineView();
  expect(view?.unknown.map((a) => [a.key, a.run])).toEqual([["mail-1", 2]]);
  expect(view?.changes.map((c) => c.state)).toEqual(["asks"]);

  // The log book asks whether mail-1 happened.
  await load(new URL("routines/log#routine=local/errand", base).href);
  const unknown = `${LOG} #rows .entry.k-unknown`;
  await until(`document.querySelector('${unknown} [data-answer="1"]')`);
  await js(`document.querySelector('${unknown} [data-answer="1"]').click()`);
  await slowly(errand(`v.unknown.length === 0`));
  await until(`!document.querySelector("${unknown} .segs")`);

  // apply waits for the end of an open run, and says so.
  await routine("run", "errand");
  await waitFor(
    async () => (await routineView())?.record?.openRun === 3,
    "run 3 opens",
  );
  await load(new URL("routines/local/errand", base).href);
  const change = `${OPENED} [data-change] [data-act="apply"]`;
  await until(`document.querySelector('${change}')`);
  await js(`document.querySelector('${change}').click()`);
  await slowly(
    `document.querySelector("#echo")?.textContent.includes("run 3 of errand is open")`,
  );
  await finish(3);
  await until(`document.querySelector('${change}')`);
  await js(`document.querySelector('${change}').click()`);
  await slowly(`!document.querySelector("${OPENED} [data-change]")`);
  expect((await routineView())?.changes.map((c) => c.state)).toEqual([
    "applied",
  ]);
  const repo = process.env.AMA_ROUTINES_DIR ?? "";
  expect(await Bun.$`git -C ${repo} show HEAD:errand/trigger`.text()).toBe(
    "#!/bin/sh\necho new\n",
  );
}, 240_000);

// After the tests of errand, since it renames errand.
test("a rename from the page moves the routine on the machine, and its runs from before still open", async () => {
  await load(new URL("routines/local/errand", base).href);
  await until(
    `document.querySelector("${OPENED} #title")?.textContent === "errand"`,
  );
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-rename");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Rename errand to:"`,
  );
  await type("errands");
  await press("RET");
  await slowly(`location.pathname === "/routines/local/errands"`);
  const view = await routineView("errands");
  expect(view?.record?.formerNames?.map((f) => f.name)).toEqual(["errand"]);
  expect(view?.runs.map((r) => r.agent)).toContain("errand-r1");
  expect(await routineView()).toBeUndefined();
  const repo = process.env.AMA_ROUTINES_DIR ?? "";
  expect(await Bun.$`git -C ${repo} ls-tree --name-only HEAD`.text()).toContain(
    "errands\n",
  );

  // The log book's "open run" of a run from before the rename opens its
  // agent, which keeps the old name.
  await load(new URL("routines/log#routine=local/errands", base).href);
  const ran = `${LOG} #rows .entry.k-run [data-act='open-run']`;
  await until(`document.querySelector("${ran}")`);
  await js(`document.querySelector("${ran}").click()`);
  await until(`/\\/errand-r\\d+$/.test(location.pathname)`);

  // The old address says where the routine went.
  await load(new URL("routines/local/errand", base).href);
  await until(
    `document.querySelector("${OPENED}")?.textContent.includes("errand is now errands")`,
  );
});

// Last, since it moves errands to yonder.
test("move asks for the machine and a yes, shows yonder's refusal, and then moves the routine there", async () => {
  const echoes = (part: string) =>
    slowly(
      `document.getElementById("echo").textContent.includes(${JSON.stringify(part)})`,
    );
  /** Moves errands to yonder from its page, through the palette and the confirm. */
  async function move(): Promise<void> {
    await load(new URL("routines/local/errands", base).href);
    await until(
      `document.querySelector("${OPENED} #title")?.textContent === "errands"`,
    );
    await press("M-x");
    await until(`document.getElementById("palette").open`);
    await type("routine-move");
    await press("RET");
    await until(
      `document.getElementById("palette-input").placeholder === "Move errands from local to"`,
    );
    await type("yonder");
    await press("RET");
    // Then the yes, with what moves and what stays.
    await until(
      `document.getElementById("palette-input").placeholder === "Move errands to yonder?"`,
    );
    const yes = await js<string>(
      `document.querySelector("#palette-list li[aria-selected=true]").textContent`,
    );
    expect(yes).toContain("Move errands to yonder");
    expect(yes).toContain("The conversations of its past runs stay on local");
    await press("RET");
  }

  // Yonder has no bot yet, so it refuses, and errands stays here.
  await move();
  await echoes("yonder refused errands, which stays on local");
  expect(await text("#echo")).toContain("no way to send a message");
  expect(await js<string>("location.pathname")).toBe("/routines/local/errands");
  expect((await routineView("errands"))?.machine).toBe("local");

  const token = join(yonder.dir, "bot-token");
  await writeFile(token, "1:stand-in\n");
  await appendFile(
    yonderConfig,
    `routines:\n  telegram:\n    token-file: ${token}\n    chat: 1\n`,
  );
  // Yonder runs the trigger script once, and an earlier test made it print
  // what is no event.
  await move();
  await echoes("errands's trigger script fails on this machine: not-json");
  const repo = process.env.AMA_ROUTINES_DIR ?? "";
  await writeFile(join(repo, "errands", "trigger"), "#!/bin/sh\n");
  await routine("commit", "errands");
  await move();
  await slowly(`location.pathname === "/routines/yonder/errands"`);
  await until(
    `document.querySelector("${OPENED} #title")?.textContent === "errands"`,
  );
  const moved = await routineView("errands");
  expect(moved?.machine).toBe("yonder");
  expect(moved?.record?.formerNames?.at(-1)?.machine).toBe("local");
  expect(
    await Bun.$`git -C ${join(yonder.dir, "routines")} ls-tree --name-only HEAD`.text(),
  ).toContain("errands\n");

  // The old address says where the routine went.
  await load(new URL("routines/local/errands", base).href);
  await until(
    `document.querySelector("${OPENED}")?.textContent.includes("errands is now on yonder")`,
  );

  // Moving back from the routine editor's machine menu: picks local, shows the
  // move note, shows local's refusal in the footer while keeping the draft,
  // and once local has a bot and quota snapshot, C-c C-c moves the routine back.
  await load(new URL("routines/yonder/errands/edit", base).href);
  await until(
    `document.querySelector('.window.active .routine-editor [data-field="machine"]')?.value === "yonder"`,
  );
  await js(
    `document.querySelector('.window.active .routine-editor [data-field="machine"]').click()`,
  );
  await until(`document.querySelector(".menu:popover-open .menu-item")`);
  await js(`(() => {
    const item = [...document.querySelectorAll(".menu:popover-open .menu-item")].find(
      (b) => b.querySelector(".label")?.childNodes[0]?.textContent?.trim() === "local",
    );
    if (!item) throw new Error("no local item in machine menu");
    item.click();
  })()`);
  await until(
    `document.querySelector('.window.active .routine-editor [data-out="move-note"]')?.textContent.includes("Moves errands from yonder to local")`,
  );
  await press("C-c C-c");
  await slowly(
    `document.querySelector('.window.active .routine-editor [data-out="footer-error"]')?.textContent.includes("local refused errands")`,
  );
  const localConfig = join(session.dir, "machine-config.yaml");
  await appendFile(
    localConfig,
    `routines:\n  telegram:\n    token-file: ${token}\n    chat: 1\n`,
  );
  await mkdir(join(session.dir, "ama-run"), { recursive: true });
  await writeFile(
    join(session.dir, "ama-run", "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
  await press("C-c C-c");
  await slowly(`location.pathname === "/routines/local/errands"`);
  await until(
    `document.querySelector("${OPENED} #title")?.textContent === "errands"`,
  );
  expect((await routineView("errands"))?.machine).toBe("local");
}, 120_000);
