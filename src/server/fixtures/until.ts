// Waits for an effect that a test cannot await, such as a read that a
// snapshot starts, so the test does not depend on how long the effect takes.

/** Polls `done` until it holds, and throws after 2 s. */
export async function until(done: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 2_000; !done(); await Bun.sleep(5)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}
