import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { agentDir, sessionName, sessionPaths, socketFile } from "./paths.ts";

test("AMA_STATE_DIR and AMA_RUNTIME_DIR move both folders", () => {
  const paths = sessionPaths("ama-test-1-1", {
    AMA_STATE_DIR: "/tmp/state",
    AMA_RUNTIME_DIR: "/tmp/run",
    XDG_RUNTIME_DIR: "/run/user/1000",
  });
  expect(paths).toEqual({
    agents: "/tmp/state/sessions/ama-test-1-1/agents",
    workspaces: "/tmp/state/sessions/ama-test-1-1/workspaces",
    sockets: "/tmp/run/ama-test-1-1",
    boots: "/tmp/state/sessions/ama-test-1-1/boots",
  });
  expect(agentDir(paths, "a1b2")).toBe(
    "/tmp/state/sessions/ama-test-1-1/agents/a1b2",
  );
  expect(socketFile(paths, "a1b2")).toBe("/tmp/run/ama-test-1-1/a1b2.sock");
});

test("without them, the folders sit in the home and the runtime folder", () => {
  const paths = sessionPaths("storm", { XDG_RUNTIME_DIR: "/run/user/1000" });
  expect(paths.agents).toBe(
    `${homedir()}/.local/state/all-my-agents/sessions/storm/agents`,
  );
  expect(paths.sockets).toBe("/run/user/1000/ama/storm");
  expect(() => sessionPaths("storm", {})).toThrow("XDG_RUNTIME_DIR");
});

test("a bad session name or agent ID never becomes a path", () => {
  const env = { AMA_STATE_DIR: "/s", AMA_RUNTIME_DIR: "/r" };
  for (const name of ["", "..", "a/b", "Storm", "-a", "a".repeat(33)]) {
    expect(() => sessionPaths(name, env)).toThrow("bad session name");
  }
  const paths = sessionPaths("s", env);
  expect(() => agentDir(paths, "../x")).toThrow("bad agent ID");
  expect(() => socketFile(paths, "a.b")).toThrow("bad agent ID");
  expect(agentDir(paths, "a".repeat(32))).toEndWith("a".repeat(32));
});

test("a session is the one given, or AMA_SESSION, or else default", () => {
  expect(sessionName("s1", { AMA_SESSION: "s2" })).toBe("s1");
  expect(sessionName(undefined, { AMA_SESSION: "s2" })).toBe("s2");
  expect(sessionName(undefined, {})).toBe("default");
  expect(() => sessionName("Bad", {})).toThrow("bad session name");
});
