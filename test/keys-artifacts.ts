// Browser check of the artifacts on the conversation page (BRIEF.org,
// "Artifacts"), in headless Chrome. Run it with `just keys`.
//
// It starts a session with one fake agent (test/fake-session.ts), and runs
// `ama show` as that agent on a probe page with a local picture. The agent
// continues a Claude conversation whose transcript the check writes: a Bash
// call of `ama show` with the command's real output. The probe's script
// tries to read the dashboard, its storage, its API, and http and https
// URLs from inside its frame, and posts what it got and what its policy
// blocked. The check also closes the agent
// and finds the artifact on the closed agent's page. It stops only its own
// units.

import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { showCommand } from "../src/runner/artifacts.ts";
import { type ArtifactRef, artifactsIn } from "../src/shared/artifacts.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  keysOf,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("artifacts");
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPT_DIR = join(CLAUDE_DIR, "projects", "-tmp");
const sessionId = crypto.randomUUID();
const PAGE_DIR = join(session.dir, "page");

setDefaultTimeout(CHECK_MS);

/** A PNG of one pixel. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * The probe: 300 px of content, a picture from its folder, and a script that
 * posts what it reached, again and again, so the check gets it whenever it
 * listens.
 */
const PROBE = `<!doctype html>
<html><head><title>Probe</title></head>
<body style="margin: 0">
<div style="height: 300px">Probe</div>
<img id="pic" src="pic.png">
<script>
const probe = { origin: self.origin, blocked: [] };
document.addEventListener("securitypolicyviolation", (e) => probe.blocked.push(e.blockedURI));
try { probe.parent = parent.document.title; } catch { probe.parent = "blocked"; }
try { probe.storage = String(localStorage.length); } catch { probe.storage = "blocked"; }
const loads = (src) => new Promise((done) => {
  const img = new Image();
  img.onload = () => done(img.naturalWidth);
  img.onerror = () => done("blocked");
  img.src = src;
});
Promise.all([
  fetch("/api/state").then(() => "read", () => "blocked").then((v) => { probe.api = v; }),
  // The policy lets https load. No server listens there, so only the load fails.
  loads("https://127.0.0.1:1/remote.png").then((v) => { probe.https = v; }),
  loads(location.protocol + "//" + location.host + "/icon.svg").then((v) => { probe.http = v; }),
  loads(document.getElementById("pic").src).then((v) => { probe.picture = v; }),
]).then(() => setInterval(() => parent.postMessage({ probe }, "*"), 100));
</script>
</body></html>
`;

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
const user = (content: unknown) =>
  line({ type: "user", message: { role: "user", content } });
const assistant = (content: unknown[], stop: string) =>
  line({
    type: "assistant",
    message: { role: "assistant", content, stop_reason: stop },
  });

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let pane = "";
let artifact: ArtifactRef;
/** The artifact's frame on the page, as a JS expression. */
const FRAME = `document.querySelector("#entries .artifact iframe")`;

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("show", "show", "/tmp");
  pane = await session.agent("shower", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  // ama show, as the agent runs it, with the agent's variables.
  mkdirSync(PAGE_DIR, { recursive: true });
  writeFileSync(join(PAGE_DIR, "pic.png"), Buffer.from(PNG, "base64"));
  writeFileSync(join(PAGE_DIR, "index.html"), PROBE);
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text) => {
    printed.push(String(text));
  });
  try {
    const env = { ...process.env, AMA_SESSION: session.name, AMA_AGENT: pane };
    expect(await showCommand([join(PAGE_DIR, "index.html")], env)).toBe(0);
  } finally {
    log.mockRestore();
  }
  const output = printed.join("\n");
  [artifact] = artifactsIn(output) as [ArtifactRef];
  expect(artifact.title).toBe("Probe");
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(
    join(TRANSCRIPT_DIR, `${sessionId}.jsonl`),
    [
      user("Show the probe."),
      assistant(
        [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "ama show page/index.html" },
          },
        ],
        "tool_use",
      ),
      user([{ type: "tool_result", tool_use_id: "t1", content: output }]),
      assistant([{ type: "text", text: "The probe shows above." }], "end_turn"),
    ].join(""),
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agent = view.groups
      .flatMap((g) => g.agents)
      .find((a) => a.agentId === pane);
    return agent?.session?.agent === "claude";
  }, "the session");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** Loads the conversation at `path`, and waits until its artifact's page posted its height. */
async function loadArtifact(path: string): Promise<void> {
  await load(new URL(path, base).href);
  await until(`${FRAME}?.getBoundingClientRect().height > 290`);
}

test("an artifact shows below its command, in a sandboxed frame that fits its page", async () => {
  await loadArtifact(`/agents/local/${pane}`);
  const url = `/api/artifacts/local/${pane}/${artifact.id}?v=2`;
  expect(await js<string>(`${FRAME}.getAttribute("src")`)).toBe(url);
  const sandbox = await js<string>(`${FRAME}.getAttribute("sandbox")`);
  expect(sandbox).toContain("allow-scripts");
  expect(sandbox).not.toContain("allow-same-origin");
  expect(
    await js<number>(`${FRAME}.getBoundingClientRect().height`),
  ).toBeLessThan(340);
  expect(
    await js<string[]>(
      `(() => { const a = document.querySelector("#entries .artifact a"); return [a.getAttribute("href"), a.target]; })()`,
    ),
  ).toEqual([url, "_blank"]);
  expect(
    await js<string>(
      `document.querySelector("#entries .artifact .title").textContent`,
    ),
  ).toBe("Probe");
  // After the call, before the reply.
  const keys = await keysOf("#entries > [data-key]");
  const at = keys.findIndex((k) => k?.includes("artifact"));
  expect(keys.slice(at - 1, at + 2).map((k) => k?.split(" ")[2])).toEqual([
    undefined,
    "artifact",
    undefined,
  ]);
  // The server's own answer is sandboxed too, for a tab of its own.
  const res = await fetch(new URL(url, base));
  expect(res.headers.get("content-security-policy")).toStartWith(
    "sandbox allow-scripts",
  );
});

test("the page's scripts run, reach neither the dashboard, its storage, its API, nor http, and may load https", async () => {
  await loadArtifact(`/agents/local/${pane}`);
  await js(
    `addEventListener("message", (e) => { if (e.data?.probe) window.probe = e.data.probe; })`,
  );
  // The policy blocks the API's and the icon's http URLs.
  await until("window.probe?.blocked.length >= 2");
  const { blocked, ...probe } = await js<{ blocked: string[] }>("window.probe");
  expect(probe).toEqual({
    origin: "null",
    parent: "blocked",
    storage: "blocked",
    api: "blocked",
    https: "blocked",
    http: "blocked",
    // The picture from its folder is in the page.
    picture: 1,
  });
  expect(blocked.length).toBe(2);
  expect(blocked.every((url) => url.startsWith("http://127.0.0.1:"))).toBe(
    true,
  );
});

test("the artifact shows while the tool calls hide", async () => {
  await loadArtifact(`/agents/local/${pane}`);
  await js(`document.activeElement.blur()`);
  await press("t t");
  await until(
    `document.querySelector("#entries details.call")?.closest("[data-key]").hidden`,
  );
  expect(await js<boolean>(`${FRAME}.closest("[data-key]").hidden`)).toBe(
    false,
  );
  await press("t t");
});

test("ESC in the frame gives the keys back to the conversation, on the artifact's block", async () => {
  await loadArtifact(`/agents/local/${pane}`);
  await js(`${FRAME}.scrollIntoView({ block: "center" })`);
  const { x, y } = await js<{ x: number; y: number }>(
    `(() => { const r = ${FRAME}.getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }
  await until(`document.activeElement === ${FRAME}`);
  await js(
    `addEventListener("message", (e) => { if (e.data?.amaArtifact === "escape") window.escaped = true; })`,
  );
  // The frame runs in a process of its own, which gets its keys from the
  // browser, not from the page's DevTools session. So the key goes to the
  // frame's own, which the browser's session ("") finds.
  const { targetInfos } = await cdp<{
    targetInfos: { type: string; url: string; targetId: string }[];
  }>("Target.getTargets", {}, "");
  const target = targetInfos.find(
    (t) => t.type === "iframe" && t.url.endsWith(`${artifact.id}?v=2`),
  );
  const { sessionId: frame } = await cdp<{ sessionId: string }>(
    "Target.attachToTarget",
    { targetId: target?.targetId, flatten: true },
    "",
  );
  for (const type of ["rawKeyDown", "keyUp"]) {
    await cdp(
      "Input.dispatchKeyEvent",
      { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
      frame,
    );
  }
  await until("window.escaped === true");
  await until(`document.activeElement !== ${FRAME}`);
  const [key] = await selected();
  expect(key).toContain("artifact");
});

test("o lists the artifact by its title and opens its page", async () => {
  await loadArtifact(`/agents/local/${pane}`);
  await js(`document.activeElement.blur()`);
  await js(`window.open = (url) => { window.opened = url; }`);
  await press("o");
  await until(`document.getElementById("palette").open`);
  const items = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
  );
  expect(items[0]).toBe("Page: Probe");
  await press("RET");
  await until("window.opened");
  expect(await js<string>("window.opened")).toBe(
    new URL(`/api/artifacts/local/${pane}/${artifact.id}?v=2`, base).href,
  );
});

test("a closed agent's conversation shows the artifact again", async () => {
  await session.ama(["agent", "close", pane]);
  let path: string | null = null;
  await waitFor(async () => {
    const res = await fetch(new URL("api/closed", base));
    const { entries } = (await res.json()) as ClosedAgentsJson;
    path = entries.find((e) => e.name === pane)?.conversation ?? null;
    return path !== null;
  }, "the closed agent");
  await loadArtifact(path ?? "");
  expect(await js<string>(`${FRAME}.getAttribute("src")`)).toBe(
    `/api/artifacts/local/${pane}/${artifact.id}?v=2`,
  );
});
