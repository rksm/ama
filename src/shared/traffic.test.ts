import { beforeEach, expect, test } from "bun:test";
import { countTraffic, resetTraffic, trafficCounts } from "./traffic.ts";

beforeEach(() => {
  resetTraffic();
});

test("accumulates calls, bytes, and ms per (machine, operation) and sorts by received bytes descending", () => {
  countTraffic("storm", "ama agent call", 120, 400, 15);
  countTraffic("storm", "ama agent call", 80, 600, 25);
  countTraffic("local", "reading the tasks", 300, 5_000, 40);
  countTraffic("storm", "reading the tasks", 300, 2_500, 30);

  expect(trafficCounts()).toEqual([
    {
      machine: "local",
      operation: "reading the tasks",
      calls: 1,
      sent: 300,
      received: 5_000,
      ms: 40,
    },
    {
      machine: "storm",
      operation: "reading the tasks",
      calls: 1,
      sent: 300,
      received: 2_500,
      ms: 30,
    },
    {
      machine: "storm",
      operation: "ama agent call",
      calls: 2,
      sent: 200,
      received: 1_000,
      ms: 40,
    },
  ]);
});

test("supports incremental streaming updates without inflating call counts", () => {
  countTraffic("storm", "ama agent stream", 0, 0, 0, 1);
  countTraffic("storm", "ama agent stream", 0, 512, 0, 0);
  countTraffic("storm", "ama agent stream", 0, 1_024, 0, 0);
  countTraffic("storm", "ama agent stream", 0, 0, 3_400, 0);

  expect(trafficCounts()).toEqual([
    {
      machine: "storm",
      operation: "ama agent stream",
      calls: 1,
      sent: 0,
      received: 1_536,
      ms: 3_400,
    },
  ]);
});

test("returns snapshots that do not alias internal state", () => {
  countTraffic("local", "ama agent list", 0, 100, 5);
  const first = trafficCounts();
  if (first[0]) first[0].received = 999_999;

  expect(trafficCounts()[0]?.received).toBe(100);
});
