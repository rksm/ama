import { afterEach, expect, test } from "bun:test";
import type {
  HerdrAgent,
  HerdrWorkspace,
  Subscription,
  Target,
} from "../herdr/client.ts";
import { follow, type HerdrClient } from "./live.ts";
import { Store } from "./state.ts";

const target: Target = { id: "local", label: "storm", ssh: null };

/** A Herdr session in memory. It records the calls the loop makes. */
class FakeHerdr implements HerdrClient {
  workspaces: HerdrWorkspace[] = [
    { workspace_id: "w1", label: "first", number: 1 },
  ];
  agents: HerdrAgent[] = [agent("w1:p1", "idle", 1)];
  calls: string[] = [];
  /** The next subscribe calls fail with these errors. */
  failures: string[] = [];
  /** When set, every snapshot fails with this error. */
  snapshotFailure: string | undefined;
  onEvent = () => {};
  private endSubscription = (_reason: string) => {};

  async snapshot() {
    this.calls.push("snapshot");
    if (this.snapshotFailure) throw new Error(this.snapshotFailure);
    const tabs = [{ tab_id: "w1:t1", label: "1" }];
    return { workspaces: this.workspaces, tabs, agents: this.agents };
  }

  async listAgents() {
    this.calls.push("list");
    return this.agents;
  }

  async subscribe(
    _target: Target,
    _types: string[],
    onEvent: () => void,
  ): Promise<Subscription> {
    this.calls.push("subscribe");
    const failure = this.failures.shift();
    if (failure) throw new Error(failure);
    this.onEvent = onEvent;
    const ended = Promise.withResolvers<string>();
    this.endSubscription = ended.resolve;
    return {
      ended: ended.promise,
      close: () => {
        this.calls.push("close");
        // Like a killed bridge, the stream ends a moment after close().
        setTimeout(() => ended.resolve("closed"), 1);
      },
    };
  }

  /** Ends the stream as Herdr does when this reader falls behind. */
  loseEvents() {
    this.endSubscription("events_lost: subscriber fell behind");
  }
}

function agent(
  paneId: string,
  status: HerdrAgent["agent_status"],
  seq: number,
): HerdrAgent {
  return {
    pane_id: paneId,
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "claude",
    agent_status: status,
    state_change_seq: seq,
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 2_000; Date.now() < deadline; ) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let stopFollowing = () => {};
afterEach(() => stopFollowing());

function start(herdr: FakeHerdr) {
  const store = new Store(7, [target]);
  const follower = follow(target, store, herdr, { pollMs: 20, retryMs: 10 });
  stopFollowing = follower.stop;
  const view = () => store.state().targets[0];
  const statusOf = (paneId: string) =>
    view()?.agents.find((a) => a.herdr.pane_id === paneId)?.herdr.agent_status;
  return { view, statusOf };
}

test("subscribes first, then loads the snapshot and goes online", async () => {
  const herdr = new FakeHerdr();
  const { view, statusOf } = start(herdr);

  await waitFor(() => view()?.status === "online", "online");
  expect(herdr.calls.slice(0, 2)).toEqual(["subscribe", "snapshot"]);
  expect(view()?.workspaces.map((w) => w.label)).toEqual(["first"]);
  expect(statusOf("w1:p1")).toBe("idle");
});

test("an event reloads the snapshot", async () => {
  const herdr = new FakeHerdr();
  const { view, statusOf } = start(herdr);
  await waitFor(() => view()?.status === "online", "online");

  herdr.agents = [...herdr.agents, agent("w1:p2", "working", 1)];
  herdr.onEvent();

  await waitFor(() => statusOf("w1:p2") === "working", "the new agent");
  expect(herdr.calls.filter((c) => c === "snapshot").length).toBe(2);
});

test("polling picks up a status change without any event", async () => {
  const herdr = new FakeHerdr();
  const { view, statusOf } = start(herdr);
  await waitFor(() => view()?.status === "online", "online");

  herdr.agents = [agent("w1:p1", "blocked", 2)];

  await waitFor(() => statusOf("w1:p1") === "blocked", "the status change");
  expect(herdr.calls).toContain("list");
  expect(view()?.agents[0]?.lastActivity).not.toBeNull();
});

test("after events_lost it subscribes again and reloads", async () => {
  const herdr = new FakeHerdr();
  const { view, statusOf } = start(herdr);
  await waitFor(() => view()?.status === "online", "online");

  herdr.agents = [agent("w1:p1", "working", 2)];
  herdr.loseEvents();

  await waitFor(() => view()?.status === "connecting", "reconnecting");
  expect(view()?.error).toContain("events_lost");
  await waitFor(() => view()?.status === "online", "online again");
  expect(herdr.calls.filter((c) => c === "subscribe").length).toBe(2);
  expect(herdr.calls.lastIndexOf("subscribe")).toBeLessThan(
    herdr.calls.lastIndexOf("snapshot"),
  );
  expect(statusOf("w1:p1")).toBe("working");
});

test("an unreachable target shows its error and retries until it connects", async () => {
  const herdr = new FakeHerdr();
  herdr.failures = ["ssh: no route to host", "ssh: no route to host"];
  const { view } = start(herdr);

  await waitFor(() => view()?.status === "offline", "offline");
  expect(view()?.error).toBe("ssh: no route to host");
  expect(view()?.retryAt).toBeGreaterThan(Date.now() - 1_000);

  await waitFor(() => view()?.status === "online", "online");
  expect(herdr.calls.filter((c) => c === "subscribe").length).toBe(3);
  expect(view()?.error).toBeNull();
});

test("stop closes the subscription and ends the polling", async () => {
  const herdr = new FakeHerdr();
  const { view } = start(herdr);
  await waitFor(() => view()?.status === "online", "online");

  stopFollowing();
  await Bun.sleep(10);
  const calls = herdr.calls.length;
  await Bun.sleep(60);

  expect(herdr.calls).toContain("close");
  expect(herdr.calls.length).toBe(calls);
});

test("stop during the retry wait ends the loop", async () => {
  const herdr = new FakeHerdr();
  herdr.failures = Array(10).fill("ssh: no route to host");
  const { view } = start(herdr);
  await waitFor(() => view()?.status === "offline", "offline");

  stopFollowing();
  const calls = herdr.calls.length;
  await Bun.sleep(100);

  expect(herdr.calls.length).toBe(calls);
});

test("a failing read backs off, though the closed subscription ends later", async () => {
  const herdr = new FakeHerdr();
  herdr.snapshotFailure = "snapshot broke";
  const { view } = start(herdr);

  await Bun.sleep(200);

  expect(view()?.error).toBe("snapshot broke");
  // The waits are 10, 20, 40, and 80 ms, so 5 attempts fit in 200 ms. The
  // limit allows one more for a slow machine; without backoff there are hundreds.
  const attempts = herdr.calls.filter((c) => c === "subscribe").length;
  expect(attempts).toBeLessThanOrEqual(6);
});
