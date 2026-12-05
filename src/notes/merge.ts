// The merge of three texts by lines, for an accept (ORG-NOTES.org, "The
// accept", D33). `git merge-file` does it on three temporary files, outside
// any repo (F13). ama runs no git in the notes folder (D36), and this merge
// never touches that folder.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MARK_NAMES } from "../view/org.ts";

/**
 * Merges the edit `yours` and the text `file`, the file as it is now, which
 * both began as `base`. Changes in different places both stay. When both
 * changed the same lines, `conflict` holds, and the text has both versions of
 * these lines between marks:
 *
 *     <<<<<<< yours
 *     …
 *     =======
 *     …
 *     >>>>>>> the file
 *
 * Fails when git is missing or fails.
 */
export async function mergeTexts(
  base: string,
  yours: string,
  file: string,
): Promise<{ text: string; conflict: boolean }> {
  // Bun.which reads the PATH of the process's start unless it gets one.
  if (!Bun.which("git", { PATH: process.env.PATH }))
    throw new Error("the merge of an edit needs git, which is not on the PATH");
  const dir = await mkdtemp(join(tmpdir(), "ama-merge-"));
  try {
    // The files' names are the names in the marks.
    await Promise.all([
      writeFile(join(dir, MARK_NAMES.yours), yours),
      writeFile(join(dir, "base"), base),
      writeFile(join(dir, MARK_NAMES.file), file),
    ]);
    // Without git's own variables, so that none names a repo, as GIT_DIR does
    // when git itself started this process. The ceiling keeps git from a repo
    // above the temporary folder: a broken one there stops every git command.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    env.GIT_CEILING_DIRECTORIES = dirname(dir);
    // --no-diff3 gives the marks without the base between them, whatever
    // merge.conflictStyle asks for: git reads its options after its config.
    // A `-c` could not name the style, since git takes none outside a repo.
    const git = Bun.spawn(
      [
        "git",
        "merge-file",
        "-p",
        "--no-diff3",
        MARK_NAMES.yours,
        "base",
        MARK_NAMES.file,
      ],
      { cwd: dir, env, stdout: "pipe", stderr: "pipe" },
    );
    const [text, problem, code] = await Promise.all([
      new Response(git.stdout).text(),
      new Response(git.stderr).text(),
      git.exited,
    ]);
    // The exit code counts the conflicts, up to 127.
    if (code < 0 || code > 127)
      throw new Error(`git merge-file failed: ${problem.trim()}`);
    return { text, conflict: code > 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
