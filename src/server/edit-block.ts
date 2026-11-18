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
import {
  type ActionClient,
  Changed,
  findAgent,
  sendingTo,
  waitsForPrompt,
} from "./actions.ts";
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

/** Handles POST edit {session, at, n, text}. The caller has checked the request's Host and Origin. */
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
  const edit = readEdit(await req.json().catch(() => undefined));
  if (typeof edit === "string") return errorResponse(400, edit);
  const { session, at, n, text } = edit;
  // A long transcript takes a while to copy, over SSH too.
  server.timeout(req, 0);
  try {
    return await sendingTo(target, pane, async () => {
      // The agent must wait for a prompt in the page's session, with an
      // empty prompt box. The copy can take seconds, and the agent can start
      // a turn by itself meanwhile, so the checks run again before the
      // command. The screen of the last check tells Codex's notes apart.
      const ready = async () => {
        const now = await waitsForPrompt(
          client,
          target,
          pane,
          "edit its conversation",
        );
        if (now.agent_session?.value !== session)
          throw new Changed(
            "the agent runs another conversation now; edit it on its fresh page",
          );
        return { now, screen: await emptyBox(client, target, pane, program) };
      };
      const { now } = await ready();
      const copy = await writeEditedCopy(now, target.ssh, { at, n, text });
      const before = (await ready()).screen;
      if (program === "pi") {
        await client.promptAgent(target, pane, importCommand(copy));
        await confirmImport(client, target, pane, copy, timing);
      } else {
        await client.promptAgent(target, pane, `/resume ${copy}`);
        if (program === "codex") {
          await codexResumed(client, target, pane, before, copy, timing);
          await client.reportSession(target, pane, program, copy);
        }
      }
      await reported(client, target, pane, program, copy, timing);
      return Response.json({ session: copy });
    });
  } catch (err) {
    const known = err instanceof Changed || err instanceof EditRefused;
    return errorResponse(known ? 409 : 502, errorMessage(err));
  }
}

/** The body of POST edit, or why it is no edit. */
export function readEdit(
  body: unknown,
): { session: string; at: number; n: number; text: string } | string {
  const { session, at, n, text } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof session !== "string" ||
    !Number.isSafeInteger(at) ||
    (at as number) < 0 ||
    !Number.isSafeInteger(n) ||
    (n as number) < 0 ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_TEXT
  ) {
    return `session, at, and n must name an entry, and text must hold up to ${MAX_TEXT} characters`;
  }
  return { session, at: at as number, n: n as number, text };
}

const squeeze = (text: string) => text.replace(/\s/g, "");

/**
 * Pi's /import of the file at `path`. Pi splits its argument at whitespace
 * outside quotes, and ends a quoted one at the next quote of its kind, with
 * no escape. A session folder keeps the working folder's name, so a path
 * can hold both.
 */
export function importCommand(path: string): string {
  if (!/[\s"']/.test(path)) return `/import ${path}`;
  if (!path.includes('"')) return `/import "${path}"`;
  if (!path.includes("'")) return `/import '${path}'`;
  throw new EditRefused(
    "Pi cannot import a path that holds both kinds of quotes",
  );
}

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
    // The screen wraps the path, and the read joins its lines without the
    // spaces at their ends.
    const asks = (screen.kind === "choices" && screen.message) || "";
    if (squeeze(asks).endsWith(squeeze(`${path}?`))) {
      if (
        screen.kind !== "choices" ||
        screen.choices.find((c) => c.selected)?.label !== "Yes"
      )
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
