// A stand-in for the machine side of the MCP routes (McpBackend in
// ../mcp.ts), for the unit tests and the browser checks: `ama mcp` runs in
// this process on a home folder of the test's own, a harness's logout
// succeeds without a harness, a sign-in is a fake bridge, and an SSH
// tunnel is only noted. Nothing reads or writes Robert's config files,
// reaches SSH, or signs in anywhere.

import type { McpRequest } from "../../runner/mcp-cli.ts";
import { mcpCommand } from "../../runner/mcp-cli.ts";
import type { McpChild } from "../../runner/mcp-config.ts";
import type { McpBackend, McpSub } from "../mcp.ts";

export interface TestMcpBackend extends McpBackend {
  /** Each `ama mcp` run, in order. */
  runs: { sub: McpSub; request: McpRequest }[];
  /** Each sign-in's request, in order. */
  logins: McpRequest[];
  /** The port of each tunnel, in order, and how many of them ended. */
  tunnels: number[];
  closedTunnels: () => number;
}

/** The fake bridge's loopback port, which its link names. */
export const FAKE_CALLBACK_PORT = 47_913;

/**
 * The stand-in, on `home` as the machine's home folder. A sign-in prints
 * its link at once and ends once it gets a pasted address: it succeeds
 * when the address holds a code. With `tunnelFails`, no tunnel binds, as
 * when its port is taken.
 */
export function testMcpBackend(
  home: string,
  options: { tunnelFails?: boolean } = {},
): TestMcpBackend {
  const runs: TestMcpBackend["runs"] = [];
  const logins: McpRequest[] = [];
  const tunnels: number[] = [];
  let closed = 0;
  return {
    runs,
    logins,
    tunnels,
    closedTunnels: () => closed,
    async run(_target, sub, request) {
      runs.push({ sub, request });
      const out: string[] = [];
      const err: string[] = [];
      const code = await mcpCommand(
        [sub, "--stdin-json", "--json"],
        { HOME: home },
        {
          input: (async function* () {
            yield JSON.stringify(request);
          })(),
          print: (text) => out.push(text),
          error: (text) => err.push(text),
          spawn: () => exitedChild(0),
        },
      );
      try {
        return JSON.parse(out.join("\n"));
      } catch {
        throw new Error(err.join("\n") || `ama mcp ${sub} ended with ${code}`);
      }
    },
    login(_target, request) {
      logins.push(request);
      return fakeBridge();
    },
    async tunnel(_target, port) {
      tunnels.push(port);
      if (options.tunnelFails) {
        throw new Error(`bind [127.0.0.1]:${port}: Address already in use`);
      }
      return () => {
        closed++;
      };
    },
  };
}

/** A child that has ended with `code`, without output. */
function exitedChild(code: number): McpChild {
  return {
    stdin: { write: () => 0, flush: () => {}, end: () => {} },
    stdout: new Response("").body as ReadableStream<Uint8Array>,
    stderr: new Response("").body as ReadableStream<Uint8Array>,
    exited: Promise.resolve(code),
    kill: () => {},
  };
}

/** `ama mcp login --bridge` as it prints its JSON lines. */
function fakeBridge(): McpChild {
  const encoder = new TextEncoder();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let exit = (_code: number) => {};
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  let done = false;
  const end = (code: number, event?: object) => {
    if (done) return;
    done = true;
    if (event) output.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
    output.close();
    exit(code);
  };
  const redirect = `http://127.0.0.1:${FAKE_CALLBACK_PORT}/callback`;
  const url = `https://auth.example/authorize?client_id=ama&redirect_uri=${encodeURIComponent(redirect)}`;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      const event = { type: "url", url, callbackPort: FAKE_CALLBACK_PORT };
      controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
    },
  });
  return {
    stdin: {
      write(text) {
        const ok = /[?&]code=/.test(text);
        end(ok ? 0 : 1, {
          type: "done",
          ok,
          ...(!ok && { error: "the address holds no code" }),
        });
        return text.length;
      },
      flush: () => {},
      end: () =>
        end(1, { type: "done", ok: false, error: "the login was cancelled" }),
    },
    stdout,
    stderr: new Response("").body as ReadableStream<Uint8Array>,
    exited,
    kill: () => end(143),
  };
}
