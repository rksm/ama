// A page for test/keys-register.ts: it registers its keys with
// registerKeys, and the check drops them and registers them again through
// window.register and window.drop. Each run of the command "count" counts
// in window.runs.

import { type Keys, registerKeys } from "../../src/page/keyboard.ts";
import { EVERYWHERE, HELP, type Table } from "../../src/page/keys.ts";

const TABLE = [
  {
    title: "Test",
    context: "list",
    commands: [
      HELP,
      { name: "next-row", label: "Next item", keys: ["n"] },
      { name: "count", label: "Count a run", keys: ["c", "C-x c"] },
    ],
  },
  EVERYWHERE,
] as const satisfies Table;

const root = document.getElementById("root") as HTMLElement;
const page = window as unknown as {
  runs: number;
  register: () => void;
  drop: () => void;
};
page.runs = 0;
let registered: AbortController | undefined;

page.register = () => {
  registered = new AbortController();
  const keys: Keys = registerKeys(
    root,
    {
      table: TABLE,
      run: {
        "next-row": () => keys.moveSelection("next-row"),
        count: () => page.runs++,
      },
      items: "li[data-key]",
    },
    registered.signal,
  );
  keys.updateSelection();
  keys.showCommandKeys();
};
page.drop = () => registered?.abort();
page.register();
