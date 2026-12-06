import { expect, test } from "bun:test";
import {
  agentName,
  type LogLinkSpec,
  logApiPath,
  logBufferPath,
  logLink,
  logMarkdownLink,
  logOfLink,
  noteLinkText,
} from "./agent-links.ts";

test("logLink, logOfLink, logApiPath, and logBufferPath cover all seven kinds", () => {
  const cases: {
    spec: LogLinkSpec;
    url: string;
    api: string;
    buffer: string;
  }[] = [
    {
      spec: { kind: "runner", machine: "storm", id: "quiet-otter-k7m2x" },
      url: "ama:log:runner:storm:quiet-otter-k7m2x",
      api: "/api/status/logs/runner/storm/quiet-otter-k7m2x",
      buffer: "/status/log/runner/storm/quiet-otter-k7m2x",
    },
    {
      spec: {
        kind: "runner",
        machine: "agent-1",
        id: "explain-1",
        source: "unit",
      },
      url: "ama:log:runner:agent-1:explain-1?source=unit",
      api: "/api/status/logs/runner/agent-1/explain-1?source=unit",
      buffer: "/status/log/runner/agent-1/explain-1?source=unit",
    },
    {
      spec: {
        kind: "runner",
        machine: "storm",
        id: "explain-1",
        source: "merged",
      },
      url: "ama:log:runner:storm:explain-1?source=merged",
      api: "/api/status/logs/runner/storm/explain-1?source=merged",
      buffer: "/status/log/runner/storm/explain-1?source=merged",
    },
    {
      spec: { kind: "server", machine: "storm" },
      url: "ama:log:server:storm",
      api: "/api/status/logs/server/storm",
      buffer: "/status/log/server/storm",
    },
    {
      spec: { kind: "server", machine: "storm", source: "ring" },
      url: "ama:log:server:storm?source=ring",
      api: "/api/status/logs/server/storm?source=ring",
      buffer: "/status/log/server/storm?source=ring",
    },
    {
      spec: { kind: "server", machine: "airy", source: "journal" },
      url: "ama:log:server:airy?source=journal",
      api: "/api/status/logs/server/airy?source=journal",
      buffer: "/status/log/server/airy?source=journal",
    },
    {
      spec: { kind: "watch", machine: "agent-1" },
      url: "ama:log:watch:agent-1",
      api: "/api/status/logs/watch/agent-1",
      buffer: "/status/log/watch/agent-1",
    },
    {
      spec: { kind: "live", machine: "storm" },
      url: "ama:log:live:storm",
      api: "/api/status/logs/live/storm",
      buffer: "/status/log/live/storm",
    },
    {
      spec: { kind: "app", id: "a1b2c3d4" },
      url: "ama:log:app:a1b2c3d4",
      api: "/api/status/logs/app/a1b2c3d4",
      buffer: "/status/log/app/a1b2c3d4",
    },
    {
      spec: { kind: "page", id: "page-1a2b" },
      url: "ama:log:page:page-1a2b",
      api: "/api/status/logs/page/page-1a2b",
      buffer: "/status/log/page/page-1a2b",
    },
    {
      spec: { kind: "subsystem", name: "copilot" },
      url: "ama:log:subsystem:copilot",
      api: "/api/status/logs/subsystem/copilot",
      buffer: "/status/log/subsystem/copilot",
    },
  ];

  for (const c of cases) {
    expect(logLink(c.spec)).toBe(c.url);
    expect(logOfLink(c.url)).toEqual(c.spec);
    expect(logApiPath(c.spec)).toBe(c.api);
    expect(logBufferPath(c.spec)).toBe(c.buffer);
  }
});

test("runner default source omits ?source= in logLink while logOfLink still parses ?source=runner", () => {
  const spec: LogLinkSpec = {
    kind: "runner",
    machine: "storm",
    id: "abc-1",
    source: "runner",
  };
  expect(logLink(spec)).toBe("ama:log:runner:storm:abc-1");
  expect(logApiPath(spec)).toBe("/api/status/logs/runner/storm/abc-1");
  expect(logBufferPath(spec)).toBe("/status/log/runner/storm/abc-1");
  expect(logOfLink("ama:log:runner:storm:abc-1?source=runner")).toEqual(spec);
});

test("logMarkdownLink escapes brackets and backslashes in labels", () => {
  expect(
    logMarkdownLink("explain [1] \\ unit", {
      kind: "runner",
      machine: "storm",
      id: "explain-1",
      source: "unit",
    }),
  ).toBe(
    "[explain \\[1\\] \\\\ unit](ama:log:runner:storm:explain-1?source=unit)",
  );
});

test("percent-encoding round-trips safe machine labels with spaces or unicode", () => {
  const spec: LogLinkSpec = { kind: "watch", machine: "mac studio" };
  const url = logLink(spec);
  expect(url).toBe("ama:log:watch:mac%20studio");
  expect(logOfLink(url)).toEqual(spec);
  expect(logApiPath(spec)).toBe("/api/status/logs/watch/mac%20studio");
  expect(logBufferPath(spec)).toBe("/status/log/watch/mac%20studio");

  const unicodeSpec: LogLinkSpec = { kind: "server", machine: "büro-1" };
  expect(logOfLink(logLink(unicodeSpec))).toEqual(unicodeSpec);
});

test("agentName rejects ama:log: links just like ama:note: links", () => {
  expect(agentName("ama:log:runner:storm:quiet-otter-k7m2x")).toBeNull();
  expect(agentName("ama:log:server:storm")).toBeNull();
  expect(agentName("ama:log:quiet-otter-k7m2x")).toBeNull();
  expect(agentName("ama:note:relay-plan-wen8j")).toBeNull();
  expect(agentName("ama:storm:quiet-otter-k7m2x")).toBe(
    "storm:quiet-otter-k7m2x",
  );
  expect(agentName("ama:quiet-otter-k7m2x", "storm")).toBe(
    "storm:quiet-otter-k7m2x",
  );
});

test("logOfLink rejects invalid kinds, malformed syntax, bad query params, and path traversal", () => {
  const bad = [
    "",
    "https://example.com",
    "ama:storm:abc-1",
    "ama:note:abc-1",
    "ama:log:",
    "ama:log:unknown:storm",
    "ama:log:runner:storm",
    "ama:log:runner:storm:abc-1:extra",
    "ama:log:runner::abc-1",
    "ama:log:runner:storm:",
    "ama:log:runner:storm:UPPERCASE",
    "ama:log:runner:storm:-leading-dash",
    "ama:log:server:",
    "ama:log:server:storm:extra",
    "ama:log:watch:",
    "ama:log:live:",
    "ama:log:app:",
    "ama:log:app:UPPERCASE",
    "ama:log:app:has_underscore",
    "ama:log:page:",
    "ama:log:page:has.dot",
    "ama:log:subsystem:",
    "ama:log:subsystem:unknown",
    "ama:log:subsystem:Copilot",
    "ama:log:subsystem:123bad",
    // Path traversal (raw and percent-encoded)
    "ama:log:server:..",
    "ama:log:server:.",
    "ama:log:server:%2e%2e",
    "ama:log:server:%2e",
    "ama:log:server:a%2fb",
    "ama:log:server:a%5cb",
    "ama:log:server:a/b",
    "ama:log:server:a\\b",
    "ama:log:watch:..%2fetc",
    "ama:log:live:%2e%2e%2fpasswd",
    "ama:log:runner:..:abc-1",
    "ama:log:runner:storm:..",
    "ama:log:runner:storm:%2e%2e",
    "ama:log:app:../secret",
    "ama:log:app:%2e%2e",
    "ama:log:page:..%2fbad",
    "ama:log:subsystem:../copilot",
    // Control chars, whitespace, fragments, invalid percent-encoding
    "ama:log:server:storm#frag",
    "ama:log:server:storm space",
    "ama:log:server:storm\n",
    "ama:log:server:storm%00",
    "ama:log:server:%ZZ",
    "ama:log:server:%20leading",
    "ama:log:server:trailing%20",
    // Query parameter validation
    "ama:log:runner:storm:abc-1?",
    "ama:log:runner:storm:abc-1?source=",
    "ama:log:runner:storm:abc-1?source=journal",
    "ama:log:runner:storm:abc-1?source=unit&extra=1",
    "ama:log:runner:storm:abc-1?source=unit?again",
    "ama:log:runner:storm:abc-1?foo=bar",
    "ama:log:server:storm?source=unit",
    "ama:log:server:storm?source=merged",
    "ama:log:server:storm?other=ring",
    "ama:log:watch:storm?source=watch",
    "ama:log:live:storm?source=live",
    "ama:log:app:abc123?source=app",
    "ama:log:page:abc123?source=page",
    "ama:log:subsystem:copilot?source=subsystem",
  ];
  for (const url of bad) {
    expect(logOfLink(url)).toBeNull();
  }
});

test("noteLinkText writes an id: link in org and a note link in Markdown (D10)", () => {
  expect(noteLinkText("tide-pool", "Tide [pool] plan", true)).toBe(
    "[[id:tide-pool][Tide {pool} plan]]",
  );
  expect(noteLinkText("tide-pool", "Tide [pool] plan", false)).toBe(
    "[Tide \\[pool\\] plan](ama:note:tide-pool)",
  );
});
