import { describe, expect, test } from "bun:test";
import type {
  McpGlobalListResponse,
  McpLoginSession,
  McpServerInfo,
} from "../shared/mcp.ts";
import {
  bannerFor,
  endpointOf,
  formatArgs,
  formFromSpec,
  issueBadge,
  issuesOf,
  maskedPairs,
  matrixRows,
  missingHarnesses,
  parsePairs,
  pollLogin,
  specFromForm,
  splitArgs,
  syncNote,
  syncSummary,
} from "./mcp.ts";

describe("pairs", () => {
  test("headers and env parse one pair per line, and name a bad line", () => {
    expect(parsePairs("Authorization: Bearer x:y\n\n X-A :1", ":")).toEqual({
      Authorization: "Bearer x:y",
      "X-A": "1",
    });
    expect(parsePairs("A=1\nB==2\nC= spaced ", "=")).toEqual({
      A: "1",
      B: "=2",
      C: " spaced ",
    });
    expect(parsePairs("", "=")).toEqual({});
    expect(Object.keys(parsePairs("__proto__=x", "=") as object)).toEqual([
      "__proto__",
    ]);
    expect(parsePairs("nothing here", "=")).toBe(
      '"nothing here" is no KEY=VALUE line',
    );
    expect(parsePairs(": v", ":")).toBe('": v" is no Key: Value line');
  });

  test("the details show the keys and hide the values", () => {
    expect(maskedPairs({ TOKEN: "secret", B: "x" }, "=")).toEqual([
      "TOKEN=•••",
      "B=•••",
    ]);
    expect(maskedPairs({ Authorization: "Bearer s" }, ":")).toEqual([
      "Authorization: •••",
    ]);
    expect(maskedPairs(undefined, ":")).toEqual([]);
  });
});

describe("args", () => {
  test("split at white space, with quotes and backslashes", () => {
    expect(splitArgs(` -y  @a/b "two words" 'it''s' a\\ b "q\\"t"`)).toEqual([
      "-y",
      "@a/b",
      "two words",
      "its",
      "a b",
      'q"t',
    ]);
    expect(splitArgs(`""`)).toEqual([""]);
    expect(splitArgs("  ")).toEqual([]);
    expect(splitArgs(`"open`)).toBe('the quote " does not end');
  });

  test("split one per line once the text has several lines", () => {
    expect(splitArgs("--dir\n /a b \n\n--x")).toEqual(["--dir", "/a b", "--x"]);
  });

  test("show each arg that needs it in single quotes, so they split back as they were", () => {
    expect(formatArgs(["-y", "@a/b", "--x=1"])).toBe("-y @a/b --x=1");
    expect(formatArgs(["/My Drive", "it's"])).toBe(`'/My Drive' 'it'\\''s'`);
    for (const args of [
      ["-y", "pkg"],
      ["/My Drive"],
      ["it's"],
      ["", "x"],
      ['--x="a"'],
      ["a\\b"],
      ["--dir", "/a b", 'q"t'],
    ])
      expect(splitArgs(formatArgs(args))).toEqual(args);
  });
});

test("the endpoint names the transport and the URL or the command", () => {
  expect(endpointOf({ transport: "http", url: "https://x.dev/mcp" })).toBe(
    "http · https://x.dev/mcp",
  );
  expect(
    endpointOf({ transport: "stdio", command: "npx", args: ["-y", "pkg"] }),
  ).toBe("stdio · npx -y pkg");
  expect(endpointOf(undefined)).toBe("");
});

describe("the badge", () => {
  test("counts the sign-ins and the failures", () => {
    expect(issueBadge([])).toBeNull();
    expect(issueBadge([{ name: "a", status: "needs-auth" }])).toEqual({
      text: "MCP: 1 needs auth",
      kind: "needs-auth",
    });
    expect(
      issueBadge([
        { name: "a", status: "failed" },
        { name: "b", status: "failed" },
      ]),
    ).toEqual({ text: "MCP: 2 failed", kind: "failed" });
    expect(
      issueBadge([
        { name: "a", status: "needs-auth" },
        { name: "b", status: "failed" },
      ]),
    ).toEqual({ text: "MCP: 2 issues", kind: "failed" });
  });

  test("reads the issues of the API's agent and of the store's record, and drops bad ones", () => {
    const issue = { name: "a", status: "failed" };
    expect(issuesOf({ mcpIssues: [issue, { name: 1 }] })).toEqual([
      { name: "a", status: "failed" },
    ]);
    expect(issuesOf({ record: { runner: { mcpIssues: [issue] } } })).toEqual([
      { name: "a", status: "failed" },
    ]);
    expect(issuesOf({ record: { runner: {} } })).toEqual([]);
    expect(issuesOf(null)).toEqual([]);
  });
});

describe("sync", () => {
  test("a local Claude server lands in a project of Codex and Pi, with a warning", () => {
    const codex = syncNote("claude", "local", "codex");
    expect(codex.scope).toBe("project");
    expect(codex.warning).toContain(".codex/config.toml");
    expect(syncNote("claude", "local", "pi").warning).toContain(".pi/mcp.json");
    expect(syncNote("claude", "local", "antigravity")).toEqual({
      scope: null,
      note: "no project scope",
    });
    expect(syncNote("codex", "project", "antigravity").scope).toBeNull();
    expect(syncNote("codex", "user", "antigravity")).toEqual({
      scope: "user",
      note: "global",
    });
    expect(syncNote("codex", "project", "pi").warning).toBeUndefined();
  });

  test("the summary names each target's outcome", () => {
    expect(
      syncSummary("Added to", "claude", [
        { harness: "codex", ok: true },
        { harness: "pi", ok: true },
        { harness: "antigravity", ok: true, skipped: "no project scope" },
        { harness: "claude", ok: false, error: "locked" },
      ]),
    ).toBe(
      "Added to Claude Code; synced to Codex, Pi; skipped Antigravity (no project scope); failed Claude Code (locked)",
    );
    expect(syncSummary("Added to", "pi")).toBe("Added to Pi");
  });
});

test("the banner follows the change's apply mode and what the agent took live", () => {
  expect(bannerFor({ ok: true, applyMode: "restart" }, "reload", null)).toBe(
    "restart",
  );
  expect(bannerFor({ ok: true }, "restart", null)).toBe("restart");
  expect(bannerFor({ ok: true, reloaded: false }, "reload", null)).toBe(
    "reload",
  );
  // Claude Code's toggle takes effect live.
  expect(
    bannerFor(
      { ok: true, applyMode: "restart", reloaded: true },
      "restart",
      null,
    ),
  ).toBeNull();
  // A reload that worked ends a reload's banner, not a due restart.
  expect(
    bannerFor({ ok: true, reloaded: true }, "reload", "reload"),
  ).toBeNull();
  expect(bannerFor({ ok: true, reloaded: true }, "restart", "restart")).toBe(
    "restart",
  );
  expect(bannerFor({ ok: true }, "reload", "reload")).toBe("reload");
  expect(
    bannerFor({ ok: false, applyMode: "restart" }, "restart", null),
  ).toBeNull();
});

describe("the form", () => {
  test("an HTTP server takes only the fields that its harness holds", () => {
    const form = {
      ...formFromSpec("gh"),
      url: "https://api.dev/mcp",
      headers: "X-A: 1",
      bearerTokenEnvVar: "TOKEN",
      clientId: "id",
      clientSecret: "s",
      scopes: "a  b",
      registration: "dcr",
      command: "ignored",
    };
    expect(specFromForm(form, "codex")).toEqual({
      spec: {
        transport: "http",
        url: "https://api.dev/mcp",
        headers: { "X-A": "1" },
        bearerTokenEnvVar: "TOKEN",
        oauth: { clientId: "id", clientSecret: "s", scopes: ["a", "b"] },
      },
    });
    // Claude keeps no client secret in its config, and only Pi a registration.
    expect(specFromForm(form, "claude")).toEqual({
      spec: {
        transport: "http",
        url: "https://api.dev/mcp",
        headers: { "X-A": "1" },
        bearerTokenEnvVar: "TOKEN",
        oauth: { clientId: "id", scopes: ["a", "b"] },
      },
    });
    expect(specFromForm(form, "antigravity")).toEqual({
      spec: {
        transport: "http",
        url: "https://api.dev/mcp",
        headers: { "X-A": "1" },
      },
    });
  });

  test("a stdio server splits its args and env, and Pi keeps its own fields", () => {
    const form = {
      ...formFromSpec("fs"),
      transport: "stdio" as const,
      command: "npx",
      args: '-y "@a/b c"',
      env: "A=1",
      cwd: "/w",
      exposure: "direct",
      description: "Files",
    };
    expect(specFromForm(form, "pi", false)).toEqual({
      spec: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@a/b c"],
        env: { A: "1" },
        cwd: "/w",
        exposure: "direct",
        description: "Files",
        enabled: false,
      },
    });
    expect(specFromForm(form, "claude")).toEqual({
      spec: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@a/b c"],
        env: { A: "1" },
      },
    });
  });

  test("names the first problem", () => {
    const form = formFromSpec("");
    expect(specFromForm(form, "pi")).toEqual({
      error: "the server needs a name",
    });
    expect(specFromForm({ ...form, name: "a b" }, "pi")).toHaveProperty(
      "error",
    );
    expect(specFromForm({ ...form, name: "a", url: "ftp://x" }, "pi")).toEqual({
      error: 'the URL "ftp://x" is no http or https URL',
    });
    expect(
      specFromForm({ ...form, name: "a", url: "https://x", env: "?" }, "pi"),
    ).toEqual({ spec: { transport: "http", url: "https://x" } });
    expect(
      specFromForm(
        { ...form, name: "a", transport: "stdio", command: "x", env: "?" },
        "pi",
      ),
    ).toEqual({ error: 'Env: "?" is no KEY=VALUE line' });
    expect(
      specFromForm(
        { ...form, name: "a", transport: "sse", url: "https://x" },
        "codex",
      ),
    ).toHaveProperty("error");
  });

  test("an edited server's form gives back its spec", () => {
    const stdio = {
      transport: "stdio" as const,
      command: "uvx",
      args: ["srv", "--root", "/a b", "it's", ""],
      env: { K: " v ", L: "a=b" },
      cwd: "/w",
    };
    expect(specFromForm(formFromSpec("s", "project", stdio), "codex")).toEqual({
      spec: stdio,
    });
    const http = {
      transport: "http" as const,
      url: "https://x.dev/mcp",
      headers: { Authorization: "Bearer a: b" },
      oauth: { clientId: "id", scopes: ["read,write", "admin"] },
    };
    expect(specFromForm(formFromSpec("h", "user", http), "codex")).toEqual({
      spec: http,
    });
  });
});

const server = (
  name: string,
  harness: McpServerInfo["harness"],
  more: Partial<McpServerInfo> = {},
): McpServerInfo => ({
  name,
  harness,
  scope: "user",
  writable: true,
  enabled: true,
  status: "unknown",
  spec: { transport: "http", url: "https://x" },
  canReconnect: false,
  canToggle: true,
  canAuth: false,
  ...more,
});

test("the matrix groups the servers by name, and finds where they are missing", () => {
  const list: McpGlobalListResponse = {
    machine: "storm",
    machines: [],
    harnesses: {
      claude: {
        profile: "claude",
        servers: [
          server("gh", "claude", { scope: "project" }),
          server("gh", "claude"),
          server("plug", "claude", { scope: "plugin", spec: undefined }),
        ],
      },
      codex: { profile: "codex", servers: [server("gh", "codex")] },
      pi: { profile: "pi", servers: [] },
      antigravity: { profile: "agy", servers: [], error: "no config" },
    },
  };
  const rows = matrixRows(list);
  expect(rows.map((r) => r.name)).toEqual(["gh", "plug"]);
  expect(rows[0]?.cells.claude?.scope).toBe("user");
  expect(Object.keys(rows[0]?.cells ?? {})).toEqual(["claude", "codex"]);
  expect(rows[0] && missingHarnesses(rows[0], list)).toEqual({
    from: "claude",
    targets: ["pi"],
  });
  // A plugin's server has no spec to copy.
  expect(rows[1] && missingHarnesses(rows[1], list)).toBeNull();
});

describe("the sign-in's poll", () => {
  const session = (state: McpLoginSession["state"]): McpLoginSession => ({
    loginId: "l1",
    serverName: "gh",
    harness: "codex",
    machine: "storm",
    state,
    canPasteCallback: true,
  });

  test("asks until the login ends, and hands on each state", async () => {
    const states = [
      session("starting"),
      session("awaiting-auth"),
      session("completed"),
    ];
    const urls: string[] = [];
    const seen: string[] = [];
    const get = (async (url: string) => {
      urls.push(url);
      return states.shift();
    }) as <T>(url: string, signal: AbortSignal) => Promise<T>;
    const last = await pollLogin(
      "l 1",
      (s) => seen.push(s.state),
      new AbortController().signal,
      get,
      1,
    );
    expect(last.state).toBe("completed");
    expect(seen).toEqual(["starting", "awaiting-auth", "completed"]);
    expect(urls[0]).toBe("/api/mcp/logins/l%201");
  });

  test("stops at an abort, also while it waits", async () => {
    const controller = new AbortController();
    let asks = 0;
    const get = (async () => {
      asks++;
      return session("awaiting-auth");
    }) as <T>(url: string, signal: AbortSignal) => Promise<T>;
    const poll = pollLogin("l1", () => {}, controller.signal, get, 60_000);
    await Bun.sleep(5);
    controller.abort();
    await expect(poll).rejects.toThrow();
    expect(asks).toBe(1);
  });

  test("passes the server's error on", async () => {
    const get = (async () => {
      throw new Error("no such login");
    }) as <T>(url: string, signal: AbortSignal) => Promise<T>;
    await expect(
      pollLogin("l1", () => {}, new AbortController().signal, get, 1),
    ).rejects.toThrow("no such login");
  });
});
