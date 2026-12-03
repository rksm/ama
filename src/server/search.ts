// GET /api/search: the full-text search of the sessions on every machine,
// open, closed, and outside ama. The route checks the query and hands it to
// the search, which asks each machine's `ama agent search` and merges their
// answers (src/view/search.ts holds the query and the JSON).

import type { Server } from "bun";
import {
  parseSearchQuery,
  type SearchAnswerJson,
  type SearchQuery,
} from "../view/search.ts";
import { unknownMachine } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { ClosedList } from "./closed.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { Store } from "./state.ts";

/** Searches the sessions on the targets that the query names. Tests pass a stand-in. */
export type SearchSessions = (
  query: SearchQuery,
  targets: readonly Target[],
  signal: AbortSignal,
) => Promise<SearchAnswerJson>;

/** Answers GET /api/search. The route checks the Host first, as every data route does. */
export async function answerSearch(
  req: Request,
  server: Server<undefined>,
  _store: Store,
  targets: readonly Target[],
  _machines: Map<string, MachineClient>,
  _closed: ClosedList,
  searchSessions: SearchSessions | undefined,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const parsed = parseSearchQuery(new URL(req.url).searchParams);
  if (!parsed.ok) return errorResponse(400, parsed.error);
  const { query } = parsed;
  const errors = unknownMachine(query.machine, targets);
  if (errors.length) return errorResponse(400, errors.join("; "));
  // lessismore: no backend of its own yet. Revisit when the machines'
  // search and its fan-out land (session search, phase 2).
  if (!searchSessions)
    return errorResponse(501, "session search backend not yet implemented");
  // A search over every machine can take longer than Bun's 10 s idle limit.
  server.timeout(req, 0);
  const answer = await searchSessions(query, targets, req.signal);
  return Response.json(answer, { headers: { "cache-control": "no-store" } });
}
