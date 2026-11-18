// Close-and-cleanup: Robert confirms, the agent gets the prompt "/cleanup",
// and the server closes the agent once its cleanup is done. See BRIEF.org,
// "Agent actions".
//
// The cleanup skill passes the cleanup on to the agent's workers, and the
// agent can wait for them at its input prompt. So Herdr's idle alone does not
// mean done. Each end of a turn starts a check instead: Codex reads the
// agent's recent messages and answers CLEANUP_DONE or CLEANUP_IN_PROGRESS.
// On CLEANUP_DONE the pane closes, if the agent did nothing during the
// check. A runner's agent closes through its runner's close request
// instead. The pending closes live in memory only, so a restart drops them
// and leaves their agents open.

import { classifyCleanup } from "../ai/summary.ts";
import {
  type AgentStatus,
  errorMessage,
  type Target,
} from "../herdr/client.ts";
import { type ActionClient, closePlan } from "./actions.ts";
import type { MachineClient } from "./machine.ts";
import {
  codexOptions,
  type RefreshClient,
  realClient,
  SUMMARIES_OFF,
} from "./refresh.ts";
import { type AgentView, type Store, summaryKey } from "./state.ts";

/** The calls a check makes. Tests pass fakes. */
export interface CleanupClient {
  readTranscript: RefreshClient["readTranscript"];
  readRecent: RefreshClient["readRecent"];
  classifyCleanup: typeof classifyCleanup;
}

export const realCleanupClient: CleanupClient = {
  readTranscript: realClient.readTranscript,
  readRecent: realClient.readRecent,
  classifyCleanup,
};

/** A close that waits for the agent's cleanup. */
interface Pending {
  target: Target;
  pane: string;
  /** The agent's summary key, for the store's mark. */
  key: string;
  /** A runner's agent, which its runner closes. */
  runner: boolean;
  /** How many turns a runner's agent ended, by its record. */
  turns: number;
  /** What the pane must still hold when it closes. */
  agent: string | null;
  session: string | null;
  /** Herdr's state at the last change seen. */
  status: AgentStatus;
  /** Stops the running check, if any. */
  check: AbortController | null;
  /** A turn ended during the running check. */
  again: boolean;
}

/** The states in which the agent waits for input: its turn is over. */
const TURN_OVER: readonly AgentStatus[] = ["idle", "done"];

export class Cleaner {
  /** By "<target ID> <pane ID>". */
  private readonly pending = new Map<string, Pending>();
  private readonly unlisten: () => void;

  constructor(
    private readonly store: Store,
    private readonly actions: Pick<ActionClient, "snapshot" | "closePane">,
    private readonly client: CleanupClient = realCleanupClient,
    /** The machine clients by target ID, for the runners' agents. */
    private readonly machines = new Map<string, MachineClient>(),
  ) {
    this.unlisten = store.listen((change) => {
      if (change.type !== "agents") return;
      for (const pane of change.remove) this.drop(`${change.target} ${pane}`);
      for (const view of change.upsert) this.saw(change.target, view);
    });
  }

  /**
   * Starts to wait for the agent's cleanup. The caller sends "/cleanup"
   * next. Returns false when the agent already cleans up.
   */
  watch(target: Target, view: AgentView): boolean {
    const id = `${target.id} ${view.herdr.pane_id}`;
    if (this.pending.has(id)) return false;
    const key = summaryKey(target.id, view.herdr);
    this.pending.set(id, {
      target,
      pane: view.herdr.pane_id,
      key,
      runner: view.herdr.runner !== undefined,
      turns: view.herdr.runner?.turns ?? 0,
      agent: view.herdr.agent ?? null,
      session: view.herdr.agent_session?.value ?? null,
      status: view.herdr.agent_status,
      check: null,
      again: false,
    });
    this.store.setCleanup(key, { checking: false, error: null });
    return true;
  }

  /** Ends the wait and leaves the agent open. */
  cancel(targetId: string, pane: string): void {
    this.drop(`${targetId} ${pane}`);
  }

  stop(): void {
    this.unlisten();
    for (const id of [...this.pending.keys()]) this.drop(id);
  }

  private drop(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.check?.abort();
    this.store.setCleanup(p.key, null);
  }

  /** Each change of a waiting agent: an end of its turn starts a check. */
  private saw(targetId: string, view: AgentView): void {
    const id = `${targetId} ${view.herdr.pane_id}`;
    const p = this.pending.get(id);
    if (!p) return;
    // Another agent session in the pane is another agent.
    if ((view.herdr.agent_session?.value ?? null) !== p.session) {
      this.drop(id);
      return;
    }
    const before = p.status;
    const turns = p.turns;
    p.status = view.herdr.agent_status;
    p.turns = view.herdr.runner?.turns ?? 0;
    // The watch looks twice a second, so it can miss a short turn's
    // working. A runner's record counts the turns that ended instead.
    const ended = p.runner ? p.turns > turns : !TURN_OVER.includes(before);
    if (!ended || !TURN_OVER.includes(p.status)) return;
    if (p.check) p.again = true;
    else void this.check(p);
  }

  private async check(p: Pending): Promise<void> {
    const id = `${p.target.id} ${p.pane}`;
    const abort = new AbortController();
    p.check = abort;
    p.again = false;
    this.store.setCleanup(p.key, { checking: true, error: null });
    let error: string | null = null;
    try {
      if ((await this.isDone(p, abort.signal)) && this.pending.get(id) === p) {
        await this.close(p);
        return;
      }
    } catch (err) {
      error = errorMessage(err);
    }
    // Cancelled, or its agent left, during the check.
    if (this.pending.get(id) !== p) return;
    p.check = null;
    this.store.setCleanup(p.key, { checking: false, error });
    if (p.again) void this.check(p);
  }

  /** Asks Codex. True when the cleanup is done and the agent did nothing during the check. */
  private async isDone(p: Pending, signal: AbortSignal): Promise<boolean> {
    const view = this.store.agent(p.target.id, p.pane);
    if (!view) return false;
    const codex = codexOptions(this.store);
    if (!codex) throw new Error(SUMMARIES_OFF);
    const seq = view.herdr.state_change_seq;
    const transcript = await this.client.readTranscript(
      view.herdr,
      p.target.ssh,
      signal,
    );
    // A runner's agent has no pane to read instead.
    if (!transcript.excerpt && view.herdr.runner) {
      throw new Error("the agent has no transcript yet");
    }
    const text =
      transcript.excerpt ?? (await this.client.readRecent(p.target, p.pane));
    const state = await this.client.classifyCleanup(
      {
        agent: view.herdr,
        text,
        from: transcript.excerpt ? "transcript" : "pane",
      },
      codex,
      signal,
    );
    return (
      state === "CLEANUP_DONE" &&
      this.store.agent(p.target.id, p.pane)?.herdr.state_change_seq === seq
    );
  }

  /**
   * Closes the pane while it holds the same agent. Its tab and workspace go
   * with it when the cleanup left them with nothing else, as Robert agreed
   * in the confirmation. A runner's agent is its ID for life, so its runner
   * closes it without a check.
   */
  private async close(p: Pending): Promise<void> {
    if (p.runner) {
      const machine = this.machines.get(p.target.id);
      if (!machine) throw new Error("the machine has no client");
      const answer = await machine.call(p.pane, {
        type: "close",
        id: crypto.randomUUID(),
        at: Date.now(),
      });
      if (!answer.ok) throw new Error(`${answer.message ?? answer.error}`);
      this.drop(`${p.target.id} ${p.pane}`);
      return;
    }
    const plan = closePlan(await this.actions.snapshot(p.target), p.pane, null);
    if (plan?.agent !== p.agent || plan.session !== p.session) {
      throw new Error(`pane ${p.pane} holds another agent; nothing was closed`);
    }
    // The closed list notes that the dashboard closed it.
    this.store.setClosing(p.target.id, p.pane, true);
    try {
      await this.actions.closePane(p.target, p.pane);
    } catch (err) {
      this.store.setClosing(p.target.id, p.pane, false);
      throw err;
    }
    this.drop(`${p.target.id} ${p.pane}`);
  }
}
