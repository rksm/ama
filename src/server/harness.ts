// "Compact first" of a harness switch (BRIEF.org, "The harness switch"): the agent's
// own harness compacts in a turn of its own, from the prompt "/compact", and
// the server sends the runner's request harness once that turn has ended.
// The route in requests.ts sends the prompt, and the Switcher waits.
//
// The compaction is the agent's own turn, so the server asks no model here.
// Claude Code and Codex take "/compact" as a prompt through the runner, and
// so does the fake harness, whose plain prompt ends its turn at once. Pi's
// RPC mode sends "/compact" to the model as text: only its own RPC command
// compacts, which the runner's Pi adapter does not send. So a Pi agent gets
// no "Compact first".
//
// Codex ends a compaction without an end of a turn, so the turn count does
// not see it. The record's seq does: a turn's start and its end raise it by
// one each (setActivity in src/runner/runner.ts).

import type { Counts } from "../conversation/received.ts";
import type { Harness } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import type { MachineClient, Target } from "./machine.ts";
import { type AgentView, type Store, summaryKey } from "./state.ts";

/**
 * The answer of GET harness: what the confirmation of a switch to a
 * profile, a model, and an effort names.
 */
export interface SwitchPlan {
  /** What the next model gets (receivedConversation), or null when the agent cannot switch now. */
  counts: Counts | null;
  /** The tokens of the received conversation and the next harness's own part, or null. */
  estimate: number | null;
  /** The next model's window, as a record named it (Store.modelWindow), or null. */
  window: number | null;
  /** The estimate is over 90% of the window, where Codex compacts by itself: the dialog offers "Compact first". */
  tooLarge: boolean;
  /** The agent's own harness compacts through its runner (COMPACTS), so "Compact first" can run. */
  canCompact: boolean;
  /** What the harness runs in the background, which the switch ends. */
  background: string[];
  /**
   * The agent's permission mode after the switch, as the runner sets it
   * (switchedMode in src/runner/profiles.ts): the next profile's, but plan
   * stays plan where the next harness has it. Null when the next profile
   * names none, as Pi's default profile.
   */
  permissionMode: string | null;
  /**
   * The agent holds nothing yet, so the next harness starts as for a new
   * agent (D21), and the page switches without the confirmation.
   */
  empty: boolean;
  /** Why the agent cannot switch now, such as a turn that runs (D8), or null. */
  refused: string | null;
}

/** The harnesses that compact on the prompt "/compact" through the runner. */
export const COMPACTS: ReadonlySet<Harness> = new Set([
  "claude",
  "codex",
  "fake",
]);

/** A harness switch after a compaction, from its start in the route on. */
interface Slot {
  /** The agent's summary key. */
  key: string;
  target: Target;
  pane: string;
  /** The ID of the page's request, so that its resend answers as the first. */
  request: string | null;
}

/** A switch whose prompt "/compact" the runner took. */
interface Waiting extends Slot {
  /** The switch waits for the compaction, runs, or failed after it. */
  phase: "compacting" | "switching" | "failed";
  /** The ID of the prompt "/compact". */
  prompt: string;
  /** The record's seq before that prompt. */
  seq: number;
  /** The runner's request harness, without its time, which the send sets. */
  harness: Record<string, unknown> & { id: string; profile: { name: string } };
}

/** A switch whose route runs its checks and sends "/compact", or a Waiting. */
export type Pending = (Slot & { phase: "starting" }) | Waiting;

/**
 * The harness switches that wait for a compaction, and those that failed
 * after one, whose reason the agent's view shows until a cancel or the next
 * switch. Each holds the agent from the route's first check on, so a second
 * switch waits for it. A stop, and a dequeue of the prompt "/compact", end
 * the wait (requests.ts). They follow the agents that the store shows, as
 * the cleaner does, so hiding the sub-agents ends their waits too.
 * lessismore: the end of the turn after the prompt counts as the end of
 * the compaction, also when the compaction failed, or when a turn of the
 * agent's own started and ended in the moment before the prompt, and when
 * the store saw the queue without "/compact" before a dequeue's answer. A
 * direct switch holds no slot, so one whose model list was still running
 * can go out while a Compact first of another window compacts. A resend of
 * the page answers "compacting" while the first request still runs its
 * checks, which can fail, and after the switch went through it gets the
 * refusal of the agent's own profile. And the switches live in memory
 * alone: a restart of the server drops them, and a resend of the page
 * after the restart waits for the next turn. Robert then switches again.
 * Revisit when a switch goes out without its compaction, or a resend
 * fails, in real use.
 */
export class Switcher {
  /** By the agent's summary key. */
  private readonly pending = new Map<string, Pending>();
  private readonly unlisten: () => void;

  constructor(
    private readonly store: Store,
    /** The machine clients by target ID. */
    private readonly machines: Map<string, MachineClient>,
  ) {
    this.unlisten = store.listen((change) => {
      if (change.type !== "agents") return;
      for (const pane of change.remove) this.drop(`${change.target} ${pane}`);
      for (const view of change.upsert) this.saw(change.target, view);
    });
  }

  /** The agent's harness switch after a compaction, in any phase, or undefined. */
  of(target: Target, view: AgentView): Pending | undefined {
    return this.pending.get(summaryKey(target.id, view.record));
  }

  /**
   * Holds the agent for the route's Compact first, which calls wait or
   * release next. It replaces the reason of a switch that failed.
   */
  start(target: Target, view: AgentView, request: string | null): Pending {
    const key = summaryKey(target.id, view.record);
    const pane = view.record.id;
    const slot: Pending = { key, target, pane, request, phase: "starting" };
    this.pending.set(key, slot);
    return slot;
  }

  /** The slot still holds the agent: no stop or cancel came. */
  holds(slot: Pending): boolean {
    return this.pending.get(slot.key) === slot;
  }

  /**
   * Waits for the compaction of the prompt `prompt`, which the runner took
   * after the record's `seq`, and then sends `harness`. False when a stop
   * or a cancel ended the slot meanwhile.
   */
  wait(
    slot: Pending,
    then: Pick<Waiting, "prompt" | "seq" | "harness">,
  ): boolean {
    if (!this.holds(slot)) return false;
    const { key } = slot;
    this.pending.set(key, { ...slot, ...then, phase: "compacting" });
    // The view that this mark sends is one that saw sees too, so a
    // compaction that ended already starts the switch.
    this.store.setSwitch(key, {
      profile: then.harness.profile.name,
      error: null,
    });
    return true;
  }

  /** Ends a slot that the route did not turn into a wait. */
  release(slot: Pending): void {
    if (this.holds(slot)) this.pending.delete(slot.key);
  }

  /** Ends the wait, or drops the reason of a switch that failed. */
  cancel(target: Target, view: AgentView): void {
    this.drop(summaryKey(target.id, view.record));
  }

  stop(): void {
    this.unlisten();
  }

  private drop(key: string): void {
    if (!this.pending.delete(key)) return;
    this.store.setSwitch(key, null);
  }

  /**
   * Each change of a waiting agent. The compaction's turn has ended once
   * the agent is idle with an empty queue, and its turn raised seq twice.
   * A prompt that came meanwhile runs first. A prompt "/compact" that the
   * harness did not take stays held in the queue, and fails the switch.
   */
  private saw(targetId: string, view: AgentView): void {
    const key = summaryKey(targetId, view.record);
    const p = this.pending.get(key);
    if (p?.phase !== "compacting") return;
    const { status, seq, runner } = view.record;
    if (runner.queue.some((q) => q.id === p.prompt && q.held)) {
      this.failed(p, "the harness did not take /compact");
      return;
    }
    if (status !== "idle" || runner.queue.length > 0 || seq < p.seq + 2) {
      return;
    }
    p.phase = "switching";
    void this.send(p);
  }

  /** Sends the switch, and leaves its refusal on the agent's view. */
  private async send(p: Waiting): Promise<void> {
    let error: string | null;
    try {
      const machine = this.machines.get(p.target.id);
      if (!machine) throw new Error("the machine has no client");
      const answer = await machine.call(p.pane, {
        ...p.harness,
        at: Date.now(),
      });
      error = answer.ok ? null : `${answer.message ?? answer.error}`;
    } catch (err) {
      error = errorMessage(err);
    }
    // Cancelled, or its agent left, during the send.
    if (this.pending.get(p.key) !== p) return;
    if (error === null) this.drop(p.key);
    else this.failed(p, error);
  }

  private failed(p: Waiting, error: string): void {
    p.phase = "failed";
    this.store.setSwitch(p.key, { profile: p.harness.profile.name, error });
  }
}
