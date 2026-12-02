import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./code.ts";
import { gate, testsNextTo } from "./gate.ts";

test("the gate runs the tests next to the changed files that exist", () => {
  const exists = (file: string) =>
    ["src/a/one.test.ts", "src/a/two.test.ts", "src/b/three.test.ts"].includes(
      file,
    );
  expect(
    testsNextTo(
      [
        "src/a/one.ts",
        "src/a/one.test.ts",
        "src/a/two.test.ts",
        "src/b/four.ts",
        "src/page/style.css",
        "BRIEF.org",
      ],
      exists,
    ),
  ).toEqual(["src/a/one.test.ts", "src/a/two.test.ts"]);
});

test("the gate builds src/app/logic.ts and stops an apply when it fails to build", async () => {
  const root = await mkdtemp(join(tmpdir(), "ama-gate-app-"));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "gate test",
    GIT_AUTHOR_EMAIL: "gate@test",
    GIT_COMMITTER_NAME: "gate test",
    GIT_COMMITTER_EMAIL: "gate@test",
  };
  try {
    await mkdir(bin, { recursive: true });
    // Stub `just` so `just check` passes and we reach the app logic build step.
    await writeFile(join(bin, "just"), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, "just"), 0o755);

    await mkdir(join(repo, "src", "page"), { recursive: true });
    await mkdir(join(repo, "src", "app"), { recursive: true });
    await writeFile(join(repo, "src", "page", "frame.html"), "<html></html>\n");
    await writeFile(join(repo, "src", "main.ts"), "export {};\n");
    await writeFile(
      join(repo, "src", "app", "logic.ts"),
      'import { app } from "electron";\nexport function attach() { return app; }\n',
    );
    await git(repo, ["init", "--quiet", "--initial-branch=main"], env);
    await git(repo, ["add", "--all"], env);
    await git(repo, ["commit", "--quiet", "-m", "good"], env);
    const base = (await git(repo, ["rev-parse", "HEAD"], env)).trim();

    // Valid logic with external electron passes the gate.
    expect(await gate(repo, base, env)).toBeNull();

    // A broken import in src/app/logic.ts stops the gate at the logic build step.
    await writeFile(
      join(repo, "src", "app", "logic.ts"),
      'import "./does-not-exist.ts";\n',
    );
    await git(repo, ["add", "--all"], env);
    await git(repo, ["commit", "--quiet", "-m", "broken logic"], env);
    const failed = await gate(repo, base, env);
    expect(failed?.step).toBe("the build of the app's logic");
    expect(failed?.output).toContain("does-not-exist.ts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
