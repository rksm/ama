// The text of a cache miss's divider on the conversation page (BRIEF.org,
// "Agent conversation page"): the cause, the time, the tokens, and the
// dollars when the page has the model's price.

import { lostCost } from "../conversation/cache.ts";
import type { CacheMiss } from "../conversation/entries.ts";
import type { QuotaPrice } from "../view/quota.ts";
import { fmt } from "../view/stats.ts";

/** A span of seconds in whole minutes: "40 s", "48 min", "1 h", "2 h 5 min". */
function span(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

export function missText(miss: CacheMiss, price: QuotaPrice | null): string {
  const cause =
    miss.cause === "branch"
      ? `cache miss at the branch's start · its block was ${span(miss.gap)} old`
      : miss.cause === "pause"
        ? `cache miss · ${span(miss.gap)} pause, ${
            miss.life === null
              ? "the cache's life is unknown"
              : `the cache lived ${span(miss.life)}`
          }`
        : `cache miss · ${span(miss.gap)} after the call before, cause unknown`;
  const tokens = `${miss.lost.toLocaleString("en-US")} tokens ${
    miss.wrote ? "written again" : "read fresh"
  }`;
  const cost = price
    ? ` · ≈ ${fmt.usd(lostCost(miss.lost, miss.wrote, price))}`
    : "";
  return `${cause} · ${tokens}${cost}`;
}
