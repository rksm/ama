import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowEnvrc, checkEnvrc, unallowedEnvrc } from "./direnv.ts";
import type { Target } from "./machine.ts";

// direnv names the .envrc by its real path: on macOS, /tmp is a link.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-direnv-test-")));
const local: Target = { id: "local", label: "storm", ssh: null, session: "s1" };
const hasDirenv = Bun.which("direnv") !== null;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `fn` with XDG_DATA_HOME inside `dir` so direnv never touches the user's allow store. */
async function withIsolatedDirenv<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.XDG_DATA_HOME;
  const xdg = join(dir, "xdg");
  mkdirSync(xdg, { recursive: true });
  process.env.XDG_DATA_HOME = xdg;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prev;
  }
}

test.if(hasDirenv)(
  "unallowedEnvrc detects an unallowed .envrc (including in a parent folder), clips previews at 4 kB, and checkEnvrc allows it when confirmed",
  async () => {
    await withIsolatedDirenv(async () => {
      const plain = join(dir, "plain");
      mkdirSync(plain, { recursive: true });
      expect(await unallowedEnvrc(local, plain)).toBeNull();

      const project = join(dir, "project");
      const sub = join(project, "sub");
      mkdirSync(sub, { recursive: true });
      const rc = join(project, ".envrc");
      writeFileSync(rc, "use flake\nexport DEMO=1\n");

      const found = await unallowedEnvrc(local, sub);
      expect(found).toEqual({
        cwd: sub,
        path: rc,
        machine: "storm",
        content: "use flake\nexport DEMO=1\n",
      });

      const blocked = await checkEnvrc(local, sub, false);
      expect(blocked?.status).toBe(409);
      const payload = (await blocked?.json()) as {
        error: string;
        envrc: typeof found;
      };
      expect(payload.error).toContain("the folder's .envrc is not allowed");
      expect(payload.envrc).toEqual(found);

      // Confirming allows the .envrc reported by direnv, and subsequent checks pass.
      expect(await checkEnvrc(local, sub, true)).toBeNull();
      expect(await unallowedEnvrc(local, sub)).toBeNull();

      // A long .envrc preview is clipped at 4 kB.
      const big = join(dir, "big");
      mkdirSync(big, { recursive: true });
      writeFileSync(join(big, ".envrc"), "x".repeat(5000));
      const clipped = await unallowedEnvrc(local, big);
      expect(clipped?.clipped).toBe(true);
      expect(clipped?.content?.length).toBe(4096);

      // A denied .envrc does not prompt (the runner runs without it).
      const denied = join(dir, "denied");
      mkdirSync(denied, { recursive: true });
      writeFileSync(join(denied, ".envrc"), "export NOPE=1\n");
      const denyProc = Bun.spawnSync([
        "direnv",
        "deny",
        join(denied, ".envrc"),
      ]);
      expect(denyProc.exitCode).toBe(0);
      expect(await unallowedEnvrc(local, denied)).toBeNull();

      // allowEnvrc works directly on an explicit path.
      await allowEnvrc(local, join(big, ".envrc"));
      expect(await unallowedEnvrc(local, big)).toBeNull();
    });
  },
);
