import { type CitedText, isCitedText } from "./meta.ts";
import { memberId } from "./team-settings.ts";

export interface TeamDigest {
  /** Machine label and agent ID, separated by a colon. */
  id: string;
  stamp: string;
  topic: string;
  work: string;
  next: string;
  result?: CitedText;
  followUp?: CitedText;
}

export interface TeamSource extends CitedText {
  worker: string;
}

export interface TeamMilestone extends CitedText {
  worker: string;
  related?: TeamSource[];
}

export function isTeamDigest(value: unknown): value is TeamDigest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Partial<TeamDigest>;
  return (
    memberId(d.id) &&
    [d.stamp, d.topic, d.work, d.next].every(
      (s) => typeof s === "string" && s.trim().length > 0,
    ) &&
    (d.result === undefined || isCitedText(d.result)) &&
    (d.followUp === undefined || isCitedText(d.followUp))
  );
}

function isTeamSource(value: unknown): value is TeamSource {
  return isCitedText(value) && "worker" in value && memberId(value.worker);
}

export function isTeamMilestone(value: unknown): value is TeamMilestone {
  return (
    isTeamSource(value) &&
    (!("related" in value) ||
      value.related === undefined ||
      (Array.isArray(value.related) && value.related.every(isTeamSource)))
  );
}
