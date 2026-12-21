import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Closed } from "../runner/record.ts";
import { record } from "./fixtures/record.ts";
import type { MachineClient, Target } from "./machine.ts";
import { agentOf } from "./records.ts";
import {
  removeScratchFolder,
  scratchFolder,
  startScratchAgent,
} from "./scratch.ts";
import { Store } from "./state.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-scratch-test-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const closed = (by: Closed["by"]): Closed => ({
  at: 0,
  by,
  reason: "",
  turn: false,
  call: null,
});

test("scratch-dir counts ~/ from the home folder", () => {
  expect(scratchFolder("~/s")).toBe(join(homedir(), "s"));
  expect(scratchFolder("/tmp/s")).toBe("/tmp/s");
});

test("only a close on request deletes the agent's own scratch folder, with its files", async () => {
  const folder = join(dir, "a1");
  mkdirSync(join(folder, "sub"), { recursive: true });
  writeFileSync(join(folder, "sub", "notes.txt"), "x");
  // The agent's waits end just before its folder goes (S28), and a failed
  // end keeps the folder.
  const ends: string[] = [];
  let fail = true;
  const endWaits = async () => {
    ends.push("a1");
    if (fail) throw new Error("no ama wait");
  };
  // A reboot's close keeps it for the resume, and an agent in another folder
  // takes nothing.
  const remove = (record: Parameters<typeof removeScratchFolder>[1]) =>
    removeScratchFolder(dir, record, null, endWaits);
  await remove({ id: "a1", cwd: folder, closed: closed("shutdown") });
  await remove({ id: "a1", cwd: dir, closed: closed("request") });
  await remove({ id: "a2", cwd: folder, closed: closed("request") });
  expect(ends).toEqual([]);
  await remove({ id: "a1", cwd: folder, closed: closed("request") });
  expect(existsSync(folder)).toBe(true);
  fail = false;
  await remove({ id: "a1", cwd: folder, closed: closed("request") });
  expect(existsSync(folder)).toBe(false);
  expect(ends).toEqual(["a1", "a1"]);
  // A folder that went already ends nothing again.
  await remove({ id: "a1", cwd: folder, closed: closed("request") });
  expect(ends).toHaveLength(2);
  expect(existsSync(dir)).toBe(true);
});

test("startScratchAgent starts on a named remote machine and removeScratchFolder cleans it up", async () => {
  const remoteHome = join(dir, "home", "alice");
  mkdirSync(remoteHome, { recursive: true });
  const ssh = ["env", `HOME=${remoteHome}`];
  const targets: Target[] = [
    { id: "local", label: "storm", session: "s1", ssh: null },
    { id: "worker", label: "worker", session: "s2", ssh },
  ];
  const store = new Store(targets);
  const calls: { machine: string; args: string[]; stdin?: string }[] = [];
  const fakeClient = (name: string): MachineClient => ({
    call: async () => ({ ok: true }),
    run: async (args, stdin) => {
      const text = typeof stdin === "string" ? stdin : undefined;
      calls.push({ machine: name, args, stdin: text });
      if (args[0] === "agent" && args[1] === "start" && text) {
        const parsed = JSON.parse(text) as {
          id: string;
          workspace: string;
          folder: string;
        };
        store.applySnapshot(name, {
          workspaces: [
            {
              id: parsed.workspace,
              label: "*scratch*",
              number: 1,
              folder: "/work",
            },
          ],
          agents: [
            agentOf(
              record({
                id: parsed.id,
                cwd: parsed.folder,
                workspace: {
                  id: parsed.workspace,
                  name: "*scratch*",
                  folder: parsed.folder,
                },
              }),
            ),
          ],
        });
      }
      return "";
    },
    stream: () => ({ stop: () => {} }),
    stop: () => {},
  });
  const machines = new Map<string, MachineClient>([
    ["local", fakeClient("local")],
    ["worker", fakeClient("worker")],
  ]);
  const server = { timeout: () => {} };
  const post = (body: object) =>
    startScratchAgent(
      new Request("http://127.0.0.1/api/scratch-agents", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      server,
      store,
      targets,
      machines,
    );

  // Unknown machine -> 404, non-string machine -> 400.
  expect(
    (
      await post({
        id: "s1",
        workspaceId: "w1",
        profile: "claude",
        machine: "nope",
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await post({
        id: "s1",
        workspaceId: "w1",
        profile: "claude",
        machine: 42,
      })
    ).status,
  ).toBe(400);

  // Remote scratch agent creates the folder under the remote HOME and runs on worker.
  const scratchBase = join(remoteHome, ".cache/all-my-agents/scratch");
  const expectedFolder = join(scratchBase, "scratch-a1");
  const res = await post({
    id: "scratch-a1",
    workspaceId: "ws-scratch",
    profile: "claude",
    machine: "worker",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    workspace: "ws-scratch",
    agentId: "scratch-a1",
    conversation: "/agents/worker/scratch-a1",
  });
  expect(existsSync(expectedFolder)).toBe(true);
  expect(calls.every((c) => c.machine === "worker")).toBe(true);
  const createCall = calls.find((c) => c.args[0] === "workspace");
  expect(JSON.parse(createCall?.stdin ?? "{}")).toMatchObject({
    id: "ws-scratch",
    name: "*scratch*",
    folder: scratchBase,
  });
  const startCall = calls.find((c) => c.args[0] === "agent");
  expect(JSON.parse(startCall?.stdin ?? "{}")).toMatchObject({
    id: "scratch-a1",
    workspace: "ws-scratch",
    folder: expectedFolder,
  });

  // Remote removeScratchFolder keeps the folder on shutdown, removes it on
  // request, after the agent's waits ended.
  let remoteEnds = 0;
  await removeScratchFolder(
    "~/.cache/all-my-agents/scratch",
    { id: "scratch-a1", cwd: expectedFolder, closed: closed("shutdown") },
    ssh,
    async () => {
      throw new Error("a shutdown ends no waits");
    },
  );
  expect(existsSync(expectedFolder)).toBe(true);
  await removeScratchFolder(
    "~/.cache/all-my-agents/scratch",
    { id: "scratch-a1", cwd: expectedFolder, closed: closed("request") },
    ssh,
    async () => {
      remoteEnds++;
    },
  );
  expect(remoteEnds).toBe(1);
  expect(existsSync(expectedFolder)).toBe(false);
  expect(existsSync(scratchBase)).toBe(true);
});
