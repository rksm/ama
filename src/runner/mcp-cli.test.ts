// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code and Pi read a header's ${NAME} from the environment
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerInfo } from "../shared/mcp.ts";
import { type McpIo, mcpCommand } from "./mcp-cli.ts";
import type { McpChild, McpSpawn } from "./mcp-config.ts";

let dir: string;
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ama-mcp-cli-")));
  home = join(dir, "home");
  mkdirSync(home);
  env = { HOME: home };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Runs ama mcp with stdin's lines, and returns its code and output. */
async function mcp(
  args: string[],
  input: AsyncIterable<string> | string[] = [],
  extra: Partial<McpIo> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const lines = Array.isArray(input)
    ? (async function* () {
        yield* input;
      })()
    : input;
  const code = await mcpCommand(args, env, {
    input: lines,
    print: (t) => out.push(t),
    error: (t) => err.push(t),
    ...extra,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("ama mcp", () => {
  test("--help prints the usage, and a bad call exits with 2", async () => {
    expect((await mcp(["--help"])).out).toContain("ama mcp list");
    expect((await mcp(["start"])).code).toBe(2);
    expect((await mcp(["list", "--harness", "grok"])).code).toBe(2);
    expect(
      (await mcp(["toggle", "a", "--harness", "pi", "--enabled", "no"])).code,
    ).toBe(2);
    expect((await mcp(["add", "a", "--harness", "pi"])).err).toContain("--url");
    expect((await mcp(["list", "--config-dir", "/x"])).code).toBe(2);
    expect(
      (
        await mcp([
          "sync",
          "a",
          "--from",
          "pi",
          "--to",
          "codex",
          "--config-dir",
          "/x",
        ])
      ).code,
    ).toBe(2);
  });

  test("add takes a stdio server's command after --, with its own flags", async () => {
    const added = await mcp([
      "add",
      "fs",
      "--harness",
      "codex",
      "--env",
      "TOKEN=a=b ",
      "--sync",
      "pi",
      "--",
      "npx",
      "-y",
      "server",
      "--root",
      "/w",
    ]);
    expect(added).toMatchObject({ code: 0, err: "" });
    expect(added.out).toContain("reloads");
    expect(added.out).toContain("pi: done");
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(
      '[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "server", "--root", "/w"]\n\n[mcp_servers.fs.env]\nTOKEN = "a=b "\n',
    );
    const listed = await mcp(["list", "--harness", "pi", "--json"]);
    const servers = JSON.parse(listed.out) as McpServerInfo[];
    expect(servers.map((s) => [s.name, s.spec?.args])).toEqual([
      ["fs", ["-y", "server", "--root", "/w"]],
    ]);
  });

  test("add takes a remote server's flags", async () => {
    const added = await mcp([
      "add",
      "docs",
      "--harness",
      "pi",
      "--url",
      "https://e.com/mcp",
      "--header",
      "X-Key: a:b",
      "--bearer-env",
      "TOK",
      "--oauth-client-id",
      "cid",
      "--oauth-callback-port",
      "4567",
      "--oauth-scopes",
      "read,write",
      "--exposure",
      "direct",
      "--enabled",
      "false",
      "--json",
    ]);
    expect(JSON.parse(added.out)).toEqual({ ok: true, applyMode: "reload" });
    expect(
      JSON.parse(readFileSync(join(home, ".pi", "agent", "mcp.json"), "utf8")),
    ).toEqual({
      mcpServers: {
        docs: {
          url: "https://e.com/mcp",
          headers: { "X-Key": "a:b", Authorization: "Bearer ${TOK}" },
          oauth: { clientId: "cid", callbackPort: 4567, scope: "read write" },
          enabled: false,
          exposure: "direct",
        },
      },
    });
  });

  test("--stdin-json takes any text, and refuses other flags", async () => {
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    const secret = `it's "quoted" $HOME \`x\``;
    const request = {
      harness: "claude",
      cwd,
      name: "api",
      scope: "project",
      spec: {
        transport: "http",
        url: "https://e.com/mcp",
        headers: { "X-Secret": secret },
      },
      syncTo: ["codex"],
      configs: { codex: join(dir, "codex") },
    };
    const added = await mcp(
      ["add", "--stdin-json", "--json"],
      [JSON.stringify(request)],
    );
    expect(JSON.parse(added.out)).toEqual({
      ok: true,
      applyMode: "restart",
      syncResults: [{ harness: "codex", ok: true }],
    });
    expect(
      JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8")).mcpServers.api
        .headers,
    ).toEqual({ "X-Secret": secret });
    const codex = Bun.TOML.parse(
      readFileSync(join(cwd, ".codex", "config.toml"), "utf8"),
    ) as {
      mcp_servers: Record<string, { http_headers: Record<string, string> }>;
    };
    expect(codex.mcp_servers.api?.http_headers["X-Secret"]).toBe(secret);

    expect((await mcp(["add", "x", "--stdin-json"], ["{}"])).code).toBe(2);
    expect((await mcp(["add", "--stdin-json"], ["not json"])).code).toBe(2);
    expect(
      (await mcp(["add", "--stdin-json"], ['{"harness":"grok"}'])).code,
    ).toBe(2);
    const bad = await mcp(
      ["add", "--stdin-json", "--json"],
      [JSON.stringify({ ...request, spec: { transport: "stdio" } })],
    );
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).error).toContain("command");
  });

  test("list of all harnesses is keyed by harness", async () => {
    await mcp(["add", "a", "--harness", "antigravity", "--", "echo"]);
    const listed = await mcp(["list", "--all-harnesses", "--json"]);
    const all = JSON.parse(listed.out);
    expect(Object.keys(all)).toEqual(["claude", "codex", "pi", "antigravity"]);
    expect(all.antigravity.servers[0].name).toBe("a");
    const text = await mcp(["list"]);
    expect(text.out).toBe("antigravity\tuser\ta\ton\techo");
  });

  test("toggle, sync, and remove", async () => {
    await mcp(["add", "s", "--harness", "pi", "--url", "https://e.com/mcp"]);
    expect(
      (await mcp(["toggle", "s", "--harness", "pi", "--enabled", "false"]))
        .code,
    ).toBe(0);
    const synced = await mcp([
      "sync",
      "s",
      "--from",
      "pi",
      "--to",
      "codex,antigravity",
      "--json",
    ]);
    expect(JSON.parse(synced.out)).toEqual({
      ok: true,
      syncResults: [
        { harness: "codex", ok: true },
        { harness: "antigravity", ok: true },
      ],
    });
    expect(
      JSON.parse(
        readFileSync(
          join(home, ".gemini", "config", "mcp_config.json"),
          "utf8",
        ),
      ),
    ).toEqual({
      mcpServers: { s: { url: "https://e.com/mcp", disabled: true } },
    });
    const removed = await mcp([
      "remove",
      "s",
      "--harness",
      "pi",
      "--sync",
      "codex",
    ]);
    expect(removed.code).toBe(0);
    const missing = await mcp(["remove", "s", "--harness", "pi"]);
    expect(missing).toMatchObject({ code: 1, err: "pi has no server s" });
  });

  test("login --bridge prints JSON lines, and ends when stdin does", async () => {
    let kill: (code: number) => void = () => {};
    const exited = new Promise<number>((r) => {
      kill = r;
    });
    const url = `https://auth.example.com/a?redirect_uri=${encodeURIComponent("http://localhost:9999/cb")}`;
    const calls: string[][] = [];
    const spawn: McpSpawn = (argv) => {
      calls.push(argv);
      const child: McpChild = {
        stdin: { write: () => {}, flush: () => {}, end: () => {} },
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(`${url}\n`));
            exited.then(() => c.close());
          },
        }),
        stderr: new ReadableStream({ start: (c) => c.close() }),
        exited,
        kill: () => kill(143),
      };
      return child;
    };
    let endInput: () => void = () => {};
    const stdinOpen = new Promise<void>((r) => {
      endInput = r;
    });
    async function* input() {
      yield JSON.stringify({
        harness: "codex",
        name: "docs",
        command: "codex-x",
      });
      await stdinOpen;
    }
    const running = mcp(["login", "--stdin-json", "--bridge"], input(), {
      spawn,
    });
    await Bun.sleep(10);
    endInput();
    const result = await running;
    expect(calls).toEqual([
      ["codex-x", "mcp", "login", "--no-browser", "docs"],
    ]);
    expect(result.code).toBe(1);
    expect(result.out.split("\n").map((l) => JSON.parse(l))).toEqual([
      { type: "url", url, callbackPort: 9999 },
      { type: "done", ok: false, error: "the login was cancelled" },
    ]);
  });
});
