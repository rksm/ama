import { expect, test } from "bun:test";
import {
  bridgeCommand,
  HerdrError,
  listAgents,
  readPane,
  readRecentText,
  request,
  revealAgent,
  subscribe,
  type Target,
} from "./client.ts";

/**
 * A target whose "SSH prefix" is a shell script, so the tests run the real
 * process handling without SSH or Herdr. The script gets the remote command
 * as $1 and reads the request line from stdin.
 */
function fakeMachine(script: string): Target {
  return {
    id: "m",
    label: "fake",
    session: "s",
    ssh: ["sh", "-c", `read -r request; ${script}`, "fake-ssh"],
  };
}

test("the bridge runs locally, or through SSH with a quoted session", () => {
  expect(bridgeCommand({ id: "local", label: "storm", ssh: null })).toEqual([
    "herdr",
    "remote-api-bridge",
  ]);
  expect(
    bridgeCommand({ id: "local", label: "storm", session: "test", ssh: null }),
  ).toEqual(["herdr", "--session", "test", "remote-api-bridge"]);
  expect(
    bridgeCommand({ id: "m", label: "m", session: "it's", ssh: ["ssh", "m"] }),
  ).toEqual(["ssh", "m", `exec herdr --session 'it'\\''s' remote-api-bridge`]);
});

test("a request returns the reply's result", async () => {
  const machine = fakeMachine(
    `echo '{"id":"agent.list","result":{"type":"agent_list","agents":[{"pane_id":"w1:p1"}]}}'`,
  );
  expect(await listAgents(machine)).toEqual([{ pane_id: "w1:p1" } as never]);
});

test("every pane read is ANSI, and only a read of recent lines asks for a line count", async () => {
  // The fake answers whether the request line held a line count, and
  // "text" for a read that is not ANSI.
  const machine = fakeMachine(
    `case "$request" in *'"ansi"'*) ;; *) echo '{"id":"agent.read","result":{"type":"pane_read","read":{"text":"text"}}}'; exit;; esac
case "$request" in *'"lines"'*) t=counted;; *) t=uncounted;; esac
echo '{"id":"agent.read","result":{"type":"pane_read","read":{"text":"'$t'"}}}'`,
  );
  expect(await readPane(machine, "w1:p1", "recent")).toBe("counted");
  expect(await readPane(machine, "w1:p1", "recent_unwrapped")).toBe(
    "uncounted",
  );
  expect(await readPane(machine, "w1:p1", "visible")).toBe("uncounted");
});

test("a summary's pane read asks for ANSI and drops the colors", async () => {
  // The fake answers colored text only to an ANSI read of the recent lines.
  const machine = fakeMachine(
    `case "$request" in *'"recent_unwrapped"'*'"ansi"'*|*'"ansi"'*'"recent_unwrapped"'*) t='\\u001b[1m\\u001b[38;5;33mblue\\u001b[0m plain';; *) t=wrong;; esac
echo '{"id":"agent.read","result":{"type":"pane_read","read":{"text":"'"$t"'"}}}'`,
  );
  expect(await readRecentText(machine, "w1:p1")).toBe("blue plain");
});

test("an error reply becomes a HerdrError", async () => {
  const machine = fakeMachine(
    `echo '{"id":"x","error":{"code":"not_found","message":"pane not found"}}'`,
  );
  const error = await request(machine, "agent.read").catch((e) => e);
  expect(error).toBeInstanceOf(HerdrError);
  expect((error as HerdrError).code).toBe("not_found");
});

test("a reveal falls back to a focus only on a Herdr without agent.reveal", async () => {
  const agent = `{"id":"x","result":{"type":"agent_info"}}`;
  const unknown = `{"id":"x","error":{"code":"invalid_request","message":"unknown variant"}}`;
  const missing = `{"id":"x","error":{"code":"agent_not_found","message":"no agent"}}`;
  // A fake Herdr that answers agent.reveal with `reveal`, and agent.focus with `focus`.
  const herdr = (reveal: string, focus: string) =>
    fakeMachine(
      `case "$request" in *'"agent.reveal"'*) echo '${reveal}';; *) echo '${focus}';; esac`,
    );
  await revealAgent(herdr(agent, missing), "w1:p1");
  await revealAgent(herdr(unknown, agent), "w1:p1");
  await expect(revealAgent(herdr(missing, agent), "w1:p1")).rejects.toThrow(
    "agent_not_found",
  );
});

test("a bridge that fails reports the last line of its stderr", async () => {
  const machine = fakeMachine(
    `echo 'debug noise' >&2; echo 'ssh: connect to host tuxedo port 22: No route to host' >&2; exit 255`,
  );
  await expect(request(machine, "ping")).rejects.toThrow(
    "ssh: connect to host tuxedo port 22: No route to host",
  );
});

test("a bridge that closes stdout but keeps running is killed", async () => {
  const machine = fakeMachine(`echo 'stuck' >&2; exec 1>&-; exec sleep 30`);
  await expect(request(machine, "ping")).rejects.toThrow("stuck");
});

test("a subscription passes on events until Herdr ends it", async () => {
  const machine = fakeMachine(`
    echo '{"id":"subscribe","result":{"type":"subscription_started"}}'
    echo '{"event":"pane_created","data":{}}'
    echo '{"event":"pane_closed","data":{}}'
    echo '{"id":"subscribe","error":{"code":"events_lost","message":"subscriber fell behind"}}'
    exec sleep 30`);
  let events = 0;
  const subscription = await subscribe(machine, ["pane.created"], () => {
    events++;
  });

  expect(await subscription.ended).toBe("events_lost: subscriber fell behind");
  expect(events).toBe(2);
});

test("a subscription that Herdr rejects fails to start", async () => {
  const machine = fakeMachine(
    `echo '{"id":"subscribe","error":{"code":"invalid_params","message":"bad type"}}'; exec sleep 30`,
  );
  await expect(subscribe(machine, ["nope"], () => {})).rejects.toThrow(
    "invalid_params: bad type",
  );
});

test("closing a subscription ends its bridge", async () => {
  const machine = fakeMachine(`
    echo '{"id":"subscribe","result":{"type":"subscription_started"}}'
    exec sleep 30`);
  const subscription = await subscribe(machine, ["pane.created"], () => {});
  subscription.close();
  expect(await subscription.ended).toMatch(/exited|signal|code/);
});
