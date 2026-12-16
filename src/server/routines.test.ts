import { afterEach, expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import {
  type RemovedRoutine,
  type RoutineFeedRow,
  type RoutineRow,
  type RoutineView,
  removedFeedKey,
  routineRowFromView,
} from "../view/routines.ts";
import type {
  RoutineStatsJson,
  RoutinesStatsJson,
} from "../view/stats-routines.ts";
import { fixtureRoutinesBackend } from "./fixtures/routines.ts";
import {
  CommandFailed,
  type MachineClient,
  type Target,
  Unreachable,
} from "./machine.ts";
import {
  machineRoutines,
  moveRoutine,
  Routines,
  type RoutinesJson,
} from "./routines.ts";
import type { Store } from "./state.ts";

const targets: Target[] = [
  { id: "local", label: "storm", session: "s", ssh: null },
  { id: "agent-1", label: "agent-1", session: "s", ssh: ["ssh", "agent-1"] },
];
const sent: RoutinesJson[] = [];
const store = {
  routinesChanged: (json: RoutinesJson) => sent.push(json),
} as unknown as Store;
let routines: Routines | undefined;
afterEach(() => routines?.stop());

const post = (path: string, body: object) =>
  new Request(`http://127.0.0.1/api/routines/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("GET names each routine's machine by its label, and an action reads them again", async () => {
  routines = new Routines(store, targets, fixtureRoutinesBackend());
  const res = await routines.respond(new Request("http://127.0.0.1/"));
  const json = (await res.json()) as RoutinesJson;
  expect(json.routines.length).toBe(10);
  expect(new Set(json.routines.map((r) => r.machine))).toEqual(
    new Set(["storm"]),
  );
  expect(sent.at(-1)?.routines.length).toBe(10);

  const params = { machine: "storm", name: "mail-filer", action: "trial" };
  const after = (await (
    await routines.act(post("storm/mail-filer/trial", { on: true }), params)
  ).json()) as RoutinesJson;
  const mail = after.routines.find((r) => r.name === "mail-filer");
  expect(mail?.record?.trial).not.toBeNull();
  expect(mail?.log.at(-1)).toMatchObject({ kind: "you", action: "trial-on" });
  // The pages heard the change.
  expect(sent.at(-1)).toEqual(after);
});

test("an action reads only its machine again, so a machine that hangs does not hold up its answer", async () => {
  const fixture = fixtureRoutinesBackend();
  let hang = false;
  const backend = {
    ...fixture,
    list: (target: Target) =>
      target.id !== "agent-1"
        ? fixture.list(target)
        : hang
          ? new Promise<never>(() => {})
          : Promise.resolve({
              routines: [{ name: "far" } as RoutineView],
              removed: [],
            }),
  };
  routines = new Routines(store, targets, backend);
  await routines.load();
  hang = true;
  const params = { machine: "storm", name: "mail-filer", action: "run" };
  const res = await routines.act(post("storm/mail-filer/run", {}), params);
  const json = (await res.json()) as RoutinesJson;
  // agent-1 hangs, and keeps the routine of its last read.
  expect(json.routines.length).toBe(11);
  expect(json.routines.find((r) => r.name === "far")?.machine).toBe("agent-1");
  expect(
    json.routines.find((r) => r.name === "mail-filer")?.log.at(-1),
  ).toMatchObject({ kind: "you", action: "run" });
});

test("an older read that ends last does not replace a newer one", async () => {
  const reads: ((names: string[]) => void)[] = [];
  const backend = {
    ...fixtureRoutinesBackend(),
    list: (target: Target) =>
      target.id === "local"
        ? new Promise<string[]>((resolve) => reads.push(resolve)).then(
            (names) => ({
              routines: names.map((name) => ({ name }) as RoutineView),
              removed: [],
            }),
          )
        : Promise.resolve({ routines: [], removed: [] }),
  };
  routines = new Routines(store, targets, backend);
  const newer = routines.load();
  reads[1]?.(["newer"]);
  await newer;
  reads[0]?.(["older"]);
  await Bun.sleep(0);
  expect(routines.change().routines.routines.map((r) => r.name)).toEqual([
    "newer",
  ]);
});

test("the stats wait a short time for each machine, a late read keeps its rows, and a request joins the read that runs", async () => {
  // agent-1's reads end only when the test says so.
  const reads: ((names: string[]) => void)[] = [];
  const backend = {
    ...fixtureRoutinesBackend(),
    stats: (target: Target) =>
      target.id === "local"
        ? Promise.resolve([{ name: "near" } as RoutineStatsJson])
        : new Promise<string[]>((resolve) => reads.push(resolve)).then(
            (names) => names.map((name) => ({ name }) as RoutineStatsJson),
          ),
  };
  routines = new Routines(store, targets, backend);
  const ask = async () =>
    (await (
      await routines?.respondStats(new Request("http://127.0.0.1/"), 20)
    )?.json()) as RoutinesStatsJson;
  const names = (json: RoutinesStatsJson) =>
    json.routines.map((r) => `${r.machine}/${r.name}`);

  const first = await ask();
  expect(names(first)).toEqual(["storm/near"]);
  expect(first.errors).toEqual([
    { machine: "agent-1", error: "still reading; a reload shows what it read" },
  ]);
  // The second request joins the read that runs, and gets its rows.
  const second = ask();
  reads[0]?.(["late"]);
  expect(names(await second)).toEqual(["storm/near", "agent-1/late"]);
  expect(reads).toHaveLength(1);
  // The next request reads again, and keeps the rows of the read before.
  const third = await ask();
  expect(reads).toHaveLength(2);
  expect(names(third)).toEqual(["storm/near", "agent-1/late"]);
});

test("an action checks the machine, the routine, the action, and its body", async () => {
  routines = new Routines(store, targets, fixtureRoutinesBackend());
  await routines.load();
  const status = async (path: string, body: object) => {
    const [machine = "", name = "", action = ""] = path.split("/");
    return (await routines?.act(post(path, body), { machine, name, action }))
      ?.status;
  };
  expect(await status("tuxedo/mail-filer/run", {})).toBe(404);
  expect(await status("storm/no-such/run", {})).toBe(404);
  expect(await status("storm/mail-filer/delete", {})).toBe(404);
  expect(await status("storm/mail-filer/trial", { on: "yes" })).toBe(400);
  expect(await status("storm/mail-filer/pause", { until: "soon" })).toBe(400);
  expect(await status("storm/mail-filer/silent", { until: "soon" })).toBe(400);
  expect(await status("storm/mail-filer/silent", { until: null })).toBe(200);
  // JSON reads 1e999 as Infinity, which is no time.
  const infinite = new Request("http://127.0.0.1/", {
    method: "POST",
    body: '{"until": 1e999}',
  });
  const params = { machine: "storm", name: "mail-filer", action: "read" };
  expect((await routines.act(infinite, params)).status).toBe(400);
  // The off routine has no record, so the machine refuses it.
  expect(await status("storm/photo-sorter/run", {})).toBe(502);
  expect(await status("storm/mail-filer/run", {})).toBe(200);
});

test("GET event answers one event's line, which the list leaves out, and checks the routine and the ID", async () => {
  routines = new Routines(store, targets, fixtureRoutinesBackend());
  await routines.load();
  const get = async (name: string, id: string | null) => {
    const query = id === null ? "" : `?id=${encodeURIComponent(id)}`;
    const res = await routines?.event(
      new Request(`http://127.0.0.1/api/routines/storm/${name}/event${query}`),
      { machine: "storm", name },
    );
    return { status: res?.status, json: await res?.json() };
  };
  // One that waits, and one that the gate dropped.
  expect((await get("mail-filer", "msg-8820")).json.line.from).toBe(
    "vertrag@versicherung.example",
  );
  expect((await get("mail-filer", "msg-8807")).json.line.title).toBe(
    "Ihre Bestellung wurde versandt",
  );
  expect((await get("mail-filer", "msg-0")).status).toBe(502);
  expect((await get("mail-filer", null)).status).toBe(400);
  expect((await get("mail-filer", "a\nb")).status).toBe(400);
  expect((await get("no-such", "msg-8807")).status).toBe(404);
});

test("GET diff answers a commit's diff in a routine's folder, and checks the routine and the commit", async () => {
  routines = new Routines(store, targets, fixtureRoutinesBackend());
  await routines.load();
  const get = async (name: string, commit: string | null) => {
    const query =
      commit === null ? "" : `?commit=${encodeURIComponent(commit)}`;
    const res = await routines?.diff(
      new Request(`http://127.0.0.1/api/routines/storm/${name}/diff${query}`),
      { machine: "storm", name },
    );
    return { status: res?.status, json: await res?.json() };
  };
  // A run's change, whose diff the entry does not carry.
  expect((await get("mail-filer", "9e0f2a1")).json.diff).toContain(
    "+++ b/memory.md\n",
  );
  const unknown = await get("mail-filer", "deadbee");
  expect(unknown.status).toBe(502);
  expect(unknown.json.error).toContain("no commit deadbee");
  for (const bad of [null, "", "--all", "HEAD", "9e0f2a", "9E0F2A1"])
    expect((await get("mail-filer", bad)).status).toBe(400);
  expect((await get("no-such", "9e0f2a1")).status).toBe(404);
});

test("start, keeper, correct, undo, answer, allow, disallow, and mark check their bodies, and reach the backend", async () => {
  const backend = fixtureRoutinesBackend();
  routines = new Routines(store, targets, backend);
  await routines.load();
  const act = (path: string, body: object) => {
    const [machine = "", name = "", action = ""] = path.split("/");
    return (routines as Routines).act(post(path, body), {
      machine,
      name,
      action,
    });
  };
  const status = async (path: string, body: object) =>
    (await act(path, body)).status;

  // A start takes a new name that createRoutine accepts, and answers the keeper.
  expect(await status("storm/Mail_Filer/start", { sandbox: true })).toBe(400);
  expect(await status("storm/mail-filer/start", { sandbox: true })).toBe(409);
  expect(await status("storm/tax-papers/start", {})).toBe(400);
  const started = (await (
    await act("storm/tax-papers/start", { sandbox: false })
  ).json()) as RoutinesJson & { keeper: string };
  expect(started.keeper).toBe("tax-papers-keeper");
  expect(started.routines.some((r) => r.name === "tax-papers")).toBe(true);
  // With a schedule, ama makes the routine from its task, without a keeper.
  const brief = { sandbox: true, schedule: "1d", task: "Sum up Hacker News." };
  for (const bad of [
    { ...brief, task: null },
    { ...brief, schedule: 5 },
    { ...brief, domains: ["*.ycombinator.com"] },
    { ...brief, domains: ["x.org"], sandbox: false },
    { ...brief, model: "son net" },
    { ...brief, late: "2 h" },
    { ...brief, trial: "no" },
    { ...brief, limits: { "runs-per-day": 0 } },
    { ...brief, limits: { "runs-per-day": null } },
    { ...brief, limits: { "runs-a-day": 24 } },
    { ...brief, workspace: "No workspace" },
    { ...brief, workspace: 5 },
    { sandbox: true, by: "2026-12-12 18:00" },
  ])
    expect(await status("storm/hn-brief/start", bad)).toBe(400);
  const made = (await (
    await act("storm/hn-brief/start", {
      ...brief,
      domains: ["news.ycombinator.com"],
      trial: false,
      profile: null,
      model: "haiku",
      limits: { "runs-per-day": 24, "dollars-per-week": 20 },
      workspace: " news ",
    })
  ).json()) as RoutinesJson & { keeper: string | null };
  expect(made.keeper).toBeNull();
  // Anything but a time is cron lines; a deadline alone is a reminder.
  expect(
    await status("storm/am-brief/start", {
      sandbox: true,
      task: "Sum up the night.",
      schedule: "0 7 * * 1-5; 0 9 * * 0,6",
      late: "2h",
    }),
  ).toBe(200);
  expect(
    await status("storm/dentist/start", {
      sandbox: true,
      task: "Remind me of the dentist.",
      by: "2026-12-12 18:00",
    }),
  ).toBe(200);

  // A correction to a new agent needs its profile (D19).
  const correction = { run: 30, line: "Kfz letters go to Auto/Versicherung" };
  expect(
    await status("storm/mail-filer/correct", {
      ...correction,
      to: { kind: "new" },
    }),
  ).toBe(400);
  // A model goes to the machine as a word: no space, and no "-" first.
  for (const model of ["opus; rm", "-x"]) {
    const res = await act("storm/mail-filer/correct", {
      ...correction,
      to: { kind: "new", profile: "claude", model, effort: null },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("the model must be one word");
  }
  const keeper = (await (
    await act("storm/photo-sorter/keeper", {})
  ).json()) as RoutinesJson & { keeper: string };
  expect(keeper.keeper).toBe("photo-sorter-keeper");
  expect(
    await status("storm/mail-filer/correct", {
      ...correction,
      to: { kind: "new", profile: "claude", model: null, effort: "high" },
    }),
  ).toBe(200);
  expect(await status("storm/mail-filer/undo", { commit: "HEAD~1" })).toBe(400);
  expect(await status("storm/mail-filer/undo", { commit: "4c1d7b2" })).toBe(
    200,
  );
  // IDs and keys go to the machine as words, too.
  expect(
    await status("storm/bike-watch/answer", { change: "c 3", apply: true }),
  ).toBe(400);
  expect(
    await status("storm/bike-watch/answer", { change: "c-3", apply: true }),
  ).toBe(200);
  expect(await status("storm/bike-watch/allow", { run: 7 })).toBe(400);
  expect(
    await status("storm/bike-watch/allow", { run: 7, request: "-x" }),
  ).toBe(400);
  expect(
    await status("storm/bike-watch/allow", { run: 7, request: "call-1" }),
  ).toBe(200);
  expect(await status("storm/mail-filer/disallow", { rule: "a\nb" })).toBe(400);
  const after = (await (
    await act("storm/mail-filer/disallow", { rule: "notmuch search *" })
  ).json()) as RoutinesJson;
  expect(
    after.routines.find((r) => r.name === "mail-filer")?.settings?.may.run,
  ).toEqual([]);
  // A rule that Robert types goes into may.run, and needs one line.
  expect(await status("storm/mail-filer/may", { rule: "a\nb" })).toBe(400);
  expect(await status("storm/mail-filer/may", { rule: "git log *" })).toBe(200);
  // A change of the settings names settings only, each of its kind.
  expect(await status("storm/mail-filer/set", { model: "opus" })).toBe(400);
  expect(
    await status("storm/mail-filer/set", { change: { color: "red" } }),
  ).toBe(400);
  expect(
    await status("storm/mail-filer/set", { change: { every: "1h" } }),
  ).toBe(400);
  expect(
    await status("storm/mail-filer/set", {
      change: { limits: { "runs-per-day": 0 } },
    }),
  ).toBe(400);
  const set = (await (
    await act("storm/mail-filer/set", {
      change: { every: "1h", cron: [], model: "opus" },
    })
  ).json()) as RoutinesJson;
  expect(set.routines.find((r) => r.name === "mail-filer")?.form).toMatchObject(
    { every: "1h", model: "opus", effort: "low" },
  );
  expect(await status("storm/infra-guard/mark", { key: "restart-proxy" })).toBe(
    400,
  );
  const marked = (await (
    await act("storm/infra-guard/mark", { key: "restart-proxy", done: false })
  ).json()) as RoutinesJson;
  expect(
    marked.routines.find((r) => r.name === "infra-guard")?.unknown,
  ).toEqual([]);
  expect(backend.sent.map((s) => [s.action, s.name, ...s.args])).toEqual([
    [
      "start",
      "tax-papers",
      {
        sandbox: false,
        task: null,
        workspace: null,
        trigger: null,
        schedule: null,
      },
    ],
    [
      "start",
      "hn-brief",
      {
        sandbox: true,
        task: "Sum up Hacker News.",
        workspace: "news",
        trigger: null,
        schedule: {
          every: "1d",
          cron: [],
          late: null,
          by: null,
          domains: ["news.ycombinator.com"],
          trial: false,
          profile: null,
          model: "haiku",
          effort: null,
          limits: { "runs-per-day": 24, "dollars-per-week": 20 },
        },
      },
    ],
    [
      "start",
      "am-brief",
      {
        sandbox: true,
        task: "Sum up the night.",
        workspace: null,
        trigger: null,
        schedule: {
          every: null,
          cron: ["0 7 * * 1-5", "0 9 * * 0,6"],
          late: "2h",
          by: null,
          domains: [],
          trial: true,
          profile: null,
          model: null,
          effort: null,
          limits: {},
        },
      },
    ],
    [
      "start",
      "dentist",
      {
        sandbox: true,
        task: "Remind me of the dentist.",
        workspace: null,
        trigger: null,
        schedule: {
          every: null,
          cron: [],
          late: null,
          by: "2026-12-12 18:00",
          domains: [],
          trial: true,
          profile: null,
          model: null,
          effort: null,
          limits: {},
        },
      },
    ],
    ["keeper", "photo-sorter"],
    [
      "correct",
      "mail-filer",
      {
        ...correction,
        to: { kind: "new", profile: "claude", model: null, effort: "high" },
      },
    ],
    ["undo", "mail-filer", "4c1d7b2"],
    ["allow", "bike-watch", "bike-watch-r7", "call-1"],
    ["disallow", "mail-filer", "notmuch search *"],
    ["may", "mail-filer", "git log *"],
    ["set", "mail-filer", { every: "1h", cron: [], model: "opus" }],
    ["mark", "infra-guard", "restart-proxy", false],
  ]);

  // A rename takes a new name that createRoutine accepts and no routine
  // has; a remove takes no body.
  backend.sent.length = 0;
  for (const to of [undefined, 7, "Mail", "-x", "bike-watch"])
    expect(await status("storm/mail-filer/rename", { to })).toBe(400);
  expect(await status("storm/no-such/rename", { to: "post" })).toBe(404);
  const renamed = (await (
    await act("storm/mail-filer/rename", { to: "mail-sorter" })
  ).json()) as RoutinesJson;
  expect(renamed.routines.some((r) => r.name === "mail-sorter")).toBe(true);
  const removed = (await (
    await act("storm/mail-sorter/remove", {})
  ).json()) as RoutinesJson;
  expect(removed.routines.some((r) => r.name === "mail-sorter")).toBe(false);
  expect(removed.removed.map((r) => r.name)).toEqual(["mail-sorter"]);
  expect(backend.sent.map((s) => [s.action, s.name, ...s.args])).toEqual([
    ["rename", "mail-filer", "mail-sorter"],
    ["remove", "mail-sorter"],
  ]);
});
test("approver takes config.yaml's rule or both null, and the view shows the routine's own, else the machine's", async () => {
  const backend = fixtureRoutinesBackend();
  routines = new Routines(store, targets, backend);
  await routines.load();
  const act = async (body: object) => {
    const params = { machine: "storm", name: "mail-filer", action: "approver" };
    return (routines as Routines).act(
      post("storm/mail-filer/approver", body),
      params,
    );
  };
  for (const body of [
    {},
    { model: "opus" },
    { model: "opus", effort: null },
    { model: "-x", effort: "high" },
    { model: "opus", effort: "very high" },
  ])
    expect((await act(body)).status).toBe(400);
  const shown = async (body: object) =>
    ((await (await act(body)).json()) as RoutinesJson).routines.find(
      (r) => r.name === "mail-filer",
    )?.approver;
  expect(await shown({ model: "gpt-6-luna", effort: "high" })).toEqual({
    model: "gpt-6-luna",
    effort: "high",
    own: true,
  });
  expect(await shown({ model: null, effort: null })).toEqual({
    model: "opus",
    effort: "high",
    own: false,
  });
  expect(backend.sent.map((s) => s.args)).toEqual([
    [{ model: "gpt-6-luna", effort: "high" }],
    [null],
  ]);
});

test("tidy answers what it came to, and memory changes the mode and the schedule by a checked body", async () => {
  const backend = fixtureRoutinesBackend();
  routines = new Routines(store, targets, backend);
  await routines.load();
  const act = async (name: string, action: string, body: object) => {
    const res = await (routines as Routines).act(
      post(`storm/${name}/${action}`, body),
      { machine: "storm", name, action },
    );
    return { status: res.status, json: await res.json() };
  };
  const mail = () => backend.views.find((v) => v.name === "mail-filer");
  // The stand-in drops the line that says "(as of" and the repeated one.
  const tidied = await act("mail-filer", "tidy", {});
  expect(tidied.json).toMatchObject({
    outcome: "committed",
    text: "Tidied mail-filer's memory.md: 10 → 8 lines. Dropped what aged and what repeated.",
  });
  expect(mail()?.log.at(-1)).toMatchObject({ kind: "change", by: "tidy" });
  expect(mail()?.memory).not.toContain("(as of");
  expect(mail()?.tidyDue).toBe(
    (mail()?.record?.tidied?.at ?? 0) + 7 * 86_400_000,
  );
  expect((await act("mail-filer", "tidy", {})).json.outcome).toBe("unchanged");
  // A run is open, or memory.md is missing: the machine refuses.
  expect((await act("bike-watch", "tidy", {})).status).toBe(502);
  expect((await act("backup-check", "tidy", {})).status).toBe(502);

  for (const body of [
    {},
    { mode: "sometimes" },
    { schedule: "weekly" },
    { schedule: { every: 7 } },
    { schedule: { every: "7 d" } },
    { schedule: { every: "weekly" } },
    { schedule: { every: "7d", cron: ["0 3 * * 0"] } },
    { schedule: { cron: [] } },
    { schedule: { cron: ["0 3 * * 0\nrm -rf /"] } },
    { schedule: ["0 3 * * 0"] },
  ])
    expect((await act("mail-filer", "memory", body)).status).toBe(400);
  await act("mail-filer", "memory", { mode: "ask" });
  expect(mail()?.record?.tidy).toEqual({
    mode: "ask",
    schedule: { every: "7d" },
  });
  await act("mail-filer", "memory", { schedule: { cron: [" 0 3 * * 0 "] } });
  await act("mail-filer", "memory", { schedule: "manual" });
  expect(mail()?.record?.tidy).toEqual({ mode: "ask", schedule: "manual" });
  expect(mail()?.tidyDue).toBeNull();
  // Only the fields that change reach the machine.
  expect(
    backend.sent.filter((s) => s.action === "memory").map((s) => s.args[0]),
  ).toEqual([
    { mode: "ask" },
    { schedule: { cron: ["0 3 * * 0"] } },
    { schedule: "manual" },
  ]);

  // On ask, the tidy waits for Robert where script changes wait, and its
  // Apply lands it.
  const view = mail();
  if (!view) throw new Error("no mail-filer");
  view.memory = `${view.memory}- A fact (as of 2026-12-01).\n`;
  const asks = await act("mail-filer", "tidy", {});
  expect(asks.json.outcome).toBe("asks");
  const waiting = view.changes.find((c) => c.state === "asks");
  expect(waiting?.tidy).toMatchObject({ why: "Its mode is ask." });
  expect(view.state).toBe("asks");
  await act("mail-filer", "answer", { change: waiting?.id, apply: true });
  expect(view.memory).not.toContain("(as of");
  expect(view.log.at(-2)).toMatchObject({ kind: "change", by: "tidy" });

  // A tidy that lands drops the one that waits, which read an older file.
  view.memory = `${view.memory}- Another fact (as of 2026-12-02).\n`;
  await act("mail-filer", "tidy", {});
  const older = view.changes.find((c) => c.state === "asks");
  view.memory = `${view.memory}- A third fact (as of 2026-12-03).\n`;
  await act("mail-filer", "memory", { mode: "auto" });
  expect((await act("mail-filer", "tidy", {})).json.outcome).toBe("committed");
  expect(older?.state).toBe("dropped");
  expect(view.state).not.toBe("asks");
});

test("machineRoutines tidies with the long timeout and sends the tidy's change on stdin; an older machine's cost has no tidy", async () => {
  const calls: { args: string[]; stdin: string; timeoutMs?: number }[] = [];
  let answer = JSON.stringify({ outcome: "asks", text: "It waits for you." });
  const client = {
    run: async (args: string[], stdin = "", timeoutMs?: number) => {
      calls.push({ args, stdin, timeoutMs });
      if (args[1] === "list")
        return JSON.stringify({
          name: "a",
          cost: { since: 1, dollars: { run: 1, triage: 0, approver: 0 } },
        });
      return args[1] === "tidy" ? answer : "";
    },
  } as unknown as MachineClient;
  const backend = machineRoutines(new Map([["agent-1", client]]));
  const [, remote] = targets as [Target, Target];
  const { routines: listed } = await backend.list(remote);
  expect(listed[0]?.cost.dollars).toEqual({
    run: 1,
    triage: 0,
    approver: 0,
    tidy: 0,
  });
  expect(await backend.tidy(remote, "a")).toEqual({
    outcome: "asks",
    text: "It waits for you.",
  });
  answer = JSON.stringify({ outcome: "maybe", text: "?" });
  await expect(backend.tidy(remote, "a")).rejects.toThrow("no outcome");
  answer = "null";
  await expect(backend.tidy(remote, "a")).rejects.toThrow("no outcome");
  await backend.memory(remote, "a", { schedule: { cron: ["0 3 * * 0"] } });
  expect(calls.slice(1)).toEqual([
    { args: ["routine", "tidy", "a", "--json"], stdin: "", timeoutMs: 300_000 },
    { args: ["routine", "tidy", "a", "--json"], stdin: "", timeoutMs: 300_000 },
    { args: ["routine", "tidy", "a", "--json"], stdin: "", timeoutMs: 300_000 },
    {
      args: ["routine", "memory", "a", "--json"],
      stdin: JSON.stringify({ schedule: { cron: ["0 3 * * 0"] } }),
      timeoutMs: undefined,
    },
  ]);
});

test("machineRoutines passes the hash of its last list, keeps that list while the machine says it is the same, and lists all from an older machine", async () => {
  const calls: string[][] = [];
  let older = false;
  let routines = [{ name: "a" }];
  const client = {
    run: async (args: string[]) => {
      calls.push(args);
      if (older && args.includes("--if-changed"))
        throw new CommandFailed("ama: Unknown option '--if-changed'", "", 2);
      const lines = routines.map((r) => JSON.stringify(r));
      if (!args.includes("--if-changed")) return lines.join("\n");
      const hash = routines.map((r) => r.name).join("");
      return args.at(-1) === hash
        ? JSON.stringify({ same: hash })
        : [...lines, JSON.stringify({ hash })].join("\n");
    },
  } as unknown as MachineClient;
  const backend = machineRoutines(new Map([["agent-1", client]]));
  const [, remote] = targets as [Target, Target];
  const names = async () =>
    (await backend.list(remote)).routines.map((r) => r.name);
  expect(await names()).toEqual(["a"]);
  expect(await names()).toEqual(["a"]);
  routines = [{ name: "a" }, { name: "b" }];
  expect(await names()).toEqual(["a", "b"]);
  older = true;
  expect(await names()).toEqual(["a", "b"]);
  const list = ["routine", "list", "--json", "--removed"];
  expect(calls).toEqual([
    [...list, "--if-changed", "none"],
    [...list, "--if-changed", "a"],
    [...list, "--if-changed", "a"],
    [...list, "--if-changed", "ab"],
    list,
  ]);
});

test("machineRoutines runs ama routine on the machine, and a machine that fails keeps its last routines", async () => {
  const calls: string[][] = [];
  const stdins: string[] = [];
  let down = false;
  const client = {
    run: async (args: string[], stdin = "") => {
      calls.push(args);
      if (stdin) stdins.push(stdin);
      if (down) throw new Error("agent-1 does not answer");
      if (args[1] === "list")
        return `${JSON.stringify({ name: "a" })}\n${JSON.stringify({ name: "b" })}\n`;
      if (args.includes("--commit")) return "+a line\n";
      if (args[1] === "show") return JSON.stringify({ id: stdin, x: 1 });
      return args.includes("json")
        ? JSON.stringify({ keeper: "a-keeper" })
        : "";
    },
  } as unknown as MachineClient;
  const backend = machineRoutines(new Map([["agent-1", client]]));
  const [, remote] = targets as [Target, Target];
  const { routines: listed } = await backend.list(remote);
  expect(listed.map((r) => r.name)).toEqual(["a", "b"]);
  // A machine whose ama predates unknown has none waiting, and one whose
  // ama predates cost has no cost yet, which the pages show as none.
  expect(listed[0]?.unknown).toEqual([]);
  expect(listed[0]?.cost.since).toBeNull();
  expect(listed[0]?.files).toEqual([]);
  expect(listed[0]?.events).toEqual([]);
  await backend.silent(remote, "a", 5);
  await backend.silent(remote, "a", null);
  await backend.pause(remote, "a", 5);
  await backend.pause(remote, "a", null);
  await backend.resume(remote, "a", false);
  await backend.trial(remote, "a", true);
  await backend.approver(remote, "a", { model: "opus", effort: "high" });
  await backend.approver(remote, "a", null);
  await backend.read(remote, "a", 7);
  expect(
    await backend.start(remote, "a", {
      sandbox: false,
      task: "Watch my mail.",
      workspace: "Haus & Garten: 2",
      trigger: null,
      schedule: null,
    }),
  ).toEqual({ keeper: "a-keeper" });
  expect(
    await backend.start(remote, "c", {
      sandbox: true,
      task: "Sum up Hacker News.",
      workspace: null,
      trigger: null,
      schedule: {
        every: null,
        cron: ["0 7 * * 1-5"],
        late: "2h",
        by: null,
        domains: ["news.ycombinator.com", "hn.algolia.com"],
        trial: false,
        profile: "meta",
        model: "haiku",
        effort: null,
        limits: { "runs-per-day": 24, "dollars-per-run": 0.5 },
      },
    }),
  ).toEqual({ keeper: null });
  expect(await backend.keeper(remote, "a", null)).toEqual({
    keeper: "a-keeper",
  });
  expect(await backend.keeper(remote, "a", "new mail; rm")).toEqual({
    keeper: "a-keeper",
  });
  await backend.trigger(remote, "a", { do: "off", runsPerDay: 288 });
  await backend.trigger(remote, "a", { do: "on", runsPerDay: null });
  await backend.correct(remote, "a", {
    run: 3,
    line: "it is; wrong",
    to: { kind: "run" },
  });
  await backend.correct(remote, "a", {
    run: 3,
    line: "again",
    to: { kind: "new", profile: "codex", model: null, effort: "high" },
  });
  await backend.undo(remote, "a", "4c1d7b2");
  await backend.answer(remote, "a", "r3-17", true);
  await backend.answer(remote, "a", "r3-17", false);
  await backend.allow(remote, "a", "a-r3", "call-1");
  await backend.disallow(remote, "a", "git log *");
  await backend.may(remote, "a", "git log *");
  await backend.set(remote, "a", { task: "Look; then tell.", model: null });
  await backend.mark(remote, "a", "mail-7", false);
  expect(await backend.event(remote, "a", "msg 1; rm")).toEqual({
    id: "msg 1; rm",
    x: 1,
  });
  expect(await backend.diff(remote, "a", "4c1d7b2")).toBe("+a line\n");
  expect(calls.slice(1)).toEqual([
    ["routine", "silent", "a", "--until", "5"],
    ["routine", "silent", "a"],
    ["routine", "pause", "a", "--until", "5"],
    ["routine", "pause", "a"],
    ["routine", "resume", "a", "--skip"],
    ["routine", "trial", "a", "on"],
    ["routine", "approver", "a", "opus", "high"],
    ["routine", "approver", "a", "none"],
    ["routine", "read", "a", "--until", "7"],
    ["routine", "create", "a", "--stdin", "--format", "json"],
    ["routine", "create", "c", "--stdin"],
    ["routine", "keeper", "a", "--format", "json"],
    ["routine", "keeper", "a", "--add-trigger", "--format", "json"],
    ["routine", "trigger", "a", "off", "--runs-per-day", "288"],
    ["routine", "trigger", "a", "on"],
    ["routine", "correct", "a", "3", "--to", "run", "-"],
    [
      "routine",
      "correct",
      "a",
      "3",
      "--to",
      "new",
      "--profile",
      "codex",
      "--effort",
      "high",
      "-",
    ],
    ["routine", "undo", "a", "4c1d7b2"],
    ["routine", "apply", "a", "r3-17"],
    ["routine", "reject", "a", "r3-17"],
    ["routine", "allow", "a-r3", "--request", "call-1"],
    ["routine", "disallow", "a", "-"],
    ["routine", "may", "a", "-"],
    ["routine", "set", "a"],
    ["routine", "mark", "a", "mail-7", "not-done"],
    ["routine", "show", "a", "--event", "-"],
    ["routine", "show", "a", "--commit", "4c1d7b2"],
  ]);
  // Robert's text goes on stdin, never as words that a shell parses.
  expect(stdins).toEqual([
    JSON.stringify({
      "no-sandbox": true,
      task: "Watch my mail.",
      workspace: "Haus & Garten: 2",
    }),
    JSON.stringify({
      task: "Sum up Hacker News.",
      cron: ["0 7 * * 1-5"],
      late: "2h",
      domains: "news.ycombinator.com,hn.algolia.com",
      "no-trial": true,
      profile: "meta",
      model: "haiku",
      "runs-per-day": "24",
      "dollars-per-run": "0.5",
    }),
    "new mail; rm",
    "it is; wrong",
    "again",
    "git log *",
    "git log *",
    JSON.stringify({ task: "Look; then tell.", model: null }),
    "msg 1; rm",
  ]);

  routines = new Routines(store, [remote], backend);
  const before = Date.now();
  const first = await routines.load();
  down = true;
  const json = await routines.load();
  expect(json.routines.map((r) => r.name)).toEqual(["a", "b"]);
  expect(json.errors).toEqual([
    {
      machine: "agent-1",
      error: "agent-1 does not answer",
      since: expect.any(Number),
    },
  ]);
  // Since the machine's last answer, in the first read.
  const since = json.errors[0]?.since ?? 0;
  expect(since >= before && since <= first.at).toBe(true);
});

test("a move runs move-out, move-in, and move-out --done in turn, and undoes only a target's refusal", async () => {
  const [storm, agent1] = targets as [Target, Target];
  const calls: string[] = [];
  /** A run whose step `fails` throws `err`. */
  const runner =
    (fails = "", err: Error = new Error("x")) =>
    async (target: Target, args: string[], stdin = "") => {
      const step = `${target.label} ${args.slice(2).join(" ")}`;
      calls.push(stdin ? `${step} < ${stdin}` : step);
      if (step === fails) throw err;
      return args[0] === "move-out" && args.length === 4 ? "BUNDLE" : "";
    };
  const out = "storm --to agent-1";
  await moveRoutine(runner(), storm, "mail", agent1);
  expect(calls).toEqual([
    out,
    "agent-1 --from storm < BUNDLE",
    `${out} --done`,
  ]);

  // The target refused before it wrote: the source keeps it, and says why.
  calls.length = 0;
  const refusal = new CommandFailed("no slackcli here", "", 2);
  await expect(
    moveRoutine(runner("agent-1 --from storm", refusal), storm, "mail", agent1),
  ).rejects.toThrow(
    "agent-1 refused mail, which stays on storm: no slackcli here",
  );
  expect(calls.at(-1)).toBe(`${out} --undo --reason - < no slackcli here`);

  // A cut, an unreachable target, or a failed --done undoes nothing.
  for (const err of [
    new CommandFailed("half in", "", 1),
    new Unreachable("ssh: no route"),
  ]) {
    calls.length = 0;
    await expect(
      moveRoutine(runner("agent-1 --from storm", err), storm, "mail", agent1),
    ).rejects.toThrow("The same move finishes it.");
    expect(calls).toHaveLength(2);
  }
  calls.length = 0;
  await expect(
    moveRoutine(runner(`${out} --done`), storm, "mail", agent1),
  ).rejects.toThrow("agent-1 runs mail now");
  expect(calls).toHaveLength(3);
});

test("fed machines build RoutinesJson without polling list, hold full views only during a watch lease, and refresh actions via list", async () => {
  const [storm] = targets as [Target, Target];
  const now = Date.now();
  const base = fixtureRoutinesBackend(now);
  const listCalls: string[] = [];
  const backend = {
    ...base,
    list: async (target: Target) => {
      listCalls.push(target.label);
      return base.list(target);
    },
  };
  sent.length = 0;
  routines = new Routines(store, [storm], backend, () => true, true);
  // Waiting for feed: zero list calls at start.
  expect(listCalls).toEqual([]);

  const fixtures = fixtureRoutines(now);
  const rows: [string, RoutineFeedRow][] = [
    ...fixtures.map((v): [string, RoutineFeedRow] => [
      v.name,
      routineRowFromView(v, now),
    ]),
    [
      removedFeedKey({ name: "old-one", at: now - 1000 }),
      {
        removed: {
          name: "old-one",
          machine: "s",
          at: now - 1000,
          commit: "abcdef1",
        },
      },
    ],
  ];
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  routines.feedEvent(storm, { type: "routines-ready", rows });

  // load() skips fed machines: still zero list calls.
  await routines.load();
  expect(listCalls).toEqual([]);
  const initial = routines.change().routines;
  expect(initial.routines.length).toBe(fixtures.length);
  expect(initial.routines.every((r) => r.indicator !== undefined)).toBe(true);
  expect(initial.removed).toEqual([
    { name: "old-one", machine: "storm", at: now - 1000, commit: "abcdef1" },
  ]);

  // Holding a detail lease calls list once and replaces rows with full RoutineViews.
  const bad = await routines.watch(post("watch", { id: "", hold: true }));
  expect(bad.status).toBe(400);
  const w1 = await routines.watch(post("watch", { id: "p1", hold: true }));
  expect(w1.status).toBe(200);
  expect(await w1.json()).toEqual({ ok: true, active: true });
  await Bun.sleep(10);
  expect(listCalls).toEqual(["storm"]);
  const leased = routines.change().routines;
  expect(leased.routines.every((r) => r.indicator === undefined)).toBe(true);
  expect(
    leased.routines.find((r) => r.name === "mail-filer")?.log.length,
  ).toBeGreaterThan(0);

  // While lease is held, a feed row update refreshes via coalesced list.
  const mailFixture = fixtures.find(
    (r) => r.name === "mail-filer",
  ) as RoutineView;
  const mailRow = routineRowFromView(mailFixture, now);
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: (mailRow.nextCheck ?? now) + 60_000 },
  });
  await Bun.sleep(10);
  expect(listCalls).toEqual(["storm", "storm"]);

  // A second lease keeps full views alive after the first releases.
  await routines.watch(post("watch", { id: "p2", hold: true }));
  await routines.watch(post("watch", { id: "p1", hold: false }));
  expect(routines.change().routines.routines.every((r) => !r.indicator)).toBe(
    true,
  );

  // Releasing the last lease drops back to slim indicator rows.
  const rel = await routines.watch(post("watch", { id: "p2", hold: false }));
  expect(await rel.json()).toEqual({ ok: true, active: false });
  expect(
    routines.change().routines.routines.every((r) => r.indicator !== undefined),
  ).toBe(true);

  // An action on a fed machine triggers list once to refresh immediately.
  const beforeAct = listCalls.length;
  const actRes = await routines.act(
    post("storm/mail-filer/trial", { on: true }),
    {
      machine: "storm",
      name: "mail-filer",
      action: "trial",
    },
  );
  expect(actRes.status).toBe(200);
  expect(listCalls.length).toBe(beforeAct + 1);

  // Offline event keeps last routines and reports error with since; reconnect clears it.
  routines.feedEvent(storm, { type: "offline", reason: "ssh lost" });
  expect(routines.change().routines.errors).toEqual([
    { machine: "storm", error: "ssh lost", since: expect.any(Number) },
  ]);
  expect(routines.change().routines.routines.length).toBe(fixtures.length);
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  routines.feedEvent(storm, { type: "routines-ready", rows });
  expect(routines.change().routines.errors).toEqual([]);

  // Across a reconnect that never sends routines-ready (e.g. routines look failed),
  // the dashboard falls back to polling list again, keeping last rows if a poll fails.
  routines.feedEvent(storm, { type: "offline", reason: "drop" });
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  base.fails = "still broken";
  await routines.load();
  expect(routines.change().routines.routines.length).toBe(fixtures.length);
  expect(routines.change().routines.errors[0]?.error).toBe("still broken");
  base.fails = null;
  const beforePoll = listCalls.length;
  await routines.load();
  expect(listCalls.length).toBe(beforePoll + 1);
  expect(routines.change().routines.routines.every((r) => !r.indicator)).toBe(
    true,
  );
  // Once a later feed sends routines-ready, polling stops again.
  routines.feedEvent(storm, { type: "routines-ready", rows });
  await routines.load();
  expect(listCalls.length).toBe(beforePoll + 1);
});

test("machines count as routine-fed only on routines-ready, so older machines and failed routines feeds keep polling", async () => {
  const [storm, agent1] = targets as [Target, Target];
  const now = Date.now();
  const base = fixtureRoutinesBackend(now);
  const listCalls: string[] = [];
  const backend = {
    ...base,
    list: async (target: Target) => {
      listCalls.push(target.label);
      return base.list(target);
    },
  };
  routines = new Routines(store, [storm, agent1], backend, () => true, true);
  const fixtures = fixtureRoutines(now);
  const firstFixture = fixtures[0] as RoutineView;

  // Both connect via feed (facts: true), but only storm sends routines-ready;
  // agent-1 is an older feed or one whose routines look failed.
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  routines.feedEvent(storm, {
    type: "routines-ready",
    rows: [[firstFixture.name, routineRowFromView(firstFixture, now)]],
  });
  routines.feedEvent(agent1, { type: "snapshot", facts: true });

  // load() skips storm and polls agent-1.
  await routines.load();
  expect(listCalls).toEqual(["agent-1"]);
  await routines.load();
  expect(listCalls).toEqual(["agent-1", "agent-1"]);
  // storm's routine is indicator-backed; agent-1's comes from polled list.
  const all = routines.change().routines.routines;
  expect(all.some((r) => r.machine === "storm" && r.indicator)).toBe(true);
});

test("fed full list coalesces overlapping changes, keeps last full list during flight and on error, and retries on renewal", async () => {
  const storm = targets[0] as Target;
  const now = Date.now();
  const fixtures = fixtureRoutines(now);
  const mail = fixtures.find((r) => r.name === "mail-filer") as RoutineView;
  const mailRow = routineRowFromView(mail, now);

  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: Error) => void;
  };
  const defer = <T>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const listQueue: Deferred<{
    routines: RoutineView[];
    removed: RemovedRoutine[];
  }>[] = [];
  const base = fixtureRoutinesBackend(now);
  const backend = {
    ...base,
    list: () => {
      const d = defer<{
        routines: RoutineView[];
        removed: RemovedRoutine[];
      }>();
      listQueue.push(d);
      return d.promise;
    },
  };

  sent.length = 0;
  routines = new Routines(store, [storm], backend, () => true, true);
  const rows: [string, RoutineFeedRow][] = fixtures.map((v) => [
    v.name,
    routineRowFromView(v, now),
  ]);
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  routines.feedEvent(storm, { type: "routines-ready", rows });

  // Initial list fails: rows stay visible, error is reported, renewal retries.
  await routines.watch(post("watch", { id: "p1", hold: true }));
  expect(listQueue.length).toBe(1);
  listQueue[0]?.reject(new Error("ssh hiccup"));
  await Bun.sleep(5);
  expect(
    routines.change().routines.routines.every((r) => r.indicator !== undefined),
  ).toBe(true);
  expect(routines.change().routines.errors).toEqual([
    { machine: "storm", error: "ssh hiccup", since: expect.any(Number) },
  ]);

  // First renewal starts retry; second renewal while in flight does not stack another list.
  await routines.watch(post("watch", { id: "p1", hold: true }));
  await routines.watch(post("watch", { id: "p1", hold: true }));
  expect(listQueue.length).toBe(2);
  listQueue[1]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, memory: "list-v1" } : f,
    ),
    removed: [],
  });
  await Bun.sleep(5);
  expect(routines.change().routines.errors).toEqual([]);
  expect(
    routines.change().routines.routines.every((r) => r.indicator === undefined),
  ).toBe(true);
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.memory,
  ).toBe("list-v1");

  // Renewal when full list is healthy and up-to-date runs no extra list.
  await routines.watch(post("watch", { id: "p1", hold: true }));
  expect(listQueue.length).toBe(2);

  // Multiple row changes while a list is in flight coalesce to at most 1 in-flight + 1 queued.
  // Meanwhile pages keep seeing list-v1 (no flash to indicator / no scroll wipe).
  const sentBefore = sent.length;
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: (mailRow.nextCheck ?? now) + 60_000 },
  });
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: (mailRow.nextCheck ?? now) + 120_000 },
  });
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: (mailRow.nextCheck ?? now) + 180_000 },
  });
  expect(listQueue.length).toBe(3);
  expect(sent.length).toBe(sentBefore);
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.memory,
  ).toBe("list-v1");

  // Resolving list #3 immediately kicks off the one queued list (#4).
  listQueue[2]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, memory: "list-v2" } : f,
    ),
    removed: [],
  });
  await Bun.sleep(5);
  expect(listQueue.length).toBe(4);
  listQueue[3]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, memory: "list-v3" } : f,
    ),
    removed: [],
  });
  await Bun.sleep(5);
  expect(listQueue.length).toBe(4);
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.memory,
  ).toBe("list-v3");

  // A new routine arriving via feed while the next list fails: keeps last full list
  // for existing routines, serves row-built view for the new routine, sets error, and retries on renewal.
  const brandNew: RoutineRow = { ...mailRow, name: "brand-new" };
  routines.feedEvent(storm, {
    type: "routine",
    key: "brand-new",
    row: brandNew,
  });
  expect(listQueue.length).toBe(5);
  listQueue[4]?.reject(new Error("list failed"));
  await Bun.sleep(5);
  const afterFail = routines.change().routines;
  expect(afterFail.errors).toEqual([
    { machine: "storm", error: "list failed", since: expect.any(Number) },
  ]);
  expect(afterFail.routines.find((r) => r.name === "mail-filer")?.memory).toBe(
    "list-v3",
  );
  expect(
    afterFail.routines.find((r) => r.name === "brand-new")?.indicator,
  ).toBeDefined();

  // Next renewal retries because of the error / missing full view.
  await routines.watch(post("watch", { id: "p1", hold: true }));
  expect(listQueue.length).toBe(6);
  listQueue[5]?.resolve({
    routines: [...fixtures, { ...mail, name: "brand-new" }],
    removed: [],
  });
  await Bun.sleep(5);
  expect(routines.change().routines.errors).toEqual([]);
  expect(
    routines.change().routines.routines.find((r) => r.name === "brand-new")
      ?.indicator,
  ).toBeUndefined();

  // L4: a forced caller resolves once the list started after its call finishes,
  // without waiting on a later unforced follow-up queued during that list.
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: (mailRow.nextCheck ?? now) + 240_000 },
  });
  expect(listQueue.length).toBe(7);
  const getPromise = routines.respond(
    new Request("http://127.0.0.1/api/routines"),
  );
  // Finish list #7 -> starts list #8 (the forced run).
  listQueue[6]?.resolve({ routines: fixtures, removed: [] });
  await Bun.sleep(5);
  expect(listQueue.length).toBe(8);
  // While list #8 runs (lease still held!), a newer feed row arrives (queues list #9).
  const newerNext = (mailRow.nextCheck ?? now) + 300_000;
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...mailRow, nextCheck: newerNext },
  });
  // Resolving list #8 kicks off list #9 (unresolved) AND immediately resolves getPromise!
  listQueue[7]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, memory: "forced-8" } : f,
    ),
    removed: [],
  });
  const getRes = await getPromise;
  expect(getRes.status).toBe(200);
  expect(listQueue.length).toBe(9);
  const getJson = (await getRes.json()) as RoutinesJson;
  expect(getJson.routines.find((r) => r.name === "mail-filer")?.memory).toBe(
    "forced-8",
  );
  // L2 & M2: while list #9 is in flight, queue a forced GET and release the lease:
  // dropFull must leave the in-flight/queued forced list running, and list must not overwrite cur.rows.
  const getAfterDrop = routines.respond(
    new Request("http://127.0.0.1/api/routines"),
  );
  await routines.watch(post("watch", { id: "p1", hold: false }));
  listQueue[8]?.resolve({ routines: fixtures, removed: [] });
  await Bun.sleep(5);
  expect(listQueue.length).toBe(10);
  listQueue[9]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, memory: "forced-10" } : f,
    ),
    removed: [],
  });
  const afterDropJson = (await (await getAfterDrop).json()) as RoutinesJson;
  expect(
    afterDropJson.routines.find((r) => r.name === "mail-filer")?.memory,
  ).toBe("forced-10");
  // Only the feed writes cur.rows: newerNext was preserved even after forced lists.
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.record?.nextCheck,
  ).toBe(newerNext);
  // L1: unleased list failure does not leave cur.error sticking.
  const failGet = routines.respond(
    new Request("http://127.0.0.1/api/routines"),
  );
  expect(listQueue.length).toBe(11);
  listQueue[10]?.reject(new Error("transient unleased failure"));
  await failGet;
  expect(routines.change().routines.errors).toEqual([]);

  // M1: time-driven state (expired pause) updates under an active lease too,
  // and dropFull clears a leased list error for a ready machine.
  const now2 = Date.now();
  const shortPause: RoutineRow = {
    ...mailRow,
    record: mailRow.record
      ? {
          ...mailRow.record,
          paused: { since: now2 - 1000, until: now2 + 40 },
        }
      : null,
    nextCheck: now2 + 60_000,
  };
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: shortPause,
  });
  await routines.watch(post("watch", { id: "p2", hold: true }));
  expect(listQueue.length).toBe(12);
  listQueue[11]?.resolve({
    routines: fixtures.map((f) =>
      f.name === "mail-filer" ? { ...f, state: "paused" as const } : f,
    ),
    removed: [],
  });
  await Bun.sleep(5);
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.state,
  ).toBe("paused");
  await Bun.sleep(50);
  expect(
    routines.change().routines.routines.find((r) => r.name === "mail-filer")
      ?.state,
  ).toBe("on");

  // Trigger a leased list error, then release lease: dropFull clears m.error.
  routines.feedEvent(storm, {
    type: "routine",
    key: "mail-filer",
    row: { ...shortPause, nextCheck: now2 + 120_000 },
  });
  expect(listQueue.length).toBe(13);
  listQueue[12]?.reject(new Error("leased hiccup"));
  await Bun.sleep(5);
  expect(routines.change().routines.errors).toEqual([
    { machine: "storm", error: "leased hiccup", since: expect.any(Number) },
  ]);
  await routines.watch(post("watch", { id: "p2", hold: false }));
  expect(routines.change().routines.errors).toEqual([]);

  // A queued fetchFull waiter resolves cleanly if the fed entry goes away mid-list
  // (e.g. a watch snapshot + poll replaces the FedMachine while a list is in flight).
  await routines.watch(post("watch", { id: "p3", hold: true }));
  expect(listQueue.length).toBe(14);
  const queuedGet = routines.respond(
    new Request("http://127.0.0.1/api/routines"),
  );
  // Watch snapshot clears ready and triggers load(storm), which replaces the fed entry.
  routines.feedEvent(storm, { type: "snapshot", facts: false });
  expect(listQueue.length).toBe(15);
  listQueue[14]?.resolve({ routines: fixtures, removed: [] });
  listQueue[13]?.resolve({ routines: fixtures, removed: [] });
  const queuedRes = await queuedGet;
  expect(queuedRes.status).toBe(200);
});

test("skips unchanged broadcasts, refreshes fed states on connect, and sets since only for active rows", async () => {
  const storm = targets[0] as Target;
  const now = Date.now();
  const base = fixtureRoutinesBackend(now);
  sent.length = 0;
  routines = new Routines(store, [storm], base, () => true, true);

  // L9.4: machine with only a .removed/ row reports since: null when offline.
  const remKey = removedFeedKey({ name: "gone", at: now - 1000 });
  routines.feedEvent(storm, { type: "snapshot", facts: true });
  routines.feedEvent(storm, {
    type: "routines-ready",
    rows: [
      [
        remKey,
        {
          removed: {
            name: "gone",
            machine: "s",
            at: now - 1000,
            commit: null,
          },
        },
      ],
    ],
  });
  routines.feedEvent(storm, { type: "offline", reason: "gone offline" });
  expect(routines.change().routines.errors).toEqual([
    { machine: "storm", error: "gone offline", since: null },
  ]);

  // L7: identical payload (only `at` moving) sends no duplicate broadcast.
  const mail = fixtureRoutines(now).find(
    (r) => r.name === "mail-filer",
  ) as RoutineView;
  const pausedRow = routineRowFromView(
    {
      ...mail,
      record: mail.record
        ? {
            ...mail.record,
            paused: { since: now - 1000, until: now + 40 },
            nextCheck: now + 60_000,
          }
        : null,
    },
    now,
  );
  routines.feedEvent(storm, {
    type: "routines-ready",
    rows: [["mail-filer", pausedRow]],
  });
  const countAfterReady = sent.length;
  // Re-sending the exact same routines-ready produces no extra broadcast.
  routines.feedEvent(storm, {
    type: "routines-ready",
    rows: [["mail-filer", pausedRow]],
  });
  expect(sent.length).toBe(countAfterReady);
  expect(routines.change().routines.routines[0]?.state).toBe("paused");

  // L9.3: once pause expires, change() (called on SSE connect) refreshes state immediately.
  await Bun.sleep(55);
  expect(routines.change().routines.routines[0]?.state).toBe("on");

  // Explicit GET /api/routines refreshes fed rows immediately and answers full views
  // even when no detail lease is held (while keeping store/overview slim).
  const res = await routines.respond(
    new Request("http://127.0.0.1/api/routines"),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as RoutinesJson;
  expect(body.routines.length).toBeGreaterThan(1);
  expect(body.routines.every((r) => r.indicator === undefined)).toBe(true);
  // Store still serves slim indicator rows because no detail lease is held.
  expect(
    routines.change().routines.routines.every((r) => r.indicator !== undefined),
  ).toBe(true);
});
