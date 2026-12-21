// Close-and-cleanup: Robert confirms, the agent gets the prompt "/cleanup",
// and the server closes the agent once its cleanup is done. See BRIEF.org,
// "Agent actions".
//
// The cleanup skill passes the cleanup on to the agent's workers, and the
// agent can wait for them at its input prompt. So the end of a turn alone
// does not mean done. Each end of a turn starts a check instead: the summaries' model reads
// the agent's recent messages and answers CLEANUP_DONE or
// CLEANUP_IN_PROGRESS. On CLEANUP_DONE the runner's close request closes
// the agent, if it did nothing during the check, and cancels its waits
// first. The pending closes go into
// the summaries file, so that a restart of the server keeps them: the new
// server waits for them again (restore). A check that ran during the
// restart runs again at the agent's next sight.

import { classifyCleanup } from "../ai/summary.ts";
import { errorMessage } from "../shared/errors.ts";
import type { MachineClient, Target } from "./machine.ts";
import {
  type RefreshClient,
  realClient,
  SUMMARIES_OFF,
  summaryModel,
} from "./refresh.ts";
import { type AgentView, type Store, summaryKey } from "./state.ts";

/** The calls a check makes. Tests pass fakes. */
export interface CleanupClient {
  readTranscript: RefreshClient["readTranscript"];
  classifyCleanup: typeof classifyCleanup;
}

export const realCleanupClient: CleanupClient = {
  readTranscript: realClient.readTranscript,
  classifyCleanup,
};

/** A close that waits for the agent's cleanup, as the summaries file keeps it. */
export interface SavedCleanup {
  /** The target's ID. */
  target: string;
  pane: string;
  /** The agent's summary key. */
  key: string;
  /** The ID of the page's request that started the wait, or null. */
  request: string | null;
  turns: number;
  session: string | null;
  /** A check ran or waited for a turn's end. */
  check: boolean;
}

/** A close that waits for the agent's cleanup. */
interface Pending {
  target: Target;
  pane: string;
  /** The agent's summary key, for the store's mark. */
  key: string;
  /** The ID of the page's request that started the wait, or null. */
  request: string | null;
  /** How many turns the agent ended, by its record. */
  turns: number;
  /** The conversation that the agent must still run when it closes. */
  session: string | null;
  /** Stops the running check, if any. */
  check: AbortController | null;
  /** A turn ended that no check saw yet: during the running check, or before the server's restart. */
  again: boolean;
}

export class Cleaner {
  /** By "<target ID> <pane ID>". */
  private readonly pending = new Map<string, Pending>();
  private readonly unlisten: () => void;

  constructor(
    private readonly store: Store,
    private readonly client: CleanupClient = realCleanupClient,
    /** The machine clients by target ID, for the runners' agents. */
    private readonly machines = new Map<string, MachineClient>(),
    /** Saves the summaries file, which holds the pending closes (saved). */
    private readonly save: () => void = () => {},
  ) {
    this.unlisten = store.listen((change) => {
      if (change.type !== "agents") return;
      for (const pane of change.remove) this.drop(`${change.target} ${pane}`);
      for (const view of change.upsert) this.saw(change.target, view);
    });
  }

  /**
   * Starts to wait for the agent's cleanup. The caller sends "/cleanup"
   * next. Returns false when the agent already cleans up for another
   * request than the page's `request`: the same ID is the page's resend.
   */
  watch(target: Target, view: AgentView, request: string | null): boolean {
    const id = `${target.id} ${view.record.id}`;
    const pending = this.pending.get(id);
    if (pending) return request !== null && pending.request === request;
    const key = summaryKey(target.id, view.record);
    this.pending.set(id, {
      target,
      pane: view.record.id,
      key,
      request,
      turns: view.record.runner.turns,
      session: view.record.conversation?.value ?? null,
      check: null,
      again: false,
    });
    this.mark(key, { checking: false, error: null });
    return true;
  }

  /** The pending closes, for the summaries file. */
  saved(): SavedCleanup[] {
    return [...this.pending.values()].map((p) => ({
      target: p.target.id,
      pane: p.pane,
      key: p.key,
      request: p.request,
      turns: p.turns,
      session: p.session,
      check: p.check !== null || p.again,
    }));
  }

  /** Waits again for the closes that the summaries file holds, at the server's start. */
  restore(saved: SavedCleanup[], targets: Target[]): void {
    for (const s of saved) {
      const target = targets.find((t) => t.id === s.target);
      if (!target) continue;
      const id = `${target.id} ${s.pane}`;
      if (this.pending.has(id)) continue;
      const { pane, key, request, turns, session } = s;
      this.pending.set(id, {
        target,
        pane,
        key,
        request,
        turns,
        session,
        check: null,
        again: s.check,
      });
      this.store.setCleanup(key, { checking: false, error: null });
    }
  }

  /** Ends the wait and leaves the agent open. */
  cancel(targetId: string, pane: string): void {
    this.drop(`${targetId} ${pane}`);
  }

  /** Stops the checks. The pending closes stay in the summaries file, for the next start. */
  stop(): void {
    this.unlisten();
    for (const p of this.pending.values()) p.check?.abort();
  }

  private drop(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.check?.abort();
    this.mark(p.key, null);
  }

  /** Marks the agent's cleanup in the store, and saves the pending closes. */
  private mark(key: string, cleanup: Parameters<Store["setCleanup"]>[1]): void {
    this.store.setCleanup(key, cleanup);
    this.save();
  }

  /** Each change of a waiting agent: an end of its turn starts a check. */
  private saw(targetId: string, view: AgentView): void {
    const id = `${targetId} ${view.record.id}`;
    const p = this.pending.get(id);
    if (!p) return;
    // Another conversation is another agent's work.
    if ((view.record.conversation?.value ?? null) !== p.session) {
      this.drop(id);
      return;
    }
    const turns = p.turns;
    p.turns = view.record.runner.turns;
    // The watch looks twice a second, so it can miss a short turn's
    // working. The record counts the turns that ended instead.
    const ended = p.again || p.turns > turns;
    // An idle agent waits for input: its turn is over.
    if (!ended || view.record.status !== "idle") return;
    if (p.check) p.again = true;
    else void this.check(p);
  }

  private async check(p: Pending): Promise<void> {
    const id = `${p.target.id} ${p.pane}`;
    const abort = new AbortController();
    p.check = abort;
    p.again = false;
    this.mark(p.key, { checking: true, error: null });
    let error: string | null = null;
    try {
      if (
        (await this.isDone(p, abort.signal)) &&
        this.pending.get(id) === p &&
        (await this.close(p))
      )
        return;
    } catch (err) {
      error = errorMessage(err);
    }
    // Cancelled, or its agent left, during the check. Or the server stops,
    // and the summaries file keeps the check as due.
    if (abort.signal.aborted || this.pending.get(id) !== p) return;
    p.check = null;
    this.mark(p.key, { checking: false, error });
    if (p.again) void this.check(p);
  }

  /** Asks the summaries' model. True when the cleanup is done and the agent did nothing during the check. */
  private async isDone(p: Pending, signal: AbortSignal): Promise<boolean> {
    const view = this.store.agent(p.target.id, p.pane);
    if (!view) return false;
    const model = summaryModel(this.store);
    if (!model) throw new Error(SUMMARIES_OFF);
    const seq = view.record.seq;
    const transcript = await this.client.readTranscript(
      view.record,
      p.target.ssh,
      signal,
    );
    if (!transcript.excerpt) {
      throw new Error("the agent has no transcript yet");
    }
    const state = await this.client.classifyCleanup(
      { agent: view.record, text: transcript.excerpt },
      model,
      signal,
    );
    return (
      state === "CLEANUP_DONE" &&
      this.store.agent(p.target.id, p.pane)?.record.seq === seq
    );
  }

  /**
   * Cancels the agent's waits, which a close-and-cleanup ends (S22), and
   * closes the agent through its runner. An agent is its ID for life, so
   * this needs no check. Returns false when the cleanup was cancelled or the
   * agent got work during the cancel of its waits.
   */
  private async close(p: Pending): Promise<boolean> {
    const machine = this.machines.get(p.target.id);
    if (!machine) throw new Error("the machine has no client");
    const record = this.store.agent(p.target.id, p.pane)?.record;
    if (record?.runner.waits?.length) {
      await machine.run(["wait", "cancel", "--agent", p.pane]);
      // Cancelled, or the agent got work, during the cancel.
      const now = this.store.agent(p.target.id, p.pane)?.record;
      if (
        this.pending.get(`${p.target.id} ${p.pane}`) !== p ||
        now?.seq !== record.seq
      )
        return false;
    }
    const answer = await machine.call(p.pane, {
      type: "close",
      id: crypto.randomUUID(),
      at: Date.now(),
    });
    if (!answer.ok) throw new Error(`${answer.message ?? answer.error}`);
    this.drop(`${p.target.id} ${p.pane}`);
    return true;
  }
}
