import type { AgentMeta } from "./meta.ts";
import { pinBlockError } from "./pins.ts";
import type { TeamEdit } from "./team.ts";

/** Overrides live with the lead. A link never changes a runner's parent. */
export interface TeamSettings {
  links?: string[];
  topics?: Record<string, string>;
  dismissed?: Record<string, string>;
}

export function memberId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[^:\s/\\?#]{1,128}:[a-z0-9][a-z0-9-]{0,31}$/.test(id)
  );
}

function topicName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= 80 &&
    !/[\n\r]/.test(value)
  );
}

function entries(value: unknown, valid: (s: unknown) => boolean) {
  return (
    value === undefined ||
    (!!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.entries(value).every(([k, v]) => memberId(k) && valid(v)))
  );
}

export function isTeamSettings(value: unknown): value is TeamSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as TeamSettings;
  return (
    (v.links === undefined ||
      (Array.isArray(v.links) && v.links.every(memberId))) &&
    entries(v.topics, topicName) &&
    entries(v.dismissed, (b) => pinBlockError(b) === null)
  );
}

export function isTeamEdit(value: unknown): value is TeamEdit {
  if (!value || typeof value !== "object") return false;
  const v = value as TeamEdit;
  if (v.action === "rename") return topicName(v.from) && topicName(v.topic);
  return (
    memberId(v.id) &&
    (v.action === "add" ||
      v.action === "remove" ||
      (v.action === "move" && topicName(v.topic)) ||
      (v.action === "dismiss" && pinBlockError(v.block) === null))
  );
}

/** The dashboard resolves the members of a topic, the runner serializes edits under meta.lock. */
export function editTeam(
  meta: AgentMeta,
  edit: TeamEdit,
  members: string[],
): AgentMeta {
  const links = new Set(meta.team?.links);
  const topics = { ...meta.team?.topics };
  const dismissed = { ...meta.team?.dismissed };
  switch (edit.action) {
    case "add":
      links.add(edit.id);
      break;
    case "remove":
      links.delete(edit.id);
      delete topics[edit.id];
      delete dismissed[edit.id];
      break;
    case "move":
      topics[edit.id] = edit.topic.trim();
      break;
    case "rename":
      for (const id of members) topics[id] = edit.topic.trim();
      break;
    case "dismiss":
      dismissed[edit.id] = edit.block;
      break;
  }
  const team: TeamSettings = {};
  if (links.size) team.links = [...links];
  if (Object.keys(topics).length) team.topics = topics;
  if (Object.keys(dismissed).length) team.dismissed = dismissed;
  const result: AgentMeta = { ...meta, team };
  if (!Object.keys(team).length) delete result.team;
  return result;
}
