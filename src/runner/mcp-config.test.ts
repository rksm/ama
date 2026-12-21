// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code and Pi read a header's ${NAME} from the environment
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addConfiguredServer,
  claudeProjectKey,
  fromNative,
  listConfiguredServers,
  logoutMcpServer,
  type McpChild,
  type McpLoginEvent,
  type McpSpawn,
  readOnlyReason,
  removeConfiguredServer,
  runMcpLoginBridge,
  syncConfiguredServer,
  tableHeader,
  toggleConfiguredServer,
  toNative,
} from "./mcp-config.ts";

let dir: string;
let home: string;
let cwd: string;
let env: Record<string, string>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-mcp-")));
  home = join(dir, "home");
  cwd = join(dir, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  // HOME only: no harness variable of the test's own environment counts.
  env = { HOME: home };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const stdio = (command: string, args: string[] = []) => ({
  transport: "stdio" as const,
  command,
  args,
});

describe("symlinks and read-only files", () => {
  test("a write goes through a chain of links to its file, and keeps them", () => {
    // ~/.codex/config.toml -> store/config.toml -> configs/config.storm.toml,
    // as Home Manager links it, with a store that is writable here.
    const target = join(dir, "configs", "config.storm.toml");
    mkdirSync(join(dir, "configs"));
    writeFileSync(
      target,
      '# Robert\'s settings\nmodel = "gpt" # the model\n\n[features]\napps = false\n',
    );
    chmodSync(target, 0o640);
    mkdirSync(join(dir, "store"));
    symlinkSync(target, join(dir, "store", "config.toml"));
    mkdirSync(join(home, ".codex"));
    const link = join(home, ".codex", "config.toml");
    symlinkSync(join(dir, "store", "config.toml"), link);

    const result = addConfiguredServer({
      harness: "codex",
      name: "docs",
      scope: "user",
      spec: { transport: "http", url: "https://docs.example.com/mcp" },
      env,
    });
    expect(result).toEqual({ ok: true, applyMode: "reload" });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(dir, "store", "config.toml"));
    expect(lstatSync(join(dir, "store", "config.toml")).isSymbolicLink()).toBe(
      true,
    );
    expect(statSync(target).mode & 0o777).toBe(0o640);
    expect(readFileSync(target, "utf8")).toBe(
      '# Robert\'s settings\nmodel = "gpt" # the model\n\n[features]\napps = false\n\n[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\n',
    );
    // No temporary file stays behind.
    expect(require("node:fs").readdirSync(join(dir, "configs"))).toEqual([
      "config.storm.toml",
    ]);
  });

  test("a JSON config behind a link keeps the link and its other keys", () => {
    const target = join(dir, "real-mcp.json");
    writeFileSync(target, JSON.stringify({ other: 1, mcpServers: {} }));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const link = join(home, ".pi", "agent", "mcp.json");
    symlinkSync(target, link);
    const result = addConfiguredServer({
      harness: "pi",
      name: "fs",
      scope: "user",
      spec: stdio("npx", ["-y", "fs"]),
      env,
    });
    expect(result.ok).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(json(target)).toEqual({
      other: 1,
      mcpServers: { fs: { command: "npx", args: ["-y", "fs"] } },
    });
  });

  test("a file in the Nix store is read-only, also behind a link", () => {
    const store = realpathSync(process.execPath);
    if (!store.startsWith("/nix/store/")) return;
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    const link = join(home, ".gemini", "config", "mcp_config.json");
    symlinkSync(store, link);
    expect(readOnlyReason(link)).toContain("Nix store");
    const result = addConfiguredServer({
      harness: "antigravity",
      name: "fs",
      scope: "user",
      spec: stdio("npx"),
      env,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Nix store");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("a file without write permission is read-only", () => {
    if (process.getuid?.() === 0) return;
    const file = join(cwd, ".mcp.json");
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { a: { command: "a" } } }),
    );
    chmodSync(file, 0o444);
    const [server] = listConfiguredServers({
      harness: "claude",
      cwd,
      env,
    }).filter((s) => s.scope === "project");
    expect(server?.writable).toBe(false);
    expect(server?.readOnlyReason).toContain("not writable");
    const result = removeConfiguredServer({
      harness: "claude",
      name: "a",
      scope: "project",
      cwd,
      env,
    });
    expect(result.ok).toBe(false);
    expect(json(file).mcpServers.a).toBeDefined();
  });

  test("a link to a missing file is read-only", () => {
    const link = join(dir, "dangling.json");
    symlinkSync(join(dir, "nothing.json"), link);
    expect(readOnlyReason(link)).toContain("does not exist");
  });

  test("a new file gets its folders and mode 600", () => {
    const result = addConfiguredServer({
      harness: "codex",
      name: "fs",
      scope: "project",
      cwd,
      spec: { ...stdio("npx"), env: { TOKEN: "secret" } },
      env,
    });
    expect(result.ok).toBe(true);
    const file = join(cwd, ".codex", "config.toml");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(
      '[mcp_servers.fs]\ncommand = "npx"\n\n[mcp_servers.fs.env]\nTOKEN = "secret"\n',
    );
  });
});

describe("Claude Code", () => {
  test("user servers go to ~/.claude.json, or to CLAUDE_CONFIG_DIR's", () => {
    const spec = stdio("echo", ["hi"]);
    addConfiguredServer({
      harness: "claude",
      name: "u",
      scope: "user",
      spec,
      env,
    });
    expect(json(join(home, ".claude.json")).mcpServers.u).toEqual({
      type: "stdio",
      command: "echo",
      args: ["hi"],
      env: {},
    });
    // Also when the variable names ~/.claude, as Claude Code 2.1.332 does.
    const claudeDir = join(home, ".claude");
    addConfiguredServer({
      harness: "claude",
      name: "c",
      scope: "user",
      spec,
      env: { ...env, CLAUDE_CONFIG_DIR: claudeDir },
    });
    expect(json(join(claudeDir, ".claude.json")).mcpServers.c).toBeDefined();
    // --config-dir wins over the variable.
    const other = join(dir, "other");
    addConfiguredServer({
      harness: "claude",
      name: "o",
      scope: "user",
      spec,
      configDir: other,
      env: { ...env, CLAUDE_CONFIG_DIR: claudeDir },
    });
    expect(json(join(other, ".claude.json")).mcpServers.o).toBeDefined();
  });

  test("local servers sit under the main checkout's root, also from a worktree", () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(
      join(repo, ".git", "worktrees", "wt", "commondir"),
      "../..\n",
    );
    const worktree = join(dir, "repo.wt");
    mkdirSync(join(worktree, "sub"), { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`,
    );
    expect(claudeProjectKey(join(worktree, "sub"))).toBe(repo);
    expect(claudeProjectKey(join(repo))).toBe(repo);
    // A path with no .git in any ancestor stays itself (even if /tmp/.git exists).
    expect(claudeProjectKey("/ama-no-git-ancestor/work")).toBe(
      "/ama-no-git-ancestor/work",
    );

    addConfiguredServer({
      harness: "claude",
      name: "l",
      scope: "local",
      cwd: join(worktree, "sub"),
      spec: {
        transport: "http",
        url: "https://e.com/mcp",
        headers: { "X-Key": "v" },
        bearerTokenEnvVar: "TOKEN",
        oauth: { clientId: "cid", callbackPort: 5555, scopes: ["a", "b"] },
      },
      env,
    });
    expect(
      json(join(home, ".claude.json")).projects[repo].mcpServers.l,
    ).toEqual({
      type: "http",
      url: "https://e.com/mcp",
      headers: { "X-Key": "v", Authorization: "Bearer ${TOKEN}" },
      oauth: { clientId: "cid", callbackPort: 5555, scopes: "a b" },
    });
    const [server] = listConfiguredServers({
      harness: "claude",
      cwd: join(worktree, "sub"),
      env,
    });
    expect(server).toMatchObject({
      name: "l",
      scope: "local",
      enabled: true,
      authStatus: "bearer-token",
      canAuth: true,
      spec: {
        transport: "http",
        headers: { "X-Key": "v" },
        bearerTokenEnvVar: "TOKEN",
        oauth: { clientId: "cid", callbackPort: 5555, scopes: ["a", "b"] },
      },
    });
  });

  test("project servers go to .mcp.json, and a toggle into the project's list", () => {
    addConfiguredServer({
      harness: "claude",
      name: "p",
      scope: "project",
      cwd,
      spec: { transport: "sse", url: "https://e.com/sse" },
      env,
    });
    expect(json(join(cwd, ".mcp.json"))).toEqual({
      mcpServers: { p: { type: "sse", url: "https://e.com/sse" } },
    });
    // Without a folder, Claude Code has no switch.
    expect(listConfiguredServers({ harness: "claude", env })).toEqual([]);
    expect(
      toggleConfiguredServer({
        harness: "claude",
        name: "p",
        enabled: false,
        env,
      }).ok,
    ).toBe(false);

    const off = toggleConfiguredServer({
      harness: "claude",
      name: "p",
      enabled: false,
      cwd,
      env,
    });
    expect(off).toEqual({ ok: true, applyMode: "restart" });
    const projectKey = claudeProjectKey(cwd);
    expect(
      json(join(home, ".claude.json")).projects[projectKey].disabledMcpServers,
    ).toEqual(["p"]);
    const [server] = listConfiguredServers({ harness: "claude", cwd, env });
    expect(server).toMatchObject({ enabled: false, status: "disabled" });
    toggleConfiguredServer({
      harness: "claude",
      name: "p",
      enabled: true,
      cwd,
      env,
    });
    expect(
      json(join(home, ".claude.json")).projects[projectKey].disabledMcpServers,
    ).toEqual([]);
  });

  test("a name in two scopes needs its scope for a change", () => {
    const spec = stdio("x");
    addConfiguredServer({
      harness: "claude",
      name: "d",
      scope: "user",
      spec,
      env,
    });
    addConfiguredServer({
      harness: "claude",
      name: "d",
      scope: "project",
      cwd,
      spec,
      env,
    });
    const ambiguous = removeConfiguredServer({
      harness: "claude",
      name: "d",
      cwd,
      env,
    });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error).toContain("project and user");
    expect(
      removeConfiguredServer({
        harness: "claude",
        name: "d",
        scope: "user",
        cwd,
        env,
      }).ok,
    ).toBe(true);
    expect(json(join(home, ".claude.json")).mcpServers).toEqual({});
    expect(json(join(cwd, ".mcp.json")).mcpServers.d).toBeDefined();
  });
});

describe("Codex", () => {
  const file = () => join(home, ".codex", "config.toml");
  const write = (text: string) => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(file(), text);
  };

  test("a server's tables are replaced in place, and comments stay", () => {
    write(
      [
        "# top",
        'model = "x"',
        "",
        "[mcp_servers.a]",
        'command = "old" # old comment',
        "",
        "[mcp_servers.a.env]",
        'OLD = "1"',
        "",
        "# the b server",
        '[mcp_servers."b"]',
        'url = "https://b"',
        "",
        "[profiles.fast]",
        'model = "y"',
        "",
      ].join("\n"),
    );
    const result = addConfiguredServer({
      harness: "codex",
      name: "a",
      scope: "user",
      spec: {
        transport: "http",
        url: "https://a.example.com/mcp",
        headers: { "X-Api-Key": "k", "x.dotted": 'q"uote' },
        bearerTokenEnvVar: "A_TOKEN",
        oauth: {
          clientId: "cid",
          clientSecret: "sec",
          callbackPort: 4567,
          scopes: ["read", "write"],
        },
        enabled: false,
      },
      env,
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(file(), "utf8")).toBe(
      [
        "# top",
        'model = "x"',
        "",
        "[mcp_servers.a]",
        'url = "https://a.example.com/mcp"',
        'bearer_token_env_var = "A_TOKEN"',
        'scopes = ["read", "write"]',
        "enabled = false",
        "",
        "[mcp_servers.a.http_headers]",
        'X-Api-Key = "k"',
        '"x.dotted" = "q\\"uote"',
        "",
        "[mcp_servers.a.oauth]",
        'client_id = "cid"',
        'client_secret = "sec"',
        "callback_port = 4567",
        "",
        "# the b server",
        '[mcp_servers."b"]',
        'url = "https://b"',
        "",
        "[profiles.fast]",
        'model = "y"',
        "",
      ].join("\n"),
    );
    const [a, b] = listConfiguredServers({ harness: "codex", env });
    expect(a).toMatchObject({
      name: "a",
      enabled: false,
      status: "disabled",
      spec: {
        transport: "http",
        headers: { "X-Api-Key": "k", "x.dotted": 'q"uote' },
        bearerTokenEnvVar: "A_TOKEN",
        oauth: { clientId: "cid", clientSecret: "sec", callbackPort: 4567 },
      },
    });
    expect(b?.spec).toEqual({
      transport: "http",
      url: "https://b",
      enabled: true,
    });
  });

  test("toggle and remove keep the rest of the file", () => {
    write(
      '# keep me\n[mcp_servers.s]\n# rotates monthly\ncommand = "npx"\nargs = ["-y", "s"]\nstartup_timeout_sec = 20.0\n\n[mcp_servers.s.env]\nA = "b" # why\n\n\n[other]\nx = 1\n',
    );
    toggleConfiguredServer({
      harness: "codex",
      name: "s",
      enabled: false,
      env,
    });
    // Only the enabled line changes: comments, 20.0, and the gap stay.
    expect(readFileSync(file(), "utf8")).toBe(
      '# keep me\n[mcp_servers.s]\nenabled = false\n# rotates monthly\ncommand = "npx"\nargs = ["-y", "s"]\nstartup_timeout_sec = 20.0\n\n[mcp_servers.s.env]\nA = "b" # why\n\n\n[other]\nx = 1\n',
    );
    toggleConfiguredServer({
      harness: "codex",
      name: "s",
      enabled: true,
      env,
    });
    expect(readFileSync(file(), "utf8")).toBe(
      '# keep me\n[mcp_servers.s]\n# rotates monthly\ncommand = "npx"\nargs = ["-y", "s"]\nstartup_timeout_sec = 20.0\n\n[mcp_servers.s.env]\nA = "b" # why\n\n\n[other]\nx = 1\n',
    );
    write(
      '# keep me\n[mcp_servers.s]\ncommand = "npx"\nargs = ["-y", "s"]\n\n[other]\nx = 1\n',
    );
    toggleConfiguredServer({ harness: "codex", name: "s", enabled: true, env });
    expect(readFileSync(file(), "utf8")).toBe(
      '# keep me\n[mcp_servers.s]\ncommand = "npx"\nargs = ["-y", "s"]\n\n[other]\nx = 1\n',
    );
    expect(
      removeConfiguredServer({ harness: "codex", name: "s", env }).ok,
    ).toBe(true);
    expect(readFileSync(file(), "utf8")).toBe("# keep me\n\n[other]\nx = 1\n");
  });

  test("a server in another TOML form is left alone", () => {
    const text = '[mcp_servers]\ninline = { command = "x" }\n';
    write(text);
    const result = toggleConfiguredServer({
      harness: "codex",
      name: "inline",
      enabled: false,
      env,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("by hand");
    expect(readFileSync(file(), "utf8")).toBe(text);
  });

  test("a broken file is an error, not an empty list", () => {
    write("[mcp_servers.a\n");
    expect(() => listConfiguredServers({ harness: "codex", env })).toThrow(
      "does not parse",
    );
  });

  test("table headers are read with quoted and spaced keys", () => {
    expect(tableHeader("[mcp_servers.a]")).toEqual(["mcp_servers", "a"]);
    expect(tableHeader(' [ mcp_servers . "a b" . env ] # c')).toEqual([
      "mcp_servers",
      "a b",
      "env",
    ]);
    expect(tableHeader("[[mcp_servers.'x'.list]]")).toEqual([
      "mcp_servers",
      "x",
      "list",
    ]);
    expect(tableHeader('  ["a", "b"],')).toBeNull();
    expect(tableHeader('x = "[a]"')).toBeNull();
  });
});

describe("Pi and Antigravity", () => {
  test("Pi keeps a bearer token as a header, and its own fields", () => {
    const spec = {
      transport: "http" as const,
      url: "https://e.com/mcp",
      headers: { "X-K": "v" },
      bearerTokenEnvVar: "TOK",
      oauth: {
        clientId: "cid",
        clientSecret: "sec",
        callbackPort: 4567,
        scopes: ["a", "b"],
        clientRegistration: "dcr" as const,
      },
      enabled: false,
      exposure: "direct" as const,
      description: "Docs",
    };
    const native = toNative("pi", spec);
    // As `pi mcp add` 1.7 writes it.
    expect(native).toEqual({
      url: "https://e.com/mcp",
      headers: { "X-K": "v", Authorization: "Bearer ${TOK}" },
      oauth: {
        clientId: "cid",
        clientSecret: "sec",
        callbackPort: 4567,
        scope: "a b",
        clientRegistration: "dcr",
      },
      enabled: false,
      exposure: "direct",
      description: "Docs",
    });
    expect(fromNative("pi", native)).toEqual(spec);
  });

  test("Pi's project servers are in .pi/mcp.json, and an override has no spec", () => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(
      join(cwd, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { tools: { enabled: false } } }),
    );
    addConfiguredServer({
      harness: "pi",
      name: "tools",
      scope: "user",
      spec: stdio("uvx", ["tools"]),
      env: { ...env, PI_CODING_AGENT_DIR: join(dir, "pi") },
    });
    expect(json(join(dir, "pi", "mcp.json")).mcpServers.tools).toBeDefined();
    const servers = listConfiguredServers({
      harness: "pi",
      cwd,
      env: { ...env, PI_CODING_AGENT_DIR: join(dir, "pi") },
    });
    expect(servers.map((s) => [s.scope, s.enabled, s.spec?.command])).toEqual([
      ["project", false, undefined],
      ["user", true, "uvx"],
    ]);
  });

  test("Antigravity writes url and disabled, reads serverUrl, and has no sign-in", () => {
    const configDir = join(dir, "gemini");
    mkdirSync(join(configDir, "config"), { recursive: true });
    const file = join(configDir, "config", "mcp_config.json");
    // As `agy mcp add` 1.5.20 writes an http server.
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { ah: { disabled: false, serverUrl: "https://e.com/mcp" } },
      }),
    );
    const [server] = listConfiguredServers({
      harness: "antigravity",
      configDir,
      env,
    });
    expect(server).toMatchObject({
      spec: { transport: "http", url: "https://e.com/mcp" },
      enabled: true,
      canAuth: false,
      authNote:
        "Antigravity OAuth sign-in is only available in interactive terminal agy (/mcp).",
    });
    toggleConfiguredServer({
      harness: "antigravity",
      name: "ah",
      enabled: false,
      configDir,
      env,
    });
    expect(json(file).mcpServers.ah).toEqual({
      disabled: true,
      serverUrl: "https://e.com/mcp",
    });
    toggleConfiguredServer({
      harness: "antigravity",
      name: "ah",
      enabled: true,
      configDir,
      env,
    });
    expect(json(file).mcpServers.ah).toEqual({
      serverUrl: "https://e.com/mcp",
    });
    addConfiguredServer({
      harness: "antigravity",
      name: "ah",
      scope: "user",
      configDir,
      spec: { transport: "http", url: "https://e.com/v2", headers: { A: "b" } },
      env,
    });
    expect(json(file).mcpServers.ah).toEqual({
      url: "https://e.com/v2",
      headers: { A: "b" },
    });
    expect(
      addConfiguredServer({
        harness: "antigravity",
        name: "p",
        scope: "project",
        cwd,
        spec: stdio("x"),
        env,
      }).error,
    ).toContain("no project scope");
  });
});

describe("sync", () => {
  test("a local Claude server copies into the project scopes of Codex and Pi", () => {
    addConfiguredServer({
      harness: "claude",
      name: "fs",
      scope: "local",
      cwd,
      spec: { ...stdio("npx", ["fs"]), env: { A: "b" } },
      env,
      syncTo: ["codex", "pi", "antigravity", "claude"],
    });
    const result = syncConfiguredServer({
      name: "fs",
      fromHarness: "claude",
      scope: "local",
      targets: ["codex", "pi", "antigravity"],
      cwd,
      env,
    });
    // add wrote them already, so the sync keeps them.
    expect(result).toEqual({
      ok: true,
      syncResults: [
        {
          harness: "codex",
          ok: true,
          skipped: "codex has a project server fs already",
        },
        {
          harness: "pi",
          ok: true,
          skipped: "pi has a project server fs already",
        },
        {
          harness: "antigravity",
          ok: true,
          skipped: "antigravity has no local scope",
        },
      ],
    });
    expect(readFileSync(join(cwd, ".codex", "config.toml"), "utf8")).toContain(
      '[mcp_servers.fs]\ncommand = "npx"\nargs = ["fs"]',
    );
    expect(json(join(cwd, ".pi", "mcp.json")).mcpServers.fs).toEqual({
      command: "npx",
      args: ["fs"],
      env: { A: "b" },
    });
  });

  test("overwrite replaces, and a target that cannot hold it fails alone", () => {
    const sse = { transport: "sse" as const, url: "https://e.com/sse" };
    const codexHome = join(dir, "codex");
    addConfiguredServer({
      harness: "claude",
      name: "s",
      scope: "user",
      spec: sse,
      env,
    });
    addConfiguredServer({
      harness: "pi",
      name: "s",
      scope: "user",
      spec: stdio("old"),
      env,
    });
    const result = syncConfiguredServer({
      name: "s",
      fromHarness: "claude",
      scope: "user",
      targets: ["pi", "codex"],
      env,
      configs: { codex: codexHome },
      overwrite: true,
    });
    expect(result.ok).toBe(false);
    expect(result.syncResults?.[0]?.error).toContain("SSE");
    expect(result.syncResults?.[1]?.error).toContain("SSE");
    expect(json(join(home, ".pi", "agent", "mcp.json")).mcpServers.s).toEqual({
      command: "old",
    });
    expect(existsSync(join(codexHome, "config.toml"))).toBe(false);

    const http = { transport: "http" as const, url: "https://e.com/mcp" };
    addConfiguredServer({
      harness: "claude",
      name: "s",
      scope: "user",
      spec: http,
      env,
    });
    const again = syncConfiguredServer({
      name: "s",
      fromHarness: "claude",
      scope: "user",
      targets: ["pi", "codex"],
      env,
      configs: { codex: codexHome },
      overwrite: true,
    });
    expect(again.ok).toBe(true);
    expect(json(join(home, ".pi", "agent", "mcp.json")).mcpServers.s).toEqual({
      url: "https://e.com/mcp",
    });
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(
      '[mcp_servers.s]\nurl = "https://e.com/mcp"\n',
    );
  });

  test("a remove with syncTo removes the name there too", () => {
    const spec = stdio("x");
    addConfiguredServer({
      harness: "codex",
      name: "r",
      scope: "user",
      spec,
      env,
      syncTo: ["pi"],
    });
    const result = removeConfiguredServer({
      harness: "codex",
      name: "r",
      env,
      syncTo: ["pi", "antigravity"],
    });
    expect(result).toEqual({
      ok: true,
      applyMode: "reload",
      syncResults: [
        { harness: "pi", ok: true },
        {
          harness: "antigravity",
          ok: true,
          skipped: "antigravity has no user server r",
        },
      ],
    });
    expect(json(join(home, ".pi", "agent", "mcp.json")).mcpServers).toEqual({});
  });

  test("a missing source is an error", () => {
    const result = syncConfiguredServer({
      name: "none",
      fromHarness: "pi",
      scope: "user",
      targets: ["codex"],
      env,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no user server none");
  });
});

/** A child that prints `out`, takes stdin, and exits as `exit` says. */
function fakeSpawn(
  out: string[],
  exit: (stdin: string[]) => Promise<number>,
): {
  spawn: McpSpawn;
  calls: { argv: string[]; cwd?: string; env: Record<string, string> }[];
  stdin: string[];
} {
  const calls: { argv: string[]; cwd?: string; env: Record<string, string> }[] =
    [];
  const stdin: string[] = [];
  const spawn: McpSpawn = (argv, options) => {
    calls.push({ argv, ...options });
    const encoder = new TextEncoder();
    let close = () => {};
    const exited = exit(stdin).finally(() => close());
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of out) controller.enqueue(encoder.encode(line));
        close = () => controller.close();
      },
    });
    const child: McpChild = {
      stdin: {
        write: (text: string) => stdin.push(text),
        flush: () => {},
        end: () => {},
      },
      stdout,
      stderr: new ReadableStream({ start: (c) => c.close() }),
      exited,
      kill: () => {},
    };
    return child;
  };
  return { spawn, calls, stdin };
}

describe("login and logout", () => {
  test("a logout runs the harness's command with its config folder", async () => {
    const { spawn, calls } = fakeSpawn([], async () => 0);
    const result = await logoutMcpServer({
      harness: "codex",
      name: "docs",
      cwd,
      configDir: join(dir, "codex"),
      command: "/bin/codex-wrapper",
      env: { ...env, KEEP: "1" },
      spawn,
    });
    expect(result).toEqual({ ok: true, applyMode: "reload" });
    expect(calls[0]?.argv).toEqual([
      "/bin/codex-wrapper",
      "mcp",
      "logout",
      "docs",
    ]);
    expect(calls[0]?.cwd).toBe(cwd);
    expect(calls[0]?.env).toMatchObject({
      KEEP: "1",
      CODEX_HOME: join(dir, "codex"),
    });
  });

  test("Pi's logout of a project server takes -l", async () => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(
      join(cwd, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { p: { url: "https://p" } } }),
    );
    const { spawn, calls } = fakeSpawn(["bye\n"], async () => 1);
    const result = await logoutMcpServer({
      harness: "pi",
      name: "p",
      cwd,
      env,
      spawn,
    });
    expect(calls[0]?.argv).toEqual(["pi", "mcp", "logout", "p", "-l"]);
    expect(result).toEqual({ ok: false, error: "bye" });
  });

  test("Claude's login and logout of a .mcp.json server approve it for that call", async () => {
    writeFileSync(
      join(cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          sentry: { type: "http", url: "https://mcp.sentry.dev/mcp" },
        },
      }),
    );
    const { spawn, calls } = fakeSpawn([], async () => 0);
    await logoutMcpServer({
      harness: "claude",
      name: "sentry",
      cwd,
      env,
      spawn,
    });
    expect(calls[0]?.argv).toEqual([
      "claude",
      "--settings",
      JSON.stringify({ enabledMcpjsonServers: ["sentry"] }),
      "mcp",
      "logout",
      "sentry",
    ]);
    await runMcpLoginBridge({
      harness: "claude",
      name: "sentry",
      scope: "project",
      cwd,
      env,
      spawn,
      input: (async function* () {})(),
      onEvent: () => {},
    });
    expect(calls[1]?.argv).toEqual([
      "claude",
      "--settings",
      JSON.stringify({ enabledMcpjsonServers: ["sentry"] }),
      "mcp",
      "login",
      "--no-browser",
      "sentry",
    ]);
  });

  test("Antigravity has no logout", async () => {
    const result = await logoutMcpServer({
      harness: "antigravity",
      name: "a",
      env,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("/mcp");
  });

  test("the bridge reports the link and passes a pasted redirect on", async () => {
    const redirect = encodeURIComponent("http://127.0.0.1:4567/callback");
    const url = `https://auth.example.com/authorize?response_type=code&redirect_uri=${redirect}&state=s`;
    let pasted: () => void = () => {};
    const gotPaste = new Promise<void>((r) => {
      pasted = r;
    });
    const { spawn, calls, stdin } = fakeSpawn(
      [
        "See https://docs.example.com/help for help.\n",
        `\x1b[1mOpen this URL:\x1b[0m ${url}.\n`,
      ],
      async () => {
        await gotPaste;
        return 0;
      },
    );
    async function* input() {
      yield "http://127.0.0.1:4567/callback?code=c&state=s ";
      pasted();
      await new Promise(() => {});
    }
    const events: McpLoginEvent[] = [];
    const done = await runMcpLoginBridge({
      harness: "claude",
      name: "docs",
      cwd,
      env,
      spawn,
      input: input(),
      onEvent: (e) => events.push(e),
    });
    expect(calls[0]?.argv).toEqual([
      "claude",
      "mcp",
      "login",
      "--no-browser",
      "docs",
    ]);
    expect(calls[0]?.env.BROWSER).toBe("true");
    expect(events).toEqual([
      { type: "url", url, callbackPort: 4567 },
      { type: "done", ok: true },
    ]);
    expect(done).toEqual({ type: "done", ok: true });
    expect(stdin).toEqual(["http://127.0.0.1:4567/callback?code=c&state=s\n"]);
  });

  test("an abort kills the login", async () => {
    let killed: (code: number) => void = () => {};
    const exited = new Promise<number>((r) => {
      killed = r;
    });
    const { spawn } = fakeSpawn([], () => exited);
    const wrapped: McpSpawn = (argv, options) => ({
      ...spawn(argv, options),
      kill: () => killed(143),
    });
    const controller = new AbortController();
    const events: McpLoginEvent[] = [];
    const running = runMcpLoginBridge({
      harness: "pi",
      name: "p",
      env,
      spawn: wrapped,
      input: (async function* () {})(),
      signal: controller.signal,
      onEvent: (e) => events.push(e),
    });
    controller.abort();
    expect(await running).toEqual({
      type: "done",
      ok: false,
      error: "the login was cancelled",
    });
  });

  test("the real login bridge runs in a wide PTY so interactive logins work", async () => {
    const script = join(dir, "fake-claude-login");
    const longScope = "scope_".repeat(40);
    const redirect = encodeURIComponent("http://localhost:55281/callback");
    const url = `https://auth.example.com/oauth/authorize?response_type=code&redirect_uri=${redirect}&state=st1&scope=${longScope}`;
    const receivedFile = join(dir, "received.txt");
    writeFileSync(
      script,
      `#!/bin/sh
if [ ! -t 0 ]; then
  echo "this isn't an interactive terminal" >&2
  exit 1
fi
printf 'Visit this URL to authorize:\\n  \\033]8;;%s\\007%s\\033]8;;\\007\\n' '${url}' '${url}'
printf 'Or paste the redirect URL here: '
IFS= read -r line
printf '%s' "$line" > '${receivedFile}'
echo "Authenticated."
`,
    );
    chmodSync(script, 0o755);

    let onUrl: () => void = () => {};
    const sawUrl = new Promise<void>((r) => {
      onUrl = r;
    });
    async function* input() {
      await sawUrl;
      yield "http://localhost:55281/callback?code=ok&state=st1";
      await new Promise(() => {});
    }
    const events: McpLoginEvent[] = [];
    const done = await runMcpLoginBridge({
      harness: "claude",
      name: "ramp",
      command: script,
      cwd,
      env: { ...env, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      input: input(),
      onEvent: (e) => {
        events.push(e);
        if (e.type === "url") onUrl();
      },
    });
    expect(events).toEqual([
      { type: "url", url, callbackPort: 55281 },
      { type: "done", ok: true },
    ]);
    expect(done).toEqual({ type: "done", ok: true });
    expect(readFileSync(receivedFile, "utf8").trim()).toBe(
      "http://localhost:55281/callback?code=ok&state=st1",
    );
  });

  test("a login failure after the URL reports the error without repeating the URL", async () => {
    const redirect = encodeURIComponent("http://localhost:55281/callback");
    const url = `https://auth.example.com/oauth/authorize?redirect_uri=${redirect}&state=s`;
    const { spawn } = fakeSpawn(
      [
        'Starting authentication for "ramp"…\n',
        `Visit this URL to authorize:\n  \x1b]8;;${url}\x07${url}\x1b]8;;\x07\n`,
        "Waiting for authorization… (^C to cancel)\n",
        'Or paste the redirect URL here: Couldn\'t complete authentication for "ramp": client_secret_basic authentication requires a client_secret\n',
      ],
      async () => 1,
    );
    const done = await runMcpLoginBridge({
      harness: "claude",
      name: "ramp",
      cwd,
      env,
      spawn,
      input: (async function* () {})(),
      onEvent: () => {},
    });
    expect(done).toEqual({
      type: "done",
      ok: false,
      error:
        'Couldn\'t complete authentication for "ramp": client_secret_basic authentication requires a client_secret',
    });
  });
});

describe("safety", () => {
  test("a write waits out a lock, and takes a stale one", () => {
    const file = join(home, ".claude.json");
    mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    const result = addConfiguredServer({
      harness: "claude",
      name: "a",
      scope: "user",
      spec: stdio("a"),
      env,
    });
    expect(result.ok).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test("a writable file in a folder without write access is read-only", () => {
    if (process.getuid?.() === 0) return;
    const folder = join(dir, "locked");
    mkdirSync(folder);
    writeFileSync(join(folder, "mcp.json"), "{}");
    chmodSync(folder, 0o555);
    try {
      expect(readOnlyReason(join(folder, "mcp.json"))).toContain(
        "not writable",
      );
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  test("a remove keeps the file's other blank lines", () => {
    mkdirSync(join(home, ".codex"));
    const file = join(home, ".codex", "config.toml");
    writeFileSync(
      file,
      'a = 1\n\n\nb = 2\n\n[mcp_servers.x]\ncommand = "x"\n\n[other]\nc = 3\n',
    );
    removeConfiguredServer({ harness: "codex", name: "x", env });
    expect(readFileSync(file, "utf8")).toBe(
      "a = 1\n\n\nb = 2\n\n[other]\nc = 3\n",
    );
  });

  test("add --sync leaves a server of the name in the target as it is", () => {
    const codexHome = join(dir, "codex");
    addConfiguredServer({
      harness: "codex",
      name: "s",
      scope: "user",
      spec: stdio("mine"),
      configDir: codexHome,
      env,
    });
    const result = addConfiguredServer({
      harness: "pi",
      name: "s",
      scope: "user",
      spec: stdio("new"),
      env,
      syncTo: ["codex"],
      syncConfigs: { codex: codexHome },
    });
    expect(result.syncResults).toEqual([
      {
        harness: "codex",
        ok: true,
        skipped: "codex has a user server s already",
      },
    ]);
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toContain(
      'command = "mine"',
    );
  });

  test("Claude's off state follows add, sync, and remove", () => {
    const spec = { ...stdio("x"), enabled: false };
    expect(
      addConfiguredServer({
        harness: "claude",
        name: "c",
        scope: "user",
        spec,
        env,
      }).error,
    ).toContain("per project folder");
    addConfiguredServer({
      harness: "claude",
      name: "c",
      scope: "user",
      spec,
      cwd,
      env,
    });
    const claudeJson = () => json(join(home, ".claude.json"));
    const projectKey = claudeProjectKey(cwd);
    expect(claudeJson().projects[projectKey].disabledMcpServers).toEqual(["c"]);
    syncConfiguredServer({
      name: "c",
      fromHarness: "claude",
      scope: "user",
      targets: ["pi"],
      cwd,
      env,
    });
    expect(json(join(home, ".pi", "agent", "mcp.json")).mcpServers.c).toEqual({
      command: "x",
      enabled: false,
    });
    removeConfiguredServer({ harness: "claude", name: "c", cwd, env });
    expect(claudeJson().projects[projectKey].disabledMcpServers).toEqual([]);
  });

  test("a server that is off syncs into Claude only for a folder", () => {
    addConfiguredServer({
      harness: "codex",
      name: "off",
      scope: "user",
      spec: { ...stdio("x"), enabled: false },
      env,
    });
    const sync = (folder?: string) =>
      syncConfiguredServer({
        name: "off",
        fromHarness: "codex",
        scope: "user",
        targets: ["claude"],
        cwd: folder,
        env,
      }).syncResults?.[0];
    expect(sync()?.skipped).toContain("per project folder");
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    expect(sync(cwd)).toEqual({ harness: "claude", ok: true });
    const [server] = listConfiguredServers({ harness: "claude", cwd, env });
    expect(server).toMatchObject({ name: "off", enabled: false });
  });

  test("a name that reads as a flag never reaches the harness", async () => {
    const { spawn, calls } = fakeSpawn([], async () => 0);
    const result = await logoutMcpServer({
      harness: "codex",
      name: "--help",
      env,
      spawn,
    });
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a login cancelled before its child exits 0 stays cancelled", async () => {
    const { spawn } = fakeSpawn([], async () => 0);
    const result = await runMcpLoginBridge({
      harness: "codex",
      name: "p",
      env,
      spawn,
      input: (async function* () {})(),
      signal: AbortSignal.abort(),
      onEvent: () => {},
    });
    expect(result).toEqual({
      type: "done",
      ok: false,
      error: "the login was cancelled",
    });
  });

  test("a login whose signal is aborted already is killed at once", async () => {
    let killed: (code: number) => void = () => {};
    const exited = new Promise<number>((r) => {
      killed = r;
    });
    const { spawn } = fakeSpawn([], () => exited);
    const result = await runMcpLoginBridge({
      harness: "codex",
      name: "p",
      env,
      spawn: (argv, options) => ({
        ...spawn(argv, options),
        kill: () => killed(143),
      }),
      input: (async function* () {})(),
      signal: AbortSignal.abort(),
      onEvent: () => {},
    });
    expect(result.error).toBe("the login was cancelled");
  });
});
