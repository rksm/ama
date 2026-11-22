/** What an error says, for a message to Robert or a log: its message, or the thrown value as text. */
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
