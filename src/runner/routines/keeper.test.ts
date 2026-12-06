// The guard of D11: the hook that asks before a command that names
// SANDBOX.yaml, run as Claude Code runs it (exec form, the tool's input on
// stdin). Whether Claude Code asks then is step 8's live check.

import { expect, test } from "bun:test";
import { sandboxAsks } from "./keeper.ts";

test("the keeper's hook asks for a command that names SANDBOX.yaml, and only then", async () => {
  const guard = sandboxAsks("/r");
  expect(guard.settings?.permissions?.ask).toEqual(["Edit(//r/SANDBOX.yaml)"]);
  const [hook] = guard.settings?.hooks?.PreToolUse?.[0]?.hooks ?? [];
  if (hook?.type !== "command") throw new Error("no command hook");
  const run = async (command: string) => {
    const child = Bun.spawn([hook.command, ...(hook.args ?? [])], {
      stdin: new TextEncoder().encode(
        JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
      ),
      stdout: "pipe",
    });
    const [out, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    expect(code).toBe(0);
    return out;
  };
  expect(
    JSON.parse(await run("echo 'x: {}' >> ../SANDBOX.yaml")),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  expect(await run("echo note >> notes/a.txt")).toBe("");
});
