// The auto-compact window of a Claude agent, which ama sets through Claude's
// own /autocompact (BRIEF.org, "The compact window"). The command line and
// the conversation page both read the window here.

/** Whether ama sets the window of an agent of the harness: Claude Code's alone. */
export function setsCompactWindow(harness: string | undefined): boolean {
  return harness === "claude";
}

/** Claude takes no smaller window. */
const MIN_TOKENS = 100_000;

/**
 * The /autocompact command for a window as Robert gives it: "auto" for the
 * window that Claude tunes for the model, or tokens, such as 300000, 300k,
 * or 1m. Claude takes plain tokens, which leave no doubt about the unit.
 */
export function autocompactCommand(
  input: string,
): { command: string } | { error: string } {
  const text = input.trim().toLowerCase();
  if (text === "auto") return { command: "/autocompact auto" };
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(text.replaceAll(/[\s_,]/g, ""));
  if (!match) {
    return {
      error:
        'give the window in tokens, such as 300000, 300k, or 1m, or "auto"',
    };
  }
  const unit = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1000 : 1;
  const tokens = Math.round(Number(match[1]) * unit);
  if (tokens < MIN_TOKENS) {
    return { error: "Claude takes a window of at least 100k tokens" };
  }
  return { command: `/autocompact ${tokens}` };
}
