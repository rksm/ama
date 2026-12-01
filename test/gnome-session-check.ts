// Short check that the private headless GNOME session helper
// (test/gnome-session.ts) starts, runs IBus, sends keys, transfers clipboard
// contents, manages a spawned process, and stops cleanly.
//
//   nix develop -c bun test ./test/gnome-session-check.ts

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "./fake-session.ts";
import { cleanUp, type Gnome, startGnome, tool } from "./gnome-session.ts";

setDefaultTimeout(60_000);

test("starts a private headless GNOME session with IBus and stops it cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-gnome-check-"));
  let gnome: Gnome | undefined;
  try {
    gnome = await startGnome(dir);
    expect(await gnome.processes()).toContain("ibus-daemon");
    expect(await gnome.windows()).toEqual([]);

    // Exercise key delivery (including C--) and clipboard round-trip.
    await gnome.press("ESC C--");
    const sample = join(dir, "clip.txt");
    const pasted = join(dir, "pasted.txt");
    await Bun.write(sample, "hello clipboard");
    await gnome.copy(sample, "text/plain;charset=utf-8");
    const wlPaste = await tool("wl-clipboard", "wl-paste");
    const pastePid = await gnome.spawn([
      "sh",
      "-c",
      '"$0" --no-newline --type text/plain >"$1"',
      wlPaste,
      pasted,
    ]);
    await waitFor(
      async () => !(await gnome?.alive(pastePid)),
      "wl-paste exit",
      5_000,
    );
    expect(await Bun.file(pasted).text()).toBe("hello clipboard");

    // Exercise spawn, alive, and kill inside the session.
    const pid = await gnome.spawn(["sleep", "30"]);
    expect(await gnome.alive(pid)).toBe(true);
    await gnome.kill(pid);
    await waitFor(
      async () => !(await gnome?.alive(pid)),
      "spawned process exit",
      5_000,
    );
  } finally {
    await cleanUp(
      () => gnome?.stop(),
      () => rmSync(dir, { recursive: true, force: true }),
    );
  }
});
