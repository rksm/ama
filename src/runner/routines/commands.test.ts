import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keeperChoice, routineCommand } from "./commands.ts";
import { readOutbox } from "./outbox.ts";

test("tell and done --file take the text of a file in notes/ and remove it, and refuse any other file", async () => {
  const root = await mkdtemp(join(tmpdir(), "ama-tell-file-"));
  try {
    const folder = join(root, "bike-watch");
    const notes = join(folder, "notes");
    await mkdir(notes, { recursive: true });
    const outbox = join(root, "outbox");
    const env = { AMA_ROUTINE_OUTBOX: outbox, AMA_ROUTINE_FOLDER: folder };
    const requests = async () =>
      (await readOutbox(outbox)).requests.map(({ request }) => {
        const { at: _at, ...rest } = request;
        return rest;
      });

    const text = "# Bikes\n\nOne `Cube`, $450: it's **yours**?\n";
    await writeFile(join(notes, "tell.md"), text);
    expect(
      await routineCommand(
        ["tell", "bikes-1", "--file", join(notes, "tell.md")],
        env,
      ),
    ).toBe(0);
    expect(existsSync(join(notes, "tell.md"))).toBe(false);
    await writeFile(join(notes, "done.md"), "Told\nabout one bike\n");
    expect(
      await routineCommand(
        ["done", "done", "--file", join(notes, "done.md")],
        env,
      ),
    ).toBe(0);
    expect(existsSync(join(notes, "done.md"))).toBe(false);
    // Two requests of one millisecond come in either order.
    const taken = await requests();
    expect(taken).toHaveLength(2);
    expect(taken).toEqual(
      expect.arrayContaining([
        { kind: "tell", key: "bikes-1", text: text.trim() },
        { kind: "done", verdict: "done", line: "Told about one bike" },
      ]),
    );

    // Refused, each file stays, and nothing reaches the outbox: a file
    // outside notes/, also through .. and through a link in notes/, words
    // beside --file, and an empty file.
    await rm(outbox, { recursive: true });
    await writeFile(join(folder, "memory.md"), "learned\n");
    await symlink(join(folder, "memory.md"), join(notes, "link.md"));
    await writeFile(join(notes, "empty.md"), " \n");
    for (const [args, code] of [
      [["tell", "k", "--file", join(folder, "memory.md")], 1],
      [["tell", "k", "--file", join(notes, "..", "memory.md")], 1],
      [["done", "done", "--file", join(notes, "link.md")], 1],
      [["tell", "k", "--file", join(notes, "missing.md")], 1],
      [["tell", "k", "a", "word", "--file", join(notes, "empty.md")], 2],
      [["tell", "k", "--file", join(notes, "empty.md")], 2],
      [["done", "quiet", "--file", join(notes, "empty.md")], 2],
    ] as const)
      expect(await routineCommand([...args], env)).toBe(code);
    expect(existsSync(join(folder, "memory.md"))).toBe(true);
    expect(existsSync(join(notes, "link.md"))).toBe(true);
    expect(existsSync(join(notes, "empty.md"))).toBe(true);
    expect(await requests()).toEqual([]);
    // Outside a run, which names no folder.
    expect(
      await routineCommand(["tell", "k", "--file", join(notes, "empty.md")], {
        AMA_ROUTINE_OUTBOX: outbox,
      }),
    ).toBe(1);
  } finally {
    await rm(root, { recursive: true });
  }
});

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
