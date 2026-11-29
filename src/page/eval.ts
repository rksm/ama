// ama live eval page/<id> in a page (BRIEF.org, "Evaluation"). The server
// names an evaluation on the page's stream with the event "eval" and a
// token. The page imports the module from the server's own origin, which
// the pages' CSP allows (BRIEF.org, "The pages' reload"), calls its default
// export with the page's live object, and posts the answer back.

import { answerOf } from "../live/answer.ts";

export async function evaluate(token: string, live: () => unknown) {
  const url = `/api/eval/${encodeURIComponent(token)}`;
  const answer = await answerOf(() => import(url), live);
  // A page that cannot answer leaves the evaluation to its end: the server
  // answers it once the page's stream closes.
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(answer),
  }).catch(() => {});
}
