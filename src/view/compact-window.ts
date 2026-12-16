// An agent's auto-compact window (BRIEF.org, "The compact window"). ama's
// one command for it is Claude's own, /autocompact with tokens or "auto",
// queued as a prompt, and each adapter carries it out its own way. The
// command line, the conversation page, and the adapters read it here.

/** Whether ama sets the window of an agent of the harness. */
export function setsCompactWindow(harness: string | undefined): boolean {
  return harness === "claude" || harness === "codex" || harness === "pi";
}

/** Claude takes no smaller window, and the others get the same floor. */
const MIN_TOKENS = 100_000;

/**
 * A window as Robert gives it: tokens, such as 300000, 300k, or 1m, or null
 * for "auto", the harness's own window.
 */
function parseWindow(input: string): number | null | { error: string } {
  const text = input.trim().toLowerCase();
  if (text === "auto") return null;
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
    return { error: "the window takes at least 100k tokens" };
  }
  return tokens;
}

/**
 * The /autocompact command for a window as Robert gives it. It names plain
 * tokens, which leave no doubt about the unit.
 */
export function autocompactCommand(
  input: string,
): { command: string } | { error: string } {
  const window = parseWindow(input);
  if (typeof window === "object" && window !== null) return window;
  return { command: `/autocompact ${window ?? "auto"}` };
}

/**
 * The window that a prompt sets when it is an /autocompact command: tokens,
 * or null for "auto". Undefined for any other prompt. An /autocompact
 * without a window, or with one that ama does not take, throws its reason.
 */
export function autocompactWindow(text: string): number | null | undefined {
  const match = /^\s*\/autocompact(?:\s+(.*?))?\s*$/s.exec(text);
  if (!match) return undefined;
  const window = parseWindow(match[1] ?? "");
  if (typeof window === "object" && window !== null) {
    throw new Error(window.error);
  }
  return window;
}

/**
 * The context as the page shows it: the window is where the harness
 * compacts, the agent's compact window when that is smaller.
 */
export function contextWithin<T extends { tokens: number; window: number }>(
  context: T | null,
  compactWindow: number | null | undefined,
): T | null {
  if (!context || !compactWindow || compactWindow >= context.window) {
    return context;
  }
  return { ...context, window: compactWindow };
}
