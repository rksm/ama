// The checks of test/smoke.ts and test/keys*.ts that skip on runner agents,
// by their names, with the reason. A check file imports `test` from here in
// place of bun:test's, so its checks stay as they are, and main's changes to
// them merge.
//
// NOT_FOR_RUNNER lists the checks of what a runner agent does not have: the
// terminal view, the keys field, Focus, a dialog on the screen, and Herdr's
// own stand-in tricks. The cutover deletes them with the Herdr code.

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

/** bun:test's test, which skips the checks above and names the reason. */
export function test(
  name: string,
  check: Parameters<typeof bunTest>[1],
  timeout?: number,
): void {
  const reason = NOT_FOR_RUNNER[name];
  if (reason)
    bunTest.skip(`${name} [not for a runner agent: ${reason}]`, check, timeout);
  else bunTest(name, check, timeout);
}
