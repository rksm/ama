import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keeperChoice } from "./commands.ts";

test("a new keeper starts with the command's flag, else config.yaml's routines.keeper, else the profile claude", async () => {
  const root = await mkdtemp(join(tmpdir(), "ama-keeper-choice-"));
  try {
    const env = { AMA_CONFIG: join(root, "config.yaml") };
    // Without a config.yaml.
    expect(keeperChoice({}, env)).toEqual({
      profile: "claude",
      model: null,
      effort: null,
    });
    await writeFile(
      env.AMA_CONFIG,
      "routines:\n  keeper:\n    model: opus\n    effort: medium\n",
    );
    expect(keeperChoice({}, env)).toEqual({
      profile: "claude",
      model: "opus",
      effort: "medium",
    });
    expect(keeperChoice({ profile: "codex", effort: "high" }, env)).toEqual({
      profile: "codex",
      model: "opus",
      effort: "high",
    });
    await writeFile(
      env.AMA_CONFIG,
      "routines:\n  keeper:\n    model: [opus]\n",
    );
    expect(() => keeperChoice({}, env)).toThrow(
      `${env.AMA_CONFIG}: routines.keeper.model must be one word`,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
