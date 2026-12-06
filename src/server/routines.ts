// The routines of the machines, for the Routines pages (ROUTINES.org, "The
// pages"): GET /api/routines and the routes of the pages' actions.
//
// The server reads each machine's routines through a RoutinesBackend, keeps
// the last answer, and sends it to the pages as the change "routines",
// which the store keeps. It reads again each minute while a frame page is
// open, at each page's connect, at each GET, and after each action: a
// routine changes at its machine's tick, once a minute, and at Robert's
// actions. The backend is the one seam to the machine: machineRoutines runs
// `ama routine` there, and the tests and checks pass fixtureRoutinesBackend
// (fixtures/routines.ts).

import { errorMessage } from "../shared/errors.ts";
import type { RoutineView } from "../view/routines.ts";
import { findMachine } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { Store } from "./state.ts";

/** What GET /api/routines answers, and the change "routines" carries. */
export interface RoutinesJson {
  /** The routines of every machine that answered, each with its machine's label. */
  routines: RoutineView[];
  /**
   * The machines whose routines the server could not read, with why, and
   * when it read the routines that it still shows of each, or null for none.
   */
  errors: { machine: string; error: string; since: number | null }[];
  /** When the server read them, or 0 before the first read. */
  at: number;
}

/**
 * The machine's side of the pages: one function per read and per action.
 * Each action names the routine by its name on the target's machine.
 */
export interface RoutinesBackend {
  list(target: Target): Promise<RoutineView[]>;
  /** Robert's pause (P9), until a time or for good with null. */
  pause(target: Target, name: string, until: number | null): Promise<void>;
  /** The end of a pause, with or without a catch-up of the events that waited (P9). */
  resume(target: Target, name: string, catchUp: boolean): Promise<void>;
  /** A run now, with the events that wait, or a scheduled one. */
  run(target: Target, name: string): Promise<void>;
  /** The trial's switch (D26). */
  trial(target: Target, name: string, on: boolean): Promise<void>;
  /** Robert's answer to a script change that waits for him (P21, P25). */
  answer(
    target: Target,
    name: string,
    change: string,
    apply: boolean,
  ): Promise<void>;
  /** Robert read the routine's log book up to `until`. */
  read(target: Target, name: string, until: number): Promise<void>;
}

/**
 * The machines' routines through their `ama routine` commands, which each
 * machine's client runs (machine.ts, run): `list --json` prints a
 * RoutineView per line. A routine's name goes to the machine as a word of a
 * command, which act allows only for a name that the machine printed.
 */
export function machineRoutines(
  machines: ReadonlyMap<string, MachineClient>,
): RoutinesBackend {
  const routine = (target: Target, args: string[]) => {
    const machine = machines.get(target.id);
    if (!machine)
      throw new Error(`the machine ${target.label} is not followed`);
    return machine.run(["routine", ...args]);
  };
  const action = async (target: Target, args: string[]) => {
    await routine(target, args);
  };
  return {
    async list(target) {
      const out = await routine(target, ["list", "--json"]);
      return out
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as RoutineView);
    },
    pause: (target, name, until) =>
      action(target, [
        "pause",
        name,
        ...(until === null ? [] : ["--until", String(until)]),
      ]),
    resume: (target, name, catchUp) =>
      action(target, ["resume", name, ...(catchUp ? [] : ["--skip"])]),
    run: (target, name) => action(target, ["run", name]),
    trial: (target, name, on) =>
      action(target, ["trial", name, on ? "on" : "off"]),
    // lessismore: the sandbox worker builds the machine's answer to a script
    // change. Revisit when its command exists.
    answer: async () => {
      throw new Error("the machine has no command for a script change yet");
    },
    read: (target, name, until) =>
      action(target, ["read", name, "--until", String(until)]),
  };
}

/** A time in ms from a request's body: JSON reads 1e999 as Infinity. */
const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** How often the server reads the routines again while a page is open. */
const READ_MS = 60_000;

export const ROUTINE_ACTIONS = [
  "pause",
  "resume",
  "run",
  "trial",
  "answer",
  "read",
] as const;
export type RoutineAction = (typeof ROUTINE_ACTIONS)[number];

export class Routines {
  private json: RoutinesJson = { routines: [], errors: [], at: 0 };
  private readonly timer: ReturnType<typeof setInterval>;
  /** The number of the last read that started, and of the last one applied, so an older read never replaces a newer one. */
  private started = 0;
  private applied = 0;

  /** `watched` says whether a frame page is open, which the minute's read needs. */
  constructor(
    private readonly store: Store,
    private readonly targets: readonly Target[],
    private readonly backend: RoutinesBackend,
    watched: () => boolean = () => true,
  ) {
    this.timer = setInterval(() => {
      if (watched()) void this.load();
    }, READ_MS);
    void this.load();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** The last answer, as the stream sends it at a page's connect. */
  change(): { type: "routines"; routines: RoutinesJson } {
    return { type: "routines", routines: this.json };
  }

  /**
   * Reads every machine's routines, and tells the pages. A machine that does
   * not answer keeps the routines of its last read, as the overview keeps an
   * offline machine's agents, and its error says so.
   */
  async load(): Promise<RoutinesJson> {
    const n = ++this.started;
    const read = await Promise.all(
      this.targets.map(async (target) => {
        try {
          const views = await this.backend.list(target);
          return { views: views.map((v) => ({ ...v, machine: target.label })) };
        } catch (err) {
          const views = this.json.routines.filter(
            (r) => r.machine === target.label,
          );
          const since = views.length
            ? (this.json.errors.find((e) => e.machine === target.label)
                ?.since ?? this.json.at)
            : null;
          const error = errorMessage(err);
          return { views, error: { machine: target.label, error, since } };
        }
      }),
    );
    if (n < this.applied) return this.json;
    this.applied = n;
    this.json = {
      routines: read.flatMap((r) => r.views ?? []),
      errors: read.flatMap((r) => (r.error ? [r.error] : [])),
      at: Date.now(),
    };
    // Each read goes to the pages, also an unchanged one: their times, such
    // as the week's funnel and "Today", move with it.
    this.store.routinesChanged(this.json);
    return this.json;
  }

  /** GET /api/routines: reads anew. */
  async respond(req: Request): Promise<Response> {
    if (req.method !== "GET") return errorResponse(405, "Method not allowed");
    return Response.json(await this.load());
  }

  /** POST /api/routines/:machine/:name/:action, with the action's fields in the body, after checkAction. */
  async act(
    req: Request,
    params: { machine: string; name: string; action: string },
  ): Promise<Response> {
    const target = findMachine(this.targets, params.machine);
    if (!target) return errorResponse(404, `No machine ${params.machine}`);
    const action = ROUTINE_ACTIONS.find((a) => a === params.action);
    if (!action) return errorResponse(404, `No action ${params.action}`);
    if (
      !this.json.routines.some(
        (r) => r.machine === target.label && r.name === params.name,
      )
    )
      return errorResponse(404, `No routine ${params.name} on ${target.label}`);
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object")
      return errorResponse(400, "The body must be a JSON object");
    const call = this.call(target, params.name, action, body);
    if (typeof call === "string") return errorResponse(400, call);
    try {
      await call;
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    return Response.json(await this.load());
  }

  /** The backend's call for an action, or what the body lacks. */
  private call(
    target: Target,
    name: string,
    action: RoutineAction,
    body: Record<string, unknown>,
  ): Promise<void> | string {
    const b = this.backend;
    switch (action) {
      case "pause":
        if (body.until !== null && !isTime(body.until))
          return "until must be a time in ms or null";
        return b.pause(target, name, body.until);
      case "resume":
        return b.resume(target, name, body.catchUp === true);
      case "run":
        return b.run(target, name);
      case "trial":
        if (typeof body.on !== "boolean") return "on must be true or false";
        return b.trial(target, name, body.on);
      case "answer":
        if (typeof body.change !== "string" || typeof body.apply !== "boolean")
          return "change must be a text and apply true or false";
        return b.answer(target, name, body.change, body.apply);
      case "read":
        if (!isTime(body.until)) return "until must be a time in ms";
        return b.read(target, name, body.until);
    }
  }
}
