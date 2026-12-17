import type { CitedText } from "./meta.ts";

export interface TeamMember {
  stamp?: string;
  requestCount?: number;
  hidden?: boolean;
  id: string; // machine label:agent id
  name: string;
  state: string; // Working, Waiting, Idle, Closed, State unknown, Blocked, Done...
  active: boolean;
  at: number; // last activity ms
  topic: string;
  linked?: boolean; // can detach
  closed?: boolean;
  work?: string;
  next?: string;
  result?: CitedText;
  request?: string; // human action
  followUp?: CitedText; // candidate until the lead has had time to act
}

export type TeamEdit =
  | { action: "add" | "remove"; id: string }
  | { action: "move"; id: string; topic: string }
  | { action: "rename"; from: string; topic: string }
  | { action: "dismiss"; id: string; block: string };
