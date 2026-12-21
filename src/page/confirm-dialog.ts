// A question before a change that is not easy to undo, such as the delete
// of a heading on the notes page: what it asks, the thing that it names, a
// line about it, and the button that does it. Cancel has the focus, y
// answers yes, and n, C-g, and ESC no (confirmDialogKey, which keyboard.ts
// runs on every page). This module adds the dialog to the page once, so no
// buffer holds its markup.

const dialog = document.createElement("dialog");
dialog.className = "modal confirm";
dialog.setAttribute("aria-labelledby", "confirm-question");
dialog.innerHTML = `
  <form method="dialog">
    <strong id="confirm-question" data-question></strong>
    <p class="close-work" data-title></p>
    <p class="muted" data-detail></p>
    <div class="panel-row">
      <button type="submit" value="no" autofocus>Cancel</button>
      <button type="submit" value="yes" class="danger" data-yes></button>
    </div>
  </form>`;
document.body.append(dialog);

/** The answer of the open question, which its close gives. */
let asking: ((yes: boolean) => void) | null = null;

/**
 * Asks the question in the dialog, and answers whether Robert said yes.
 * When `signal` aborts, as when the asking buffer goes, the answer is no.
 */
export function askConfirm(
  text: { question: string; title: string; detail: string; yes: string },
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || dialog.open) return Promise.resolve(false);
  for (const part of ["question", "title", "detail", "yes"] as const)
    (dialog.querySelector(`[data-${part}]`) as HTMLElement).textContent =
      text[part];
  return new Promise((resolve) => {
    asking = resolve;
    signal.addEventListener(
      "abort",
      () => {
        if (asking === resolve) dialog.close("no");
      },
      { once: true },
    );
    dialog.returnValue = "";
    dialog.showModal();
  });
}

/** The dialog's keys while it is open (KeyPage.dialogKey). Returns whether it took the key. */
export function confirmDialogKey(name: string): boolean {
  if (!dialog.open) return false;
  const answer =
    name === "y" ? "yes" : name === "n" || name === "C-g" ? "no" : "";
  if (answer) dialog.close(answer);
  return answer !== "";
}

dialog.addEventListener("close", () => {
  // The close event comes in a task of its own, maybe after the dialog
  // opened again with another question, which stays.
  if (dialog.open) return;
  const answer = asking;
  asking = null;
  answer?.(dialog.returnValue === "yes");
});
