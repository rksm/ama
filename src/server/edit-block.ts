// Editing a past prompt or reply of an agent's conversation, for the
// conversation page's block editor:
//
// - POST /api/agents/<machine>/<pane>/edit {at, n, text}: copies the
//   agent's conversation with the text of the prompt or reply at byte offset
//   `at`, item `n`, replaced by `text` (writeEditedCopy in
//   src/conversation/edited-copy.ts), and makes the idle agent go on in the
//   copy, in its own tab. Answers {session} once Herdr reports the copy's
//   session.
//
// Claude Code and Codex resume the copy with /resume <id>, as Resume does
// (sessions.ts), and the server reports a Codex session to Herdr itself.
// Pi's /resume takes no argument, so Pi imports the copy with /import <path>
// and confirms the question that follows. A copy next to the current file
// opens in place. The agent's old transcript stays as it was.

import { EditRefused, writeEditedCopy } from "../conversation/edited-copy.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import { type ActionClient, Changed, findAgent, sendingTo } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { readScreen } from "./screen.ts";
import {
  codexResumed,
  emptyBox,
  reported,
  TIMING,
  type Timing,
} from "./sessions.ts";
import type { Store } from "./state.ts";

/** The longest text that an edit takes. */
const MAX_TEXT = 1024 * 1024;

/** Handles POST edit {at, n, text}. The caller has checked the request's Host and Origin. */
export async function editConversation(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  timing = TIMING,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent } = found;
  const pane = agent.herdr.pane_id;
  const program = agent.herdr.agent;
  if (program !== "claude" && program !== "codex" && program !== "pi") {
    return errorResponse(
      409,
      `the dashboard edits conversations of claude, codex, and pi, not of ${program || "this agent"}`,
    );
  }
  const body = await req.json().catch(() => undefined);
  const { at, n, text } = body ?? {};
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_TEXT
  ) {
    return errorResponse(
      400,
      `at and n must name an entry, and text must hold up to ${MAX_TEXT} characters`,
    );
  }
  // The program would take the command during a turn as a prompt.
  const status = agent.herdr.agent_status;
  if (status !== "idle" && status !== "done") {
    return errorResponse(
      409,
      `the agent is ${status}: edit its conversation while it waits for a prompt`,
    );
  }
  // A long transcript takes a while to copy, over SSH too.
  server.timeout(req, 0);
  try {
    return await sendingTo(target, pane, async () => {
      const before = await emptyBox(client, target, pane, program);
      const session = await writeEditedCopy(agent.herdr, target.ssh, {
        at,
        n,
        text,
      });
      if (program === "pi") {
        await client.promptAgent(target, pane, `/import ${quote(session)}`);
        await confirmImport(client, target, pane, session, timing);
      } else {
        await client.promptAgent(target, pane, `/resume ${session}`);
        if (program === "codex") {
          await codexResumed(client, target, pane, before, session, timing);
          await client.reportSession(target, pane, program, session);
        }
      }
      await reported(client, target, pane, program, session, timing);
      return Response.json({ session });
    });
  } catch (err) {
    const known = err instanceof Changed || err instanceof EditRefused;
    return errorResponse(known ? 409 : 502, errorMessage(err));
  }
}

/** Pi's /import splits its argument at spaces unless it is in quotes. */
const quote = (path: string) => (path.includes(" ") ? `"${path}"` : path);

/**
 * Waits for Pi's question "Import session" about the file at `path`, and
 * picks its marked row, Yes. Pi asks before it replaces the current session.
 */
async function confirmImport(
  client: ActionClient,
  target: Target,
  pane: string,
  path: string,
  timing: Timing,
): Promise<void> {
  const deadline = Date.now() + timing.done;
  while (Date.now() < deadline) {
    const screen = readScreen(
      "pi",
      await client.readPane(target, pane, "visible"),
    );
    // The screen wraps the path, and the read joins its lines.
    if (screen.kind === "choices" && screen.message?.endsWith(`${path}?`)) {
      if (screen.choices.find((c) => c.selected)?.label !== "Yes")
        throw new Changed("Pi's import question does not mark Yes");
      await client.sendKeys(target, pane, ["enter"]);
      return;
    }
    await Bun.sleep(timing.poll);
  }
  throw new Changed(
    `Pi did not ask to import the copy within ${timing.done / 1000} s; check the terminal`,
  );
}
