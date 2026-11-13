// The label pickers, in the palette: l edits the labels of an agent or a
// workspace on the overview and of the agent on the conversation page, and
// the palette's "Rename a label" and "Remove a label everywhere" change a
// label on everything. RET on a label turns it on or off, and the picker
// stays open. The overview's filter picker (t l) is in main.ts. See
// BRIEF.org, "Labels".

import { aiOnly, labelError, type Row } from "../view/view.ts";
import { post, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";
import { closePalette, openPalette, type PaletteEntry } from "./palette.ts";

const FROM_AI = "from the AI";

/** Both pages have a notice for errors. */
function notice(text: string): void {
  const node = document.getElementById("notice");
  if (node) node.textContent = text;
}

/** The picker's requests, in the order of the changes. */
let requests: Promise<void> = Promise.resolve();

/** The typed text as a label's name, and why it is none, if so. */
function typedLabel(typed: string): { name: string; error: string | null } {
  const name = typed.trim().toLowerCase();
  return { name, error: labelError(name) };
}

/**
 * Opens the picker for the labels of the row's agent, or of the row's
 * workspace: then `workspace` holds the workspace's listed rows. It lists the labels that the agent or the
 * workspace has first, then the others `inUse`. The list keeps this order
 * while the picker is open, so a label stays in its place when it turns on
 * or off. A typed name that is no label yet adds the entry that makes it.
 */
export function editLabels(
  row: Row,
  workspace: readonly Row[] | null,
  inUse: readonly string[],
): void {
  const { herdr } = row.agent;
  const machine = encodeURIComponent(row.target.id);
  const url = workspace
    ? `/api/workspaces/${machine}/${encodeURIComponent(herdr.workspace_id)}/labels`
    : `/api/agents/${machine}/${encodeURIComponent(herdr.pane_id)}/labels`;
  const what = workspace
    ? `workspace ${row.workspaceLabel}`
    : `agent ${herdr.pane_id}`;
  const has = workspace ? row.workspaceLabels : row.labels;
  // Nobody takes off a label that a rule gives: for a workspace, a label
  // that it does not store and that a rule gives each of its agents. And an
  // agent cannot drop a label that its workspace gives it, also when it has
  // the label itself.
  const fromAi = workspace ? [] : aiOnly(row.agent, row.workspace);
  const source = (name: string) => {
    const stored = row.workspace?.labels.includes(name) ?? false;
    if (!workspace && stored) return "from the workspace";
    const byRule = (workspace ?? [row]).every((r) =>
      r.agent.ruleLabels.includes(name),
    );
    if (byRule && !stored) return "from a rule";
    return fromAi.includes(name) ? FROM_AI : undefined;
  };
  // The AI's label comes off like one set by hand, and then stays off.
  const given = has.filter((l) => source(l) && source(l) !== FROM_AI);
  const on = new Set(has);
  const names = [...has, ...inUse.filter((l) => !on.has(l))];

  // The picker shows the change at once. The pages follow the server.
  // The labels that this picker turned on or off: the row's sources no longer hold for them.
  const changed = new Set<string>();
  const toggle = (name: string) => {
    changed.add(name);
    const add = !on.has(name);
    if (add) on.add(name);
    else on.delete(name);
    // One request after the other, so that two quick changes of a label
    // reach the server in their order.
    requests = requests
      .then(() => post(url, add ? { add: [name] } : { remove: [name] }))
      .then((error) => {
        if (!error) return;
        // The picker's check marks are wrong now. The next one starts from
        // the server's labels.
        closePalette();
        notice(`Changing the labels failed: ${error}`);
      });
  };
  const show = (start: number) => {
    const entries = names.map((name, i) => ({
      label: name,
      checked: on.has(name),
      detail: on.has(name) && !changed.has(name) ? source(name) : undefined,
      run: () => {
        if (given.includes(name))
          echo(
            source(name) === "from a rule"
              ? `A rule in config.yaml gives "${name}". Change the rule.`
              : `The workspace gives "${name}". Take it off the workspace.`,
          );
        else toggle(name);
        show(i);
      },
    }));
    openPalette(entries, `Labels of ${what}`, start, undefined, create);
  };
  const create = (typed: string): PaletteEntry | undefined => {
    const { name, error } = typedLabel(typed);
    if (!name || names.includes(name)) return undefined;
    return {
      label: `Create ${name}`,
      detail: error ?? undefined,
      run: () => {
        if (error) echo(error);
        else {
          names.unshift(name);
          toggle(name);
        }
        show(0);
      },
    };
  };
  show(0);
}

/**
 * Asks for one of the labels `inUse` and for its new name, and renames it
 * on every agent and workspace. `renamed` runs after the server did it.
 */
export function renameLabel(
  inUse: readonly string[],
  renamed: (from: string, to: string) => void,
): void {
  pickLabel(inUse, "Rename which label?", (from) => {
    const rename = (typed: string): PaletteEntry | undefined => {
      const { name: to, error } = typedLabel(typed);
      if (!to) return undefined;
      return {
        label: `Rename ${from} to ${to}`,
        detail: error ?? undefined,
        run: () => {
          if (error) echo(error);
          else
            void changeEverywhere("rename", { from, to }, () =>
              renamed(from, to),
            );
        },
      };
    };
    openPalette([], `New name for ${from}`, 0, undefined, rename);
  });
}

/**
 * Asks for one of the labels `inUse`, and once more whether to remove it,
 * and takes it off every agent and workspace. `removed` runs after the
 * server did it.
 */
export function removeLabel(
  inUse: readonly string[],
  removed: (label: string) => void,
): void {
  pickLabel(inUse, "Remove which label everywhere?", (label) => {
    const entries = [
      { label: "Keep it", run: () => {} },
      {
        label: `Remove ${label} from every agent and workspace`,
        run: () =>
          void changeEverywhere("remove", { label }, () => removed(label)),
      },
    ];
    openPalette(entries, `Remove the label ${label}?`);
  });
}

function pickLabel(
  inUse: readonly string[],
  placeholder: string,
  picked: (label: string) => void,
): void {
  if (!inUse.length) {
    echo("No agent has a label");
    return;
  }
  const entries = inUse.map((label) => ({ label, run: () => picked(label) }));
  openPalette(entries, placeholder);
}

async function changeEverywhere(
  action: "rename" | "remove",
  body: object,
  done: () => void,
): Promise<void> {
  try {
    const { changed } = await postJson<{ changed: number }>(
      `/api/labels/${action}`,
      body,
    );
    done();
    echo(
      `${action === "rename" ? "Renamed" : "Removed"} the label in ${changed} ${changed === 1 ? "place" : "places"}`,
    );
  } catch (err) {
    notice(`The label's ${action} failed: ${(err as Error).message}`);
  }
}
