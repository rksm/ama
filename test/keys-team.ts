// The lead's team stays on the right while visiting hidden workers.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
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

  await session.agent("other", workspace);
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
        milestone: {
          at: at - 1000,
          block: `0.0.${(at - 1000).toString(36)}`,
          text: "A long earlier milestone about the relay. ".repeat(6),
        },
        outcomes: [
          {
            title: "Relay timeout fixed",
            keys: [`${id}#${block}`, `#0.0.${(at - 1000).toString(36)}`],
          },
        ],
        teamMilestone: {
          ...result,
          text: "Relay timeout fixed",
          worker: id,
        },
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
  ).toBe(true);
  await load(new URL("agents/local/lead", dashboard.url).href);
  await until('document.querySelector("#name")?.textContent.includes("lead")');
  expect(await js<boolean>('!!document.querySelector("#workers")')).toBe(false);
  await click("#progress-history:not([hidden]) > summary");
  await until(
    'document.querySelector("#milestones .headline")?.textContent === "Relay timeout fixed"',
  );
  expect(
    await js<number>(
      'document.querySelectorAll("#milestones .milestone").length',
    ),
  ).toBe(1);
  await press("TAB n");
  await until('document.activeElement?.matches("#milestones .reports a")');
  expect(
    await js<boolean>(`(() => {
    const title = document.querySelector("#milestones .reports button .headline");
    return title.title === title.textContent && title.scrollWidth > title.clientWidth && title.offsetHeight <= 23;
  })()`),
  ).toBe(true);
  await press("n");
  await until('document.activeElement?.matches("#milestones .reports button")');
  await press("S-TAB");
  await until(
    `!document.querySelector("#milestones .reports") && document.activeElement.matches('#milestones a[data-agent^="local:worker#"]')`,
  );
  await press("TAB n");
  await until('document.activeElement?.matches("#milestones .reports a")');
  await press("RET");
  await until(
    'document.querySelector("#entries > .selected")?.textContent.includes("Relay timeout fixed")',
  );
  await js("history.back()");
  await until('document.activeElement?.matches("#milestones .reports a")');
  await press("n");
  await until('document.activeElement?.matches("#milestones .reports button")');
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

const side = 'document.querySelector(".window.active .part.workers")';
const here = `${side}?.querySelector(".selected")?.dataset.key`;
const teamKeys = `!!${side} && !${side}.classList.contains("inactive-part")`;
const worker = `${here} === "local:worker"`;
const leadPage = 'location.pathname === "/agents/local/lead"';
const workerPage = 'location.pathname === "/agents/local/worker"';

async function enter(value: string) {
  await until('document.activeElement?.id === "palette-input"');
  await type(value);
  await press("RET");
}

test("Workers opens on the right, has a text cursor, and keeps its place through preview, visit and q", async () => {
  await load(dashboard.url.href);
  await click('tr[data-key="agent local/lead"] .worker-count a');
  await until(`${teamKeys} && ${side}.querySelector(".member")`);
  expect(
    await js<boolean>(
      `${side}.previousElementSibling.previousElementSibling.matches(".conversation") && ${side}.offsetHeight === ${side}.parentElement.clientHeight`,
    ),
  ).toBe(true);
  const width = await js<number>(`${side}.offsetWidth`);
  await press("]");
  expect(await js<number>(`${side}.offsetWidth`)).toBeGreaterThan(width);
  await press("[ TAB");
  await until(`!${side}.querySelector(".member")`);
  await press("TAB");
  const layout = () =>
    js<
      number[]
    >(`[...document.querySelectorAll(".workers .member, .workers .member strong, .workers .work")].flatMap(el => {
    const box = el.getBoundingClientRect();
    return [box.top, box.left, box.height];
  })`);
  const before = await layout();
  await press("n");
  await until(worker);
  expect(await layout()).toEqual(before);
  await press("TAB");
  await until(`${side}.querySelector(".selected .actions")`);
  await press("C-f C-f");
  const caret = "document.getSelection()";
  expect(
    await js<boolean>(
      `${side}.querySelector(".member").contains(${caret}.focusNode)`,
    ),
  ).toBe(true);
  const at = await js<number>(`${caret}.focusOffset`);
  await press("C-SPC C-f");
  expect(await js<number>(`${caret}.toString().length`)).toBe(1);
  await press("C-g C-b");
  await press("s-b");
  await until(`!(${teamKeys})`);
  await press("s-f");
  await until(teamKeys);
  expect(await js<number>(`${caret}.focusOffset`)).toBe(at);
  await press("S-TAB");
  await until(`!${side}.querySelector(".member")`);
  await press("S-TAB");
  await until(
    `${side}.querySelector(".member") && !${side}.querySelector(".actions")`,
  );
  await press("S-TAB");
  await until(`${side}.querySelector(".member .actions")`);
  await press("S-TAB");
  await until(`!${side}.querySelector(".member")`);
  await press("/");
  await until(`document.activeElement === ${side}.querySelector("input")`);
  await type("worker");
  await press("RET");
  await until(worker);
  expect(
    await js<boolean>(
      `document.activeElement === ${side}.querySelector("input")`,
    ),
  ).toBe(false);
  await press("SPC");
  await until(`${workerPage} && ${teamKeys} && ${worker}`);
  await until(
    'document.querySelector("#entries")?.textContent.includes("Relay timeout fixed")',
  );
  await press("q");
  await until(`${leadPage} && ${teamKeys} && ${worker}`);
  expect(await js<string>(`${side}.querySelector("input").value`)).toBe(
    "worker",
  );
  await press("RET");
  await until(`${workerPage} && ${side}?.classList.contains("inactive-part")`);
  await press("q");
  await until(`${leadPage} && ${teamKeys} && ${worker}`);
  await press("q");
  await until(`!${side}`);
  await until(
    'document.querySelector("#worker-count")?.textContent === "Workers 1"',
  );
  await click("#worker-count");
  await until(teamKeys);
  await press("C-x w");
  await until(`!${side} && ${leadPage}`);
  await press("C-x w n SPC");
  await until(`${workerPage} && ${teamKeys}`);
  await press("/ C-x w");
  await until(`!${side} && ${workerPage}`);
  expect(dashboard.store.state().showSubAgents).toBe(false);
});

test("C-x w opens from the prompt, moves, renames, links and removes with keys", async () => {
  await load(new URL("agents/local/lead", dashboard.url).href);
  await until('!!document.querySelector("#entries [data-prompt]")');
  await js('document.querySelector("#dock textarea").focus()');
  await press("C-x w");
  await until(`${teamKeys} && ${side}.querySelector(".member")`);
  await press("n m");
  await enter("network");
  await until(`${side}.textContent.includes("network")`);
  await press("u r");
  await enter("client");
  await until(`${side}.textContent.includes("client")`);
  await press("a");
  await enter("local:other");
  await until(`${side}.querySelectorAll(".member").length === 2`);
  await press("M-n");
  expect(await js<string>(here)).toStartWith("topic ");
  await press("S-TAB");
  await until(
    `!${side}.querySelector(".member") && ${side}.querySelectorAll(".topic").length === 2`,
  );
  await press("/");
  await type("other");
  await press("RET");
  await until(`${here} === "local:other"`);
  await press("-");
  await until(`${side}.textContent.includes("No matching workers")`);
  await press("q");
  await until(`!${side}`);
});

test("a narrow window gives each part the full width and q returns from the worker", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 600,
    height: 650,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await load(new URL("agents/local/lead?workers=1", dashboard.url).href);
    await until(
      `${teamKeys} && ${side}.querySelector(".member") && !document.querySelector(".part.conversation").offsetWidth`,
    );
    await press("n SPC");
    await until(`${workerPage} && ${side}?.offsetWidth === 0`);
    await press("q");
    await until(leadPage);
    await press("s-f");
    await until(`${teamKeys} && ${worker}`);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});
