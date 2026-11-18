// A runner's record for the server's tests: an idle fake agent "a1" in the
// workspace "w1", with the fields of `fields` in place of the defaults.

import { type AgentRecord, PROTO } from "../../runner/record.ts";

export function record(fields: Partial<AgentRecord>): AgentRecord {
  return {
    proto: PROTO,
    rev: 1,
    id: "a1",
    session: "s1",
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: "/work",
    name: "agent a1",
    workspace: { id: "w1", name: "one", folder: "/work" },
    parent: null,
    createdAt: 1000,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: "idle",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed: null,
    ...fields,
  };
}
