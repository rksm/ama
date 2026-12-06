// What the tick hands to parts that other steps of ROUTINES.org build. Each
// function has the simplest behavior that works today, and its step's
// worker fills it in:
//
// - triage (step 5, worker routines-triage): one label per event
// - tell (step 7, messages.ts): a message to Robert, by Telegram; also a
//   run's `ama routine tell` from its outbox (P26)
// - digest (step 7, messages.ts): the day's digest, once per tick of the machine
// - action (step 6, worker routines-sandbox): a run's `ama routine once`,
//   its intent and its result, from its outbox (P8, P26)
// - change (step 6, worker routines-sandbox): a run's `ama routine change`
//   from its outbox (D14, P21, P26)
// - ensureListener (steps 3 and 9, worker routines-timer): the listener's unit
//
// The tick hands each outbox request over after a strict parse (outbox.ts),
// and removes its file once the seam returns: a seam that throws gets the
// same request again at the next tick.

import type {
  RoutineEvent,
  RoutineSettings,
  TellReason,
} from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import { type DigestMachine, sendDigest, tellRobert } from "./messages.ts";
import type { OutboxRequest } from "./outbox.ts";
import { addLines, addLog } from "./store.ts";

/** One routine, as the tick knows it while it holds the routine's lock. */
export interface RoutineContext {
  name: string;
  session: string;
  /** The routine's folder in the machine's repo. */
  folder: string;
  /** The folder of ama's record of it. */
  state: string;
  env: Env;
}

export interface Seams {
  /**
   * The triage's label for an event (P24), or null when no triage ran, which
   * lets the event pass. The tick calls it only for a routine with a triage,
   * one event at a time.
   */
  triage(
    routine: RoutineContext,
    triage: NonNullable<RoutineSettings["gate"]["triage"]>,
    event: RoutineEvent,
  ): Promise<string | null>;
  /**
   * Tells Robert a message. A message with a key tells once per routine: a
   * run's `ama routine tell`, and an urgent event's title.
   */
  tell(
    routine: RoutineContext,
    message: {
      why: TellReason;
      text: string;
      run: number | null;
      key?: string;
    },
  ): Promise<void>;
  /** Sends the machine's digest of the day when it is due. */
  digest(machine: DigestMachine): Promise<void>;
  /** Takes a run's outside action: its intent before the command, or its result after. */
  action(
    routine: RoutineContext,
    run: number,
    request: Extract<OutboxRequest, { kind: "intent" | "result" }>,
  ): Promise<void>;
  /** Takes a run's request to change a script. */
  change(
    routine: RoutineContext,
    run: number,
    request: Extract<OutboxRequest, { kind: "change" }>,
  ): Promise<void>;
  /**
   * Starts the routine's listener (its program `listen`) when it does not
   * run, as ensureListener(session, routine, folder, record, env) of the
   * worker routines-timer does: whether it ran on, started now, or ended,
   * with its last lines. An end counts as a failed check.
   */
  ensureListener(
    routine: RoutineContext,
  ): Promise<"runs" | "started" | { ended: string }>;
}

export const SEAMS: Seams = {
  // Today every event passes.
  async triage() {
    return null;
  },
  tell: (routine, message) => tellRobert(routine, message),
  digest: (machine) => sendDigest(machine),
  // Today the intent and the result only go into actions.jsonl.
  async action(routine, run, request) {
    await addLines(routine.state, "actions.jsonl", [{ run, ...request }]);
  },
  // Today the request waits for Robert in the log book (P25).
  async change(routine, run, request) {
    await addLog(routine.state, [
      {
        at: Date.now(),
        routine: routine.name,
        kind: "asks",
        change: `r${run}-${request.at}`,
        file: request.file,
        reason: request.reason,
      },
    ]);
    // Step 6's approver tells only on its no, or without an approver (P25).
    await tellRobert(routine, {
      why: "change",
      text: `${routine.name} run ${run} asks to change ${request.file}: ${request.reason}`,
      run,
      key: `change r${run} ${request.at}`,
    });
  },
  // Today no listener runs, and none ends.
  async ensureListener() {
    return "runs";
  },
};
