// The workspaces of a machine of runners: their list, with the ones that
// no open agent shows, and the routes that rename a workspace and move it
// in the order, through `ama workspace` (RUNTIME.org, "The machine
// commands"). A workspace keeps its ID, so its labels and its summary line
// stay with it.
//
// - POST /api/workspaces/<machine>/<workspace>/rename {name}
// - POST /api/workspaces/<machine>/<workspace>/move {after}: after the
//   workspace `after`, or first for null
//
// Both answer the workspace file as the machine wrote it.

import type { Target } from "../herdr/client.ts";
import { isName } from "../runner/paths.ts";
import type { Workspace } from "../runner/record.ts";
import { findMachine } from "../view/view.ts";
import { isLabel, MAX_LABEL_LENGTH } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient } from "./machine.ts";

/** All workspace files of the machine's session, in their order. */
export async function machineWorkspaces(
  machine: MachineClient,
): Promise<Workspace[]> {
  const { workspaces } = JSON.parse(await machine.run(["agent", "list"])) as {
    workspaces: Workspace[];
  };
  return workspaces.toSorted((a, b) => a.order - b.order);
}

/** A name from a dialog, trimmed, or null when it is empty or too long. */
export function nameOf(value: unknown): string | null {
  const name = typeof value === "string" ? value.trim() : "";
  return name && isLabel(name) ? name : null;
}

export const NAME_ERROR = `name must be 1 to ${MAX_LABEL_LENGTH} characters, without control characters`;

/** Answers the rename or the move of a workspace. The caller has checked the request. */
export async function workspaceRoute(
  req: Request,
  path: { machine: string; workspace: string },
  action: "rename" | "move",
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const target = findMachine(targets, path.machine);
  const machine = target && machines.get(target.id);
  if (!machine) {
    return errorResponse(
      409,
      "only a machine of runners renames and moves its workspaces",
    );
  }
  if (!isName(path.workspace)) return errorResponse(404, "no such workspace");
  const body = await req.json().catch(() => undefined);
  let args: string[];
  let stdin = "";
  if (action === "rename") {
    const name = nameOf(body?.name);
    if (!name) return errorResponse(400, NAME_ERROR);
    // A name can hold any text, and SSH passes only plain words.
    args = ["workspace", "rename", path.workspace, "--json"];
    stdin = JSON.stringify({ name });
  } else {
    const after: unknown = body?.after;
    if (after !== null && (typeof after !== "string" || !isName(after))) {
      return errorResponse(400, "after must be a workspace ID or null");
    }
    args = [
      "workspace",
      "move",
      path.workspace,
      ...(after === null ? ["--first"] : ["--after", after]),
    ];
  }
  try {
    return Response.json(JSON.parse(await machine.run(args, stdin)));
  } catch (err) {
    return errorResponse(502, err instanceof Error ? err.message : String(err));
  }
}
