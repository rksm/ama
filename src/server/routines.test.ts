import { afterEach, expect, test } from "bun:test";
import type { RoutineView } from "../view/routines.ts";
import { fixtureRoutinesBackend } from "./fixtures/routines.ts";
import type { Target } from "./machine.ts";
import { Routines, type RoutinesJson } from "./routines.ts";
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
  expect(json.routines.length).toBe(8);
  expect(new Set(json.routines.map((r) => r.machine))).toEqual(
    new Set(["storm"]),
  );
  expect(sent.at(-1)?.routines.length).toBe(8);

  const params = { machine: "storm", name: "mail-filer", action: "trial" };
  const after = (await (
    await routines.act(post("storm/mail-filer/trial", { on: true }), params)
  ).json()) as RoutinesJson;
  const mail = after.routines.find((r) => r.name === "mail-filer");
  expect(mail?.record?.trial).not.toBeNull();
  expect(mail?.log.at(-1)).toMatchObject({ kind: "you", action: "trial-on" });
  // The pages heard the change; a read that finds no change sends nothing.
  expect(sent.at(-1)).toEqual(after);
  const count = sent.length;
  await routines.load();
  expect(sent.length).toBe(count);
});

test("an older read that ends last does not replace a newer one", async () => {
  const reads: ((names: string[]) => void)[] = [];
  const backend = {
    ...fixtureRoutinesBackend(),
    list: (target: Target) =>
      target.id === "local"
        ? new Promise<string[]>((resolve) => reads.push(resolve)).then(
            (names) => names.map((name) => ({ name }) as RoutineView),
          )
        : Promise.resolve([]),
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
