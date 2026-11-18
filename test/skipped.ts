// The checks of test/smoke.ts and test/keys*.ts that skip on runner agents,
// by their names, with the reason. A check file imports `test` from here in
// place of bun:test's, so its checks stay as they are, and main's changes to
// them merge.
//
// NOT_FOR_RUNNER lists the checks of what a runner agent does not have: the
// terminal view, the keys field, Focus, a dialog on the screen, and Herdr's
// own stand-in tricks. The cutover deletes them with the Herdr code. GAPS
// lists the checks that fail on runner agents for another reason, by the
// step of RUNTIME.org that closes the gap, or "no step" when none does yet:
// most of those need a fake harness that does more.

import { test as bunTest } from "bun:test";

const NOT_FOR_RUNNER: Record<string, string> = {
  // test/smoke.ts
  "prompt, keys, and focus reach the agent through the HTTP API":
    "the keys field and Focus",
  "a stop sends Esc and waits for Herdr until the agent ends its turn":
    "a stop as Esc to a stand-in that draws Pi's prompt box",
  "a tab rename hides and shows a sub-agent":
    "a sub-agent by its tab's name: a runner's sub-agent names its parent",
  "closing an agent closes its pane, and its tab when it was alone there":
    "Herdr's panes and tabs",
  // test/keys.ts
  "RET in the keys field sends the keys of a blocked agent, C-g there closes the panel, and a focused panel button keeps RET":
    "the keys field",
  // test/keys-conversation.ts
  "f focuses the agent in Herdr": "Focus",
  "a blocked agent's question shows as a form, and its answer reaches the agent's dialog as keys":
    "an answer as keys into the program's dialog, and Herdr's screen reads of a Claude stand-in",
  "a dialog on a blocked agent's screen shows as a form, and its answer moves the dialog's mark and picks":
    "a dialog on the screen",
};

const GAPS: Record<string, [step: string, reason: string]> = {
  // test/keys-conversation.ts
  "a rewind fold starts closed, selects, toggles with TAB, and copies with w w":
    [
      "no step",
      "the page rewinds only for Claude, Codex, and Pi agents, and the fake harness cannot rewind",
    ],
  "r asks before it rewinds to the selected prompt: ESC, C-g, and n cancel, y confirms, a failed rewind shows the server's error, and a rewind fills the prompt box and folds":
    [
      "no step",
      "the page rewinds only for Claude, Codex, and Pi agents, and the fake harness cannot rewind",
    ],
  "a rewind to a prompt with an image gives back the image, with its mark as the draft's placeholder":
    [
      "no step",
      "the page rewinds only for Claude, Codex, and Pi agents, and the fake harness cannot rewind",
    ],
  "a rewind to a prompt after a cut one keeps the page's own fold until the transcript records it":
    [
      "no step",
      "the page rewinds only for Claude, Codex, and Pi agents, and the fake harness cannot rewind",
    ],
  "e opens the selected prompt in the block editor, the prompt box's own editor: C-c C-k, C-c k, and ESC leave it as it was, and C-c C-c saves the edit":
    [
      "no step",
      "the page edits only for Claude, Codex, and Pi agents, and the fake harness cannot switch to the copy as they do",
    ],
  "/resume and R list the conversations to resume, and a pick sends /resume with the session":
    [
      "no step",
      "the check drives a Herdr stand-in, and the fake harness lists no conversations to resume",
    ],
  "F asks for a tab name, forks the agent into a new tab of its workspace, and opens the new agent's conversation":
    [
      "no step",
      "the check reads Herdr's tabs, and the fake harness cannot fork as Claude does",
    ],
  "m picks a model and then its effort in the palette, and the agent gets its commands":
    ["S6.2", "the model switch"],
  "a slash at the start of the prompt or after a space lists the agent's commands, and the list keeps its keys":
    [
      "S6.3",
      "commands in the prompt box: the server asks no program of a fake agent",
    ],
  "TAB expands a snippet's key, TAB and S-TAB move through its fields, a mirror follows its field, a field lists its values, and insert-snippet lists the snippets":
    [
      "S6.3",
      "commands in the prompt box: the server asks no program of a fake agent",
    ],
  "a conversation error appears as a toast and clears after its timeout": [
    "no step",
    "it shows a rewind's error, and the page rewinds only for Claude, Codex, and Pi agents",
  ],
  // test/keys-closed.ts
  "R resumes the agent in a new workspace of its old name and opens its conversation, or says why it cannot":
    [
      "no step",
      "it resumes a Pi conversation from before the cutover, which runs a real Pi",
    ],
};

/** bun:test's test, which skips the checks above and names the reason. */
export function test(
  name: string,
  check: Parameters<typeof bunTest>[1],
  timeout?: number,
): void {
  const gap = GAPS[name];
  const reason = gap
    ? `gap, ${gap[0]}: ${gap[1]}`
    : NOT_FOR_RUNNER[name] && `not for a runner agent: ${NOT_FOR_RUNNER[name]}`;
  if (reason) bunTest.skip(`${name} [${reason}]`, check, timeout);
  else bunTest(name, check, timeout);
}
