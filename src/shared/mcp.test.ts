import { describe, expect, test } from "bun:test";
import {
  applyModeForHarness,
  extractCallbackPort,
  extractMcpIssues,
  isMcpHarness,
  type McpServerInfo,
  mapScopeForTarget,
  mergeMcpServers,
  supportsScope,
  validateServerName,
  validateServerSpec,
} from "./mcp.ts";

describe("names and specs", () => {
  test("a harness is one of the four", () => {
    expect(isMcpHarness("pi")).toBe(true);
    expect(isMcpHarness("fake")).toBe(false);
    expect(isMcpHarness(undefined)).toBe(false);
  });

  test("a name holds letters, digits, _, and -", () => {
    expect(validateServerName("my-server_2")).toBeNull();
    expect(validateServerName("")).not.toBeNull();
    expect(validateServerName("a.b")).not.toBeNull();
    expect(validateServerName("a b")).not.toBeNull();
    expect(validateServerName("x".repeat(65))).not.toBeNull();
    expect(validateServerName("-x")).not.toBeNull();
    expect(validateServerName("__proto__")).not.toBeNull();
  });

  test("a stdio server needs a command, a remote one an http URL", () => {
    expect(
      validateServerSpec({ transport: "stdio", command: "npx" }),
    ).toBeNull();
    expect(validateServerSpec({ transport: "stdio" })).toContain("command");
    expect(
      validateServerSpec({
        transport: "stdio",
        command: "x",
        url: "https://e",
      }),
    ).not.toBeNull();
    expect(
      validateServerSpec({ transport: "http", url: "https://e.com/mcp" }),
    ).toBeNull();
    expect(validateServerSpec({ transport: "http", url: "ftp://e" })).toContain(
      "http",
    );
    expect(
      validateServerSpec({ transport: "http", url: "https://e", command: "x" }),
    ).not.toBeNull();
    expect(
      validateServerSpec({ transport: "ws" } as unknown as never),
    ).not.toBeNull();
  });

  test("the types of a spec from JSON are checked", () => {
    const bad = [
      { transport: "stdio", command: "x", args: "a b" },
      { transport: "stdio", command: "x", env: { A: 1 } },
      { transport: "stdio", command: "x", env: { "A-B": "1" } },
      { transport: "http", url: "https://e", bearerTokenEnvVar: "not a var" },
      { transport: "http", url: "https://e", oauth: { callbackPort: 70000 } },
      { transport: "http", url: "https://e", oauth: { scopes: "a" } },
      { transport: "http", url: "https://e", exposure: "loud" },
      { transport: "stdio", command: "x", enabled: "no" },
    ];
    for (const spec of bad) {
      expect(validateServerSpec(spec as never)).not.toBeNull();
    }
  });

  test("each harness refuses what its config cannot hold", () => {
    const sse = { transport: "sse" as const, url: "https://e.com/sse" };
    expect(validateServerSpec(sse, "claude")).toBeNull();
    expect(validateServerSpec(sse, "pi")).toContain("SSE");
    expect(validateServerSpec(sse, "antigravity")).toContain("SSE");
    expect(validateServerSpec(sse, "codex")).toContain("SSE");
    const cwd = { transport: "stdio" as const, command: "x", cwd: "/w" };
    expect(validateServerSpec(cwd, "codex")).toBeNull();
    expect(validateServerSpec(cwd, "claude")).not.toBeNull();
    const secret = {
      transport: "http" as const,
      url: "https://e",
      oauth: { clientId: "c", clientSecret: "s" },
    };
    expect(validateServerSpec(secret, "pi")).toBeNull();
    expect(validateServerSpec(secret, "claude")).toContain("credentials");
    const bearer = {
      transport: "http" as const,
      url: "https://e",
      bearerTokenEnvVar: "TOKEN",
    };
    expect(validateServerSpec(bearer, "codex")).toBeNull();
    expect(validateServerSpec(bearer, "antigravity")).not.toBeNull();
  });
});

describe("scopes and apply modes", () => {
  test("Claude Code has three scopes, Codex and Pi two, Antigravity one", () => {
    expect(supportsScope("claude", "local")).toBe(true);
    expect(supportsScope("codex", "local")).toBe(false);
    expect(supportsScope("pi", "project")).toBe(true);
    expect(supportsScope("antigravity", "project")).toBe(false);
  });

  test("a local server is a project server where no local scope is", () => {
    expect(mapScopeForTarget("local", "claude")).toBe("local");
    expect(mapScopeForTarget("local", "codex")).toBe("project");
    expect(mapScopeForTarget("local", "pi")).toBe("project");
    expect(mapScopeForTarget("local", "antigravity")).toBeNull();
    expect(mapScopeForTarget("project", "antigravity")).toBeNull();
    expect(mapScopeForTarget("user", "antigravity")).toBe("user");
  });

  test("Codex and Pi reload, Claude Code and Antigravity restart", () => {
    expect(applyModeForHarness("codex")).toBe("reload");
    expect(applyModeForHarness("pi")).toBe("reload");
    expect(applyModeForHarness("claude")).toBe("restart");
    expect(applyModeForHarness("antigravity")).toBe("restart");
  });
});

describe("live state", () => {
  test("the callback port is the loopback redirect's", () => {
    const auth = (redirect: string) =>
      `https://auth.example.com/authorize?client_id=x&redirect_uri=${encodeURIComponent(redirect)}&state=s`;
    expect(extractCallbackPort(auth("http://127.0.0.1:33418/callback"))).toBe(
      33418,
    );
    expect(extractCallbackPort(auth("http://localhost:5555/cb"))).toBe(5555);
    expect(extractCallbackPort(auth("http://[::1]:8080/cb"))).toBe(8080);
    expect(extractCallbackPort(auth("https://example.com:4000/cb"))).toBeNull();
    expect(extractCallbackPort(auth("http://127.0.0.1/cb"))).toBeNull();
    expect(
      extractCallbackPort("https://auth.example.com/authorize"),
    ).toBeNull();
    expect(extractCallbackPort("not a url")).toBeNull();
  });

  test("the issues are the servers that need a sign-in or failed", () => {
    expect(
      extractMcpIssues([
        { name: "a", status: "connected" },
        { name: "b", status: "needs-auth" },
        { name: "c", status: "failed", error: "boom" },
        { name: "d", status: "disabled" },
      ]),
    ).toEqual([
      { name: "b", status: "needs-auth" },
      { name: "c", status: "failed", error: "boom" },
    ]);
  });

  const configured = (
    name: string,
    scope: McpServerInfo["scope"],
  ): McpServerInfo => ({
    name,
    harness: "claude",
    scope,
    writable: true,
    enabled: true,
    status: "unknown",
    spec: { transport: "http", url: `https://${name}.example.com/mcp` },
    canReconnect: false,
    canToggle: true,
    canAuth: true,
  });

  test("the live state goes onto the configured server of its scope", () => {
    const merged = mergeMcpServers(
      [configured("docs", "local"), configured("docs", "user")],
      [
        {
          name: "docs",
          scope: "user",
          status: "needs-auth",
          error: "401",
          tools: [{ name: "search" }],
        },
      ],
      "claude",
    );
    expect(merged.map((s) => [s.scope, s.status])).toEqual([
      ["local", "unknown"],
      ["user", "needs-auth"],
    ]);
    expect(merged[1]?.error).toBe("401");
    expect(merged[1]?.tools).toEqual([{ name: "search" }]);
    expect(merged[1]?.canReconnect).toBe(true);
    expect(merged[1]?.spec?.url).toBe("https://docs.example.com/mcp");
  });

  test("without a matching scope, the first configured server takes it", () => {
    const merged = mergeMcpServers(
      [configured("docs", "project"), configured("docs", "user")],
      [{ name: "docs", status: "connected" }],
      "codex",
    );
    expect(merged.map((s) => s.status)).toEqual(["connected", "unknown"]);
    // Codex reloads all its servers, and reconnects none alone.
    expect(merged[0]?.canReconnect).toBe(false);
  });

  test("a server that only the agent knows shows read-only", () => {
    const merged = mergeMcpServers(
      [],
      [
        { name: "plugin:x", scope: "plugin", status: "connected" },
        { name: "claude.ai Gmail", scope: "claudeai", status: "needs-auth" },
      ],
      "claude",
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      name: "plugin:x",
      scope: "plugin",
      writable: false,
      enabled: true,
      canToggle: true,
      canAuth: false,
    });
    expect(merged[1]).toMatchObject({ status: "needs-auth", canAuth: true });
  });
});
