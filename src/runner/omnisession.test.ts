import { afterAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_LEFT_OUT, type Received } from "../conversation/received.ts";
import {
  buildOmniBundle,
  codexProfileToml,
  materializeWithOmni,
  parseMaterializedSession,
} from "./omnisession.ts";
import { canSwitchHarness, usesOmniSession } from "./profiles.ts";
import type { Harness } from "./record.ts";

const root = await mkdtemp(join(tmpdir(), "ama-omnisession-test-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("canSwitchHarness and usesOmniSession gate only the four Antigravity routes through OmniSession", () => {
  const harnesses: Harness[] = ["claude", "codex", "pi", "antigravity", "fake"];
  for (const from of harnesses) {
    for (const to of harnesses) {
      const omni =
        (to === "antigravity" && (from === "claude" || from === "codex")) ||
        (from === "antigravity" && (to === "claude" || to === "codex"));
      const allowed =
        to === "antigravity" ? from === "claude" || from === "codex" : true;
      expect(usesOmniSession(from, to)).toBe(omni);
      expect(canSwitchHarness(from, to)).toBe(allowed);
    }
  }
});

test("buildOmniBundle maps received items, tool pairs, image notes, and marker into bundle v1", () => {
  const items: Received[] = [
    {
      harness: "claude",
      model: "haiku",
      time: "2026-11-29T10:00:00.000Z",
      kind: "summary",
      text: "Earlier summary.",
    },
    {
      harness: "claude",
      model: "haiku",
      time: "2026-11-29T10:00:01.000Z",
      kind: "prompt",
      text: "Check the screenshot",
      images: [{ mime: "image/png", data: "abc", bytes: 3 }],
    },
    {
      harness: "claude",
      model: "haiku",
      time: "2026-11-29T10:00:02.000Z",
      kind: "reply",
      text: "Running command",
      final: false,
    },
    {
      harness: "claude",
      model: "haiku",
      time: "2026-11-29T10:00:03.000Z",
      kind: "call",
      id: "c1",
      tool: "Bash",
      arguments: { command: "echo ok" },
      output: "ok",
      error: false,
      images: [{ mime: "image/png", data: "xyz", bytes: 3 }],
    },
    {
      harness: "codex",
      model: "gpt-6-luna",
      time: null,
      kind: "call",
      id: "c1",
      tool: "exec",
      arguments: "raw-script",
      output: "boom",
      error: true,
      images: [],
    },
    {
      harness: "codex",
      model: "gpt-6-luna",
      time: null,
      kind: "note",
      text: "The user stopped the turn here.",
    },
  ];
  const marker = {
    id: "hs-11111111-1111-4111-8111-111111111111",
    text: '<harness-switch id="hs-11111111-1111-4111-8111-111111111111" from="claude haiku" to="antigravity gemini">\nNote\n</harness-switch>',
  };

  const bundle = buildOmniBundle({
    items,
    marker,
    source: { harness: "claude", id: "sess-1" },
    cwd: "/tmp/work",
    nowMs: 1_700_000_000_000,
  });

  expect(bundle.manifest.schema_version).toBe("1.0");
  expect(bundle.manifest.source).toEqual({ provider: "claude", id: "sess-1" });
  expect(bundle.manifest.event_count).toBe(bundle.snapshot.events.length);
  expect(bundle.snapshot.workspace.root).toBe("/tmp/work");

  const kinds = bundle.snapshot.events.map((e) => e.kind);
  expect(kinds).toEqual([
    "message_user",
    "message_user",
    "message_assistant",
    "tool_called",
    "tool_completed",
    "tool_called",
    "tool_failed",
    "message_user",
    "message_user",
  ]);
  expect(bundle.snapshot.events[0]?.payload.text).toContain(
    "Summary of the conversation so far:",
  );
  expect(bundle.snapshot.events[1]?.payload.text).toBe(
    `Check the screenshot\n${IMAGE_LEFT_OUT}`,
  );
  // Two calls with the same original ID get distinct call_ids.
  const firstCallId = bundle.snapshot.events[3]?.payload.call_id;
  const secondCallId = bundle.snapshot.events[5]?.payload.call_id;
  expect(firstCallId).toBeTruthy();
  expect(secondCallId).toBeTruthy();
  expect(firstCallId).not.toBe(secondCallId);
  expect(bundle.snapshot.events[4]?.payload).toEqual({
    call_id: firstCallId,
    output: `ok\n${IMAGE_LEFT_OUT}`,
  });
  expect(bundle.snapshot.events[5]?.payload).toEqual({
    call_id: secondCallId,
    name: "exec",
    input: { input: "raw-script" },
  });
  expect(bundle.snapshot.events[5]?.source.provider).toBe("codex");
  expect(bundle.snapshot.events.at(-1)?.payload.text).toBe(marker.text);
});

test("codexProfileToml escapes quotes and doubles dollar signs", () => {
  const toml = codexProfileToml([
    "-c",
    'model_provider="cli_proxy_api"',
    "-c",
    "foo=$" + "{BAR}",
  ]);
  expect(toml).toContain('agent = "codex"');
  expect(toml).toContain(
    `args = ["-c", "model_provider=\\"cli_proxy_api\\"", "-c", "foo=$$${"{BAR}"}"]`,
  );
});

test("parseMaterializedSession matches only the expected provider", () => {
  const stdout =
    "Transfer: claude -> antigravity\nCreated and verified antigravity:abc-123_XYZ.\n";
  expect(parseMaterializedSession(stdout, "antigravity")).toBe("abc-123_XYZ");
  expect(parseMaterializedSession(stdout, "claude")).toBeNull();
  expect(parseMaterializedSession("no session here", "antigravity")).toBeNull();
});

test("materializeWithOmni passes isolated OMNISESSION_HOME, target store env, and Codex profiles.toml", async () => {
  const cwd = join(root, "work");
  const binDir = join(root, "bin");
  const targetDir = join(root, "codex-home");
  const logFile = join(root, "omni-calls.jsonl");
  await mkdir(cwd, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const fakeCodex = join(binDir, "codex-wrap");
  await writeFile(fakeCodex, "#!/bin/sh\necho 'codex-cli 0.172.0'\n");
  await chmod(fakeCodex, 0o755);

  const fakeOmni = join(binDir, "omni");
  await writeFile(
    fakeOmni,
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const home = process.env.OMNISESSION_HOME ?? "";
const profilesPath = join(home, "profiles.toml");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  omniHome: home,
  noUpdate: process.env.OMNI_NO_UPDATE_CHECK,
  codexHome: process.env.CODEX_HOME,
  codexBin: process.env.OMNI_CODEX_BIN,
  profiles: existsSync(profilesPath) ? readFileSync(profilesPath, "utf8") : null,
}) + "\\n");
if (args[0] === "import") {
  const bundle = JSON.parse(readFileSync(args[1], "utf8"));
  console.log(JSON.stringify({ bundle_id: bundle.manifest.bundle_id }));
} else if (args[0] === "resume") {
  console.log("Created and verified codex:thread-999.");
}
`,
  );
  await chmod(fakeOmni, 0o755);

  const logged: string[] = [];
  const result = await materializeWithOmni({
    target: "codex",
    history: {
      items: [
        {
          harness: "antigravity",
          model: "gemini-3.8-flash",
          time: null,
          kind: "prompt",
          text: "hello",
          images: [],
        },
      ],
      marker: { id: "hs-11111111-1111-4111-8111-111111111111", text: "marker" },
      source: { harness: "antigravity", id: "agy-1" },
    },
    source: { harness: "antigravity", id: "agy-1" },
    cwd,
    command: fakeCodex,
    args: ["-c", 'model_provider="custom"'],
    env: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
    targetConfigDir: targetDir,
    log: (line) => logged.push(line),
  });

  expect(result).toEqual({ sessionId: "thread-999" });
  expect(logged).toEqual(["omni materialized codex:thread-999"]);

  const calls = (await readFile(logFile, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(calls).toHaveLength(2);
  expect(calls[0].args[0]).toBe("import");
  expect(calls[1].args).toContain("--in");
  expect(calls[1].args).toContain("ama-target");
  expect(calls[1].args).toContain("--materialize-only");
  expect(calls[1].noUpdate).toBe("1");
  expect(calls[1].codexHome).toBe(targetDir);
  expect(calls[1].codexBin).toBe(fakeCodex);
  expect(calls[1].profiles).toContain('model_provider=\\"custom\\"');
  // Temporary OMNISESSION_HOME is cleaned up after materialization.
  expect(await Bun.file(calls[0].omniHome).exists()).toBe(false);
});
