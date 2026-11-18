// POST reply: the conversation page's generate-recommended-reply. A model
// writes a reply that Robert could send to the agent next (src/ai/reply.ts),
// from the agent's stored summary, the end of its transcript, and the draft
// in the prompt box, with config.yaml's reply section as it is right then.
// The page inserts the reply at the cursor.

import type { ReplyInput, ReplyOptions } from "../ai/reply.ts";
import { readTranscript } from "../ai/transcript.ts";
import { errorMessage, readRecentText, type Target } from "../herdr/client.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** Writes a reply. Tests pass a stand-in, so no harness runs. */
export type ReplyWriter = (
  input: ReplyInput,
  options: ReplyOptions,
  signal: AbortSignal,
) => Promise<string>;

/**
 * Handles POST reply `{draft}` and answers `{text}`. The caller has checked
 * the request. The page waits for the answer; leaving it stops the harness.
 */
export async function recommendReply(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  write: ReplyWriter,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const body = await req.json().catch(() => undefined);
  if (typeof body?.draft !== "string")
    return errorResponse(400, "the body must be {draft}");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent } = found;
  // A transcript read over SSH and the harness's run can outlast Bun's 10 s limit
  // for a request without traffic.
  server.timeout(req, 0);
  try {
    const transcript = await readTranscript(
      agent.herdr,
      target.ssh,
      req.signal,
    );
    // A runner's agent has no pane to read instead.
    if (!transcript.excerpt && agent.herdr.runner) {
      return errorResponse(409, "the agent has no transcript yet");
    }
    const text =
      transcript.excerpt ?? (await readRecentText(target, agent.herdr.pane_id));
    const summary = agent.summary?.summary;
    const reply = await write(
      {
        agent: agent.herdr,
        summary: summary ? { ...summary, outdated: agent.outdated } : null,
        text,
        from: transcript.excerpt ? "transcript" : "pane",
        firstPrompt: transcript.firstPrompt,
        draft: body.draft,
      },
      store.getConfig().reply,
      req.signal,
    );
    return Response.json({ text: reply });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}
