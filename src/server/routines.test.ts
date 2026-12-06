import { afterEach, expect, test } from "bun:test";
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
  // The off routine has no record, so the machine refuses it.
  expect(await status("storm/photo-sorter/run", {})).toBe(502);
  expect(await status("storm/mail-filer/run", {})).toBe(200);
});
