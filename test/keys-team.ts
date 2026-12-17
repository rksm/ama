// Worker alerts and progress links still reach hidden workers without a conversation panel.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession } from "./fake-session.ts";

setDefaultTimeout(CHECK_MS);
const session = fakeSession("team");
const leadSession = crypto.randomUUID();
const at = Date.now() - 3_600_000;
let block: string;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("team", "team", "/tmp");
  const configDir = join(session.dir, "claude");
  const lead = await session.agent("lead", workspace, {
    folder: "/tmp",
    continue: leadSession,
    transcript: { agent: "claude", configDir },
  });

  const project = join(configDir, "projects", "-tmp");
  const sessionId = crypto.randomUUID();
  mkdirSync(project, { recursive: true });
  const prompt = {
    type: "user",
    timestamp: new Date(at - 1000).toISOString(),
    message: { role: "user", content: "Check the relay timeout" },
  };
  const first = `${JSON.stringify(prompt)}\n`;
  await Bun.write(join(project, `${leadSession}.jsonl`), first);
  block = `${Buffer.byteLength(first)}.0.${at.toString(36)}`;
  const answer = {
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Relay timeout fixed" }],
      stop_reason: "end_turn",
    },
  };
  await Bun.write(
    join(project, `${sessionId}.jsonl`),
    `${first}${JSON.stringify(answer)}\n`,
  );
  await session.agent("worker", workspace, {
    parent: lead,
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir },
  });
  dashboard = await startTestDashboard(session, 0, [], {
    searchSessions: async (query) => ({ query, machines: [], results: [] }),
  });
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

async function click(selector: string) {
  const node = `document.querySelector('${selector}')`;
  await until(`!!${node}`);
  await js(`${node}.click()`);
}

test("dismiss a missed step and follow the saved progress link into the worker's reply", async () => {
  const id = "local:worker";
  const stamp = dashboard.store
    .agent("local", "lead")
    ?.team?.find((m) => m.id === id)?.stamp;
  if (!stamp) throw new Error("Missing worker stamp");
  const result = { at, block, text: "Fixed timeout" };
  await session.ama(
    ["agent", "meta", "set", "lead"],
    JSON.stringify({
      action: "summary",
      summary: {
        conversation: leadSession,
        ranAt: Date.now(),
        stateChangeSeq: 1,
        effort: "low",
        runMs: 1,
        lastActivity: at,
        summary: {
          work: "Release",
          next: "Check fix",
          status: "in_progress",
          links: [],
        },
        teamTopics: { [id]: "Relay" },
        team: [
          {
            id,
            stamp,
            work: "Fix timeout",
            next: "Review",
            result,
            followUp: { ...result, text: "Verify fix" },
          },
        ],
        teamMilestone: { ...result, worker: id },
      },
    }),
  );
  await load(dashboard.url.href);
  await click(
    'tr[data-key="agent local/lead"] button[data-act="dismiss-report"]',
  );
  await until(`!document.querySelector('[data-act="dismiss-report"]')`);
  expect(
    await js<boolean>(`!!document.querySelector('a[href*="workers=1"]')`),
  ).toBe(false);
  await load(new URL("agents/local/lead", dashboard.url).href);
  await until('document.querySelector("#name")?.textContent.includes("lead")');
  expect(await js<boolean>('!!document.querySelector("#workers")')).toBe(false);
  await click("#progress-history:not([hidden]) > summary");
  await click('#milestones a[data-agent^="local:worker#"]');
  await until(
    'document.querySelector("#entries > .selected")?.textContent.includes("Relay timeout fixed")',
  );
  expect(dashboard.store.state().showSubAgents).toBe(false);
});

test("a hidden request opens on the worker and clears from its lead after an answer", async () => {
  await session.reportAgent("worker", "fake", "blocked");
  await load(dashboard.url.href);
  await click('tr[data-key="agent local/lead"] a.worker-alert');
  await until(
    'document.querySelector("#dock .question-form:not([hidden]) input.pick") != null',
  );
  expect(await js<string>("location.pathname")).toBe("/agents/local/worker");
  await js('document.querySelector("#dock .question-form input.pick").focus()');
  await press("RET");
  await until('document.querySelector("#dock .question-form").hidden');
  expect(
    dashboard.store.agent("local", "lead")?.team?.some((m) => m.request),
  ).toBe(false);
  expect(dashboard.store.state().showSubAgents).toBe(false);
});
