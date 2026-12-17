import { expect, test } from "bun:test";
import {
  type BackfillMessage,
  backfillPrompt,
  checkBackfillMilestones,
  selectBackfillMessages,
} from "./progress.ts";

const sample: BackfillMessage[] = [
  {
    block: "10.0.aaa1",
    at: Date.parse("2026-12-15T10:00:00Z"),
    role: "user",
    text: "Investigate why congestion control drops audio frames under load.",
  },
  {
    block: "20.0.bbb2",
    at: Date.parse("2026-12-15T11:30:00Z"),
    role: "assistant",
    text: "Root cause found: relay kept sending video when audio budget was exhausted.",
  },
  {
    block: "30.0.ccc3",
    at: Date.parse("2026-12-16T14:00:00Z"),
    role: "assistant",
    text: "Merged PR adding audio-priority video suspension and both relay gate checks pass.",
  },
];

test("checkBackfillMilestones validates citations, kinds, and deduplicates blocks", () => {
  const entries = checkBackfillMilestones(
    {
      milestones: [
        {
          text: "Found relay video overspending audio budget",
          kind: "finding",
          source: 2,
        },
        {
          text: "Duplicate on same turn should be dropped",
          kind: "finding",
          source: 2,
        },
        {
          text: "Shipped audio-priority video suspension",
          kind: "shipped",
          source: 3,
        },
        { text: "Out of range", kind: "shipped", source: 99 },
        { text: "Invalid kind", kind: "unknown", source: 1 },
      ],
    },
    sample,
  );
  expect(entries).toEqual([
    {
      at: Date.parse("2026-12-16T14:00:00Z"),
      block: "30.0.ccc3",
      text: "Shipped audio-priority video suspension",
      kind: "shipped",
    },
    {
      at: Date.parse("2026-12-15T11:30:00Z"),
      block: "20.0.bbb2",
      text: "Found relay video overspending audio budget",
      kind: "finding",
    },
  ]);
});

test("selectBackfillMessages keeps full span within character budget", () => {
  const many: BackfillMessage[] = Array.from({ length: 100 }, (_, i) => ({
    block: `${i * 10}.0.aa${i}`,
    at: 1_700_000_000_000 + i * 60_000,
    role: i % 2 === 0 ? "user" : "assistant",
    text: `Turn ${i}: ${"x".repeat(300)}`,
  }));
  const picked = selectBackfillMessages(many, 4_000);
  expect(picked.length).toBeGreaterThan(4);
  expect(picked.length).toBeLessThan(many.length);
  expect(picked[0]?.block).toBe(many[0]?.block);
  expect(picked.at(-1)?.block).toBe(many.at(-1)?.block);
});

test("backfillPrompt includes existing milestones to avoid repetition", () => {
  const prompt = backfillPrompt(sample, ["Shipped audio-priority suspension"]);
  expect(prompt).toContain("Already recorded milestones");
  expect(prompt).toContain("Shipped audio-priority suspension");
  expect(prompt).toContain("[2] 2026-12-15 11:30 assistant:");
});
