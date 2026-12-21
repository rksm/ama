import { expect, test } from "bun:test";
import { fixtureRoutines } from "./fixtures/routines.ts";
import {
  groupRoutines,
  lastActivity,
  type Ordered,
  type RoutineSort,
  sortRoutines,
} from "./routine-order.ts";
import {
  NO_WORKSPACE,
  type RoutineEvent,
  type RoutineState,
} from "./routines.ts";

/** A routine with only what the order reads: its newest activity at `at`, created at `created` (or without a record). */
function routine(
  name: string,
  state: RoutineState,
  workspace: string | null,
  at: number,
  created: number | null,
): Ordered {
  return {
    name,
    machine: "storm",
    state,
    workspace,
    runs: [],
    events: [],
    log: [{ at, routine: name, kind: "you", text: "" }] as Ordered["log"],
    record:
      created === null
        ? null
        : { createdAt: created, waiting: [], pending: [] },
  };
}

const ROUTINES = [
  routine("bike", "on", null, 50, 10),
  routine("feed", "paused", "news", 90, 30),
  routine("brief", "late", "news", 20, 5),
  routine("filer", "asks", "mail", 10, 40),
  routine("parcel", "off", "mail", 60, null),
  routine("guard", "broken", "infra", 30, 20),
];

const names = (sort: RoutineSort) =>
  sortRoutines(ROUTINES, sort).map((r) => r.name);
const groups = (sort: RoutineSort) =>
  groupRoutines(ROUTINES, sort).map(
    (w) => `${w.name}: ${w.routines.map((r) => r.name).join(" ")}`,
  );

test("needs you first ranks the states, ties by name", () => {
  expect(names("needs-you")).toEqual([
    "filer",
    "guard",
    "brief",
    "bike",
    "feed",
    "parcel",
  ]);
  // A workspace by its most urgent routine.
  expect(groups("needs-you")).toEqual([
    "mail: filer parcel",
    "infra: guard",
    "news: brief feed",
    `${NO_WORKSPACE}: bike`,
  ]);
});

test("last activity puts the newest first, a workspace by its newest", () => {
  expect(names("activity")).toEqual([
    "feed",
    "parcel",
    "bike",
    "guard",
    "brief",
    "filer",
  ]);
  expect(groups("activity")).toEqual([
    "news: feed brief",
    "mail: parcel filer",
    `${NO_WORKSPACE}: bike`,
    "infra: guard",
  ]);
});

test("created puts the newest record first, a routine without one last, a workspace by its oldest", () => {
  expect(names("created")).toEqual([
    "filer",
    "feed",
    "guard",
    "bike",
    "brief",
    "parcel",
  ]);
  expect(groups("created")).toEqual([
    "mail: filer parcel",
    "infra: guard",
    `${NO_WORKSPACE}: bike`,
    "news: feed brief",
  ]);
});

test("name goes from a to z, the workspaces too", () => {
  expect(names("name")).toEqual([
    "bike",
    "brief",
    "feed",
    "filer",
    "guard",
    "parcel",
  ]);
  expect(groups("name")).toEqual([
    "infra: guard",
    "mail: filer parcel",
    "news: brief feed",
    `${NO_WORKSPACE}: bike`,
  ]);
});

test("last activity is the newest run start or end, event, waiting or pending event, or log book entry", () => {
  const view: Ordered = {
    ...routine("x", "on", null, 5, 1),
    runs: [{ startedAt: 7, endedAt: 12 }] as Ordered["runs"],
    events: [{ at: 9 }] as Ordered["events"],
  };
  expect(lastActivity(view)).toBe(12);
  expect(lastActivity({ ...view, runs: [], log: [], events: [] })).toBe(0);
  // A silent or batched routine's fresh events wait in its record only.
  const held = (at: number) => [{ at }] as RoutineEvent[];
  const record = { createdAt: 1, waiting: held(14), pending: held(13) };
  expect(lastActivity({ ...view, record })).toBe(14);
  expect(lastActivity({ ...view, record: { ...record, waiting: [] } })).toBe(
    13,
  );
});

test("the fixtures group into their workspaces and No workspace", () => {
  const workspaces = groupRoutines(fixtureRoutines(Date.now()), "name");
  expect(workspaces.map((w) => w.name)).toEqual([
    "infra",
    "mail",
    "news",
    NO_WORKSPACE,
  ]);
});
