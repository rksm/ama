import {
  type AgentMeta,
  applyAgentLabels,
  applyAgentPins,
  applyAgentSummary,
  applyManualStatus,
  applySilence,
  applyWorkspaceLabels,
} from "../../view/meta.ts";
import type { MachineClient } from "../machine.ts";

/** In-memory replies for the dashboard routes and refresh tests. */
export function metadataCommands(): MachineClient["run"] {
  const agents = new Map<string, AgentMeta>();
  const workspaces = new Map<string, string[]>();
  return async ([kind, action, command = "", id = ""], input = "") => {
    const data = JSON.parse(String(input) || "{}");
    if (kind === "workspace" && action === "label") {
      const labels =
        applyWorkspaceLabels(workspaces.get(command), data.add, data.remove) ??
        [];
      workspaces.set(command, labels);
      const updatedAgents: Record<string, AgentMeta> = {};
      for (const [key, meta] of agents) {
        if (!key.startsWith(`${command}:`)) continue;
        const next = applyAgentLabels(meta, [], data.remove);
        agents.set(key, next);
        updatedAgents[key] = next;
      }
      return JSON.stringify({
        labels,
        workspace: { id: command, labels },
        updatedAgents,
      });
    }
    if (action !== "meta") return "";
    if (command === "claim") return '{"ok":true}';
    if (command === "line") return JSON.stringify({ id, line: data.line });
    if (command === "rename-label") return '{"changed":2}';
    if (command === "unsilence-all")
      return JSON.stringify({ cleared: [...agents.keys()] });
    if (command !== "set") return "";
    const old = agents.get(id) ?? {};
    let next: AgentMeta;
    switch (data.action) {
      case "labels":
        next = applyAgentLabels(old, data.add, data.remove);
        break;
      case "pins":
        next = applyAgentPins(old, data.change);
        break;
      case "manualStatus":
        next = applyManualStatus(old, data.status);
        break;
      case "silence":
        next = applySilence(old, data.silence);
        break;
      case "summary":
        next = applyAgentSummary(old, data.summary);
        break;
      default:
        throw new Error(data.action);
    }
    agents.set(id, next);
    return JSON.stringify(next);
  };
}
