// The label pickers, in the palette: l edits the labels of an agent or a
// workspace on the overview, of the agent on the conversation page, and the
// org tags of a heading of the notes page (notes.ts), where a typed tag
// keeps its case. And
// the palette's "Rename a label" and "Remove a label everywhere" change a
// label on everything. RET on a label turns it on or off, and the picker
// stays open. The overview's filter picker (t l) is in main.ts. See
// BRIEF.org, "Labels".

import {
  aiOnly,
  buildView,
  countLabels,
  DEFAULT_FILTERS,
  labelError,
  type Row,
} from "../view/view.ts";
import { post, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";
import { closePalette, openPalette, type PaletteEntry } from "./palette.ts";
import { storeState } from "./store.ts";

const FROM_AI = "from the AI";

/** The picker's requests, in the order of the changes. */
let requests: Promise<void> = Promise.resolve();

/** The labels that the agents in the tab's store have, as the overview counts them. */
export function agentLabels(): string[] {
  const { rows } = buildView(storeState(), DEFAULT_FILTERS, Date.now());
  return countLabels(rows).labels.map(([label]) => label);
}

/** The typed text as a label's name, and why it is none, if so. */
function typedLabel(typed: string): { name: string; error: string | null } {
  const name = typed.trim().toLowerCase();
  return { name, error: labelError(name) };
}

/**
 * Opens the picker for the labels of the row's agent, or of the row's
 * workspace: then `workspace` holds the workspace's listed rows. Each label
 * that the agent or the workspace has shows where it comes from, and those
 * that a rule or the workspace gives stay. A failure shows in `notice`, the
 * calling page's.
 */
export function editLabels(
  notice: (text: string) => void,
  row: Row,
  workspace: readonly Row[] | null,
  inUse: readonly string[],
): void {
  const { record } = row.agent;
  const machine = encodeURIComponent(row.target.id);
  const url = workspace
    ? `/api/workspaces/${machine}/${encodeURIComponent(record.workspaceId)}/labels`
    : `/api/agents/${machine}/${encodeURIComponent(record.id)}/labels`;
  // Nobody takes off a label that a rule gives: for a workspace, a label
  // that a rule gives each of its agents. And an
  // agent cannot drop a label that its workspace gives it, also when it has
  // the label itself.
  const fromAi = workspace ? [] : aiOnly(row.agent, row.workspace);
  const source = (name: string) => {
    const stored = row.workspace?.labels.includes(name) ?? false;
    if (!workspace && stored) return "from the workspace";
    const byRule = (workspace ?? [row]).every((r) =>
      r.agent.ruleLabels.includes(name),
    );
    if (byRule) return "from a rule";
    return fromAi.includes(name) ? FROM_AI : undefined;
  };
  pickLabels({
    title: workspace
      ? `Labels of workspace ${row.workspaceLabel}`
      : `Labels of agent ${record.id}`,
    has: workspace ? row.workspaceLabels : row.labels,
    inUse,
    source,
    // The AI's label comes off like one set by hand, and then stays off.
    fixed: (name) => {
      const from = source(name);
      if (!from || from === FROM_AI) return undefined;
      return from === "from a rule"
        ? `A rule in config.yaml gives "${name}". Change the rule.`
        : `The workspace gives "${name}". Take it off the workspace.`;
    },
    change: (name, add) =>
      post(url, add ? { add: [name] } : { remove: [name] }),
    notice,
  });
}

/**
 * Opens a tri-state label picker for multiple marked agents. A label present on
 * all of them shows a check mark; one present on some shows "−" with "k/n";
 * pressing RET on a partial or absent label adds it to all, and pressing RET
 * when all have it removes it from all that allow removal (skipping agents
 * where a rule or workspace gives it).
 */
export function editMarkedLabels(
  notice: (text: string) => void,
  rows: readonly Row[],
  inUse: readonly string[],
  signal?: AbortSignal,
): void {
  if (!rows.length) return;
  const total = rows.length;
  const title = `Labels of ${total} marked ${total === 1 ? "agent" : "agents"}`;
  const members = new Map<string, Set<number>>();
  for (const [idx, row] of rows.entries()) {
    for (const label of row.labels) {
      let set = members.get(label);
      if (!set) {
        set = new Set();
        members.set(label, set);
      }
      set.add(idx);
    }
  }
  const allHave: string[] = [];
  const someHave: string[] = [];
  for (const [label, set] of members) {
    if (set.size === total) allHave.push(label);
    else if (set.size > 0) someHave.push(label);
  }
  allHave.sort();
  someHave.sort();
  const seen = new Set([...allHave, ...someHave]);
  const names = [
    ...allHave,
    ...someHave,
    ...[...inUse].sort().filter((l) => !seen.has(l)),
  ];

  const isFixed = (row: Row, name: string): boolean =>
    (row.workspace?.labels.includes(name) ?? false) ||
    row.agent.ruleLabels.includes(name);

  const labelUrl = (row: Row): string =>
    `/api/agents/${encodeURIComponent(row.target.id)}/${encodeURIComponent(row.agent.record.id)}/labels`;

  const apply = (name: string): void => {
    const current = members.get(name) ?? new Set<number>();
    const removing = current.size === total;
    if (removing) {
      const removable: number[] = [];
      const fixedCount = rows.reduce((n, row, idx) => {
        if (isFixed(row, name)) return n + 1;
        removable.push(idx);
        return n;
      }, 0);
      if (!removable.length) {
        echo(
          `Cannot remove "${name}": given by a rule or workspace on all ${total} agents`,
        );
        return;
      }
      for (const idx of removable) current.delete(idx);
      members.set(name, current);
      if (fixedCount > 0) {
        echo(
          `Removed "${name}" from ${removable.length} (${fixedCount} kept by rule/workspace)`,
        );
      }
      requests = requests
        .then(() =>
          Promise.all(
            removable.map(async (idx) => {
              const row = rows[idx];
              if (!row) return undefined;
              const error = await post(labelUrl(row), { remove: [name] });
              return error ? `${row.agent.record.id}: ${error}` : undefined;
            }),
          ),
        )
        .then((errors) => {
          const failed = errors.filter((e): e is string => e !== undefined);
          if (!failed.length) return;
          closePalette(title);
          notice(`Changing the labels failed: ${failed.join("; ")}`);
        });
      return;
    }
    const missing: number[] = [];
    for (let idx = 0; idx < total; idx++) {
      if (!current.has(idx)) {
        missing.push(idx);
        current.add(idx);
      }
    }
    members.set(name, current);
    requests = requests
      .then(() =>
        Promise.all(
          missing.map(async (idx) => {
            const row = rows[idx];
            if (!row) return undefined;
            const error = await post(labelUrl(row), { add: [name] });
            return error ? `${row.agent.record.id}: ${error}` : undefined;
          }),
        ),
      )
      .then((errors) => {
        const failed = errors.filter((e): e is string => e !== undefined);
        if (!failed.length) return;
        closePalette(title);
        notice(`Changing the labels failed: ${failed.join("; ")}`);
      });
  };

  const show = (start: number): void => {
    const entries: PaletteEntry[] = names.map((name, i) => {
      const count = members.get(name)?.size ?? 0;
      const checked: PaletteEntry["checked"] =
        count === total ? true : count > 0 ? "partial" : false;
      return {
        label: name,
        checked,
        detail: count > 0 && count < total ? `${count}/${total}` : undefined,
        run: () => {
          apply(name);
          show(i);
        },
      };
    });
    openPalette(entries, title, {
      start,
      forTyped: create,
      signal,
    });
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
          apply(name);
        }
        show(0);
      },
    };
  };

  show(0);
}

/**
 * The label picker of an agent, a workspace, or a heading of the notes page. It lists
 * the labels that the thing has first, then the others `inUse`. The list
 * keeps this order while the picker is open, so a label stays in its place
 * when it turns on or off. A typed name that is no label yet adds the entry
 * that makes it. `change` asks the server for one change, and answers its
 * error, if any.
 */
export function pickLabels(options: {
  title: string;
  has: readonly string[];
  inUse: readonly string[];
  /** Where a label that the thing has comes from, which its entry shows. */
  source?: (name: string) => string | undefined;
  /** Why a label cannot turn off here, if it cannot. */
  fixed?: (name: string) => string | undefined;
  /** The typed text as a name, and why it is none, if so. By default a label's name: lowercase, with labelError's check. */
  typed?: (typed: string) => { name: string; error: string | null };
  change: (name: string, add: boolean) => Promise<string | undefined>;
  notice: (text: string) => void;
  /** The view's signal: the picker closes when it aborts. */
  signal?: AbortSignal;
}): void {
  const { title, has, notice } = options;
  const on = new Set(has);
  const names = [
    ...has,
    ...[...options.inUse].sort().filter((l) => !on.has(l)),
  ];

  // The picker shows the change at once. The pages follow the server.
  // The labels that this picker turned on or off: their sources no longer hold.
  const changed = new Set<string>();
  const toggle = (name: string) => {
    changed.add(name);
    const add = !on.has(name);
    if (add) on.add(name);
    else on.delete(name);
    // One request after the other, so that two quick changes of a label
    // reach the server in their order.
    requests = requests
      .then(() => options.change(name, add))
      .then((error) => {
        if (!error) return;
        // The picker's check marks are wrong now. The next one starts from
        // the server's labels.
        closePalette(title);
        notice(`Changing the labels failed: ${error}`);
      });
  };
  const show = (start: number) => {
    const entries = names.map((name, i) => ({
      label: name,
      checked: on.has(name),
      detail:
        on.has(name) && !changed.has(name) ? options.source?.(name) : undefined,
      run: () => {
        const fixed = on.has(name) ? options.fixed?.(name) : undefined;
        if (fixed) echo(fixed);
        else toggle(name);
        show(i);
      },
    }));
    openPalette(entries, title, {
      start,
      forTyped: create,
      signal: options.signal,
    });
  };
  const create = (typed: string): PaletteEntry | undefined => {
    const { name, error } = (options.typed ?? typedLabel)(typed);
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
 * Asks for one of the labels `inUse` or of the notes and for its new name,
 * and renames it on every agent, workspace, and note. `renamed` runs after the server did it. A
 * failure shows in `notice`.
 */
export function renameLabel(
  notice: (text: string) => void,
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
            void changeEverywhere(notice, "rename", { from, to }, () =>
              renamed(from, to),
            );
        },
      };
    };
    openPalette([], `New name for ${from}`, {
      value: from,
      forTyped: rename,
    });
  });
}

/**
 * Asks for one of the labels `inUse` or of the notes, and once more whether
 * to remove it, and takes it off every agent, workspace, and note. `removed` runs after the
 * server did it. A failure shows in `notice`.
 */
export function removeLabel(
  notice: (text: string) => void,
  inUse: readonly string[],
  removed: (label: string) => void,
): void {
  pickLabel(inUse, "Remove which label everywhere?", (label) => {
    const entries = [
      { label: "Keep it", run: () => {} },
      {
        label: `Remove ${label} from every agent, workspace, and note`,
        run: () =>
          void changeEverywhere(notice, "remove", { label }, () =>
            removed(label),
          ),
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
  const all = [...inUse].sort();
  if (!all.length) {
    echo("No agent has a label");
    return;
  }
  const entries = all.map((label) => ({ label, run: () => picked(label) }));
  openPalette(entries, placeholder);
}

async function changeEverywhere(
  notice: (text: string) => void,
  action: "rename" | "remove",
  body: object,
  done: () => void,
): Promise<void> {
  try {
    const { changed, skipped } = await postJson<{
      changed: number;
      skipped?: string[];
    }>(`/api/labels/${action}`, body);
    done();
    const verb = action === "rename" ? "Renamed" : "Removed";
    const base = `${verb} the label in ${changed} ${changed === 1 ? "place" : "places"}`;
    const suffix = skipped?.length
      ? ` (skipped offline: ${skipped.join(", ")})`
      : "";
    echo(`${base}${suffix}`);
  } catch (err) {
    notice(`The label's ${action} failed: ${(err as Error).message}`);
  }
}
