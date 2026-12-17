// A conversation shares its window with either the branch log on the
// left or the progress timeline drawer on the right. Only the focused part takes keys.
import { dragDivider } from "./part-divider.ts";

export function conversationSide(
  page: HTMLElement,
  main: HTMLElement,
  side: "log" | "progress",
  signal: AbortSignal,
  state: { keys: boolean },
) {
  const root = document.createElement("div");
  const divider = document.createElement("div");
  const left = side === "log";
  root.className = `part ${side}`;
  divider.setAttribute("role", "separator");
  divider.setAttribute(
    "aria-label",
    left ? "Resize the log of branches" : "Resize Progress",
  );
  if (left) page.prepend(root, divider);
  else page.append(divider, root);
  page.classList.add(`with-${side}`);
  const resize = dragDivider(
    page,
    left ? [root, divider, main] : [main, divider, root],
    signal,
    {
      key: `ama-${side}-split`,
      share: left ? 0.4 : 0.62,
      minFirst: 240,
    },
  );
  const fit = () => page.classList.toggle("one-part", page.offsetWidth < 760);
  fit();
  const resized = new ResizeObserver(fit);
  resized.observe(page);
  signal.addEventListener("abort", () => {
    resized.disconnect();
    root.remove();
    divider.remove();
    page.classList.remove(`with-${side}`, "one-part");
    main.classList.remove("inactive-part");
    main.style.flexGrow = "";
  });

  function setKeys(here: boolean) {
    const field = document.activeElement;
    if (field instanceof HTMLElement && (here ? main : root).contains(field))
      field.blur();
    root.classList.toggle("inactive-part", !here);
    main.classList.toggle("inactive-part", here);
    state.keys = here;
  }
  const click = { capture: true, signal };
  root.addEventListener("click", () => setKeys(true), click);
  main.addEventListener("click", () => setKeys(false), click);
  return {
    root,
    setKeys,
    resize,
    onePart: () => page.classList.contains("one-part"),
  };
}
