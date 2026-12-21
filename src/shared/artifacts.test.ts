import { expect, test } from "bun:test";
import { artifactsIn, artifactUrl, markerLine } from "./artifacts.ts";

const ref = {
  agent: "quiet-otter-k7m2x",
  id: "3f2a9c1e5b7d4a60",
  title: "Test times",
};

test("a marker names its artifact, also among other lines of the output", () => {
  const output = `warning: a.png names no file\n${markerLine(ref)}\n`;
  expect(artifactsIn(output)).toEqual([ref]);
  // Codex puts its own lines before a command's output.
  expect(artifactsIn(`Exit code: 0\nOutput:\n${markerLine(ref)}`)).toEqual([
    ref,
  ]);
  expect(
    artifactsIn(
      `${markerLine(ref)}\n${markerLine({ ...ref, id: "0".repeat(16) })}`,
    ),
  ).toHaveLength(2);
});

test("only a whole marker line names an artifact", () => {
  expect(artifactsIn(`echo "${markerLine(ref)}"`)).toEqual([]);
  expect(artifactsIn("ama-artifact: Quiet/3f2a9c1e5b7d4a60 x")).toEqual([]);
  expect(artifactsIn("ama-artifact: a/3f2a9c1e x")).toEqual([]);
  expect(artifactsIn("ama-artifact: a/../../3f2a9c1e5b7d4a60")).toEqual([]);
});

test("an artifact's URL names its machine, agent, and ID", () => {
  expect(artifactUrl("agent 1", ref)).toBe(
    "/api/artifacts/agent%201/quiet-otter-k7m2x/3f2a9c1e5b7d4a60?v=2",
  );
});
