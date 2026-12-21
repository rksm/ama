// Browser check of overview multi-select (BRIEF.org, "The overview"):
// C-SPC / m marking (stepping down & group header toggle), C-x h mark all,
// * t invert, U / C-g clear, Ctrl+click / Shift+click mouse marking,
// visible-only pruning on filter/fold, tri-state labels (l), batch status,
// batch copy, mode-line "N marked ▾" menu, single-agent refusal vs read-only
// RET, broadcast prompt (C-RET), and multi-agent close (k).
// Run it with `just keys ./test/keys-multiselect.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord } from "../src/runner/record.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let w1 = "";
let w2 = "";

beforeAll(async () => {
  session.start();
  w1 = await session.workspace("w1", "alpha");
  w2 = await session.workspace("w2", "beta");
  await session.agent("a1", w1, { name: "agent one" });
  await session.agent("a2", w1, { name: "agent two" });
  await session.agent("b1", w2, { name: "agent three" });
  await session.agent("b2", w2, { name: "agent four" });

  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

async function markedIds(): Promise<string[]> {
  return js<string[]>(
    `[...document.querySelectorAll('#rows tr.agent.marked')].map(tr => tr.dataset.key?.split('/').pop() ?? '')`,
  );
}

async function selectRowById(id: string): Promise<void> {
  await until(
    `document.querySelector('#rows tr[data-key$="/${id}"]') !== null`,
  );
  await js(`(() => {
    const tr = document.querySelector('#rows tr[data-key$="/${id}"]');
    tr?.querySelector('td.pane')?.click();
  })()`);
  await until(
    `document.querySelector('#rows tr.selected')?.dataset.key?.endsWith('/${id}')`,
  );
}

test("C-SPC, m, group header toggle, C-x h, * t, U, and C-g manage marks", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  // Select first agent and mark with C-SPC: marks it and steps to next row.
  await selectRowById("a1");
  await press("C-SPC");
  await until(`document.querySelectorAll('#rows tr.marked').length === 1`);
  expect(await markedIds()).toEqual(["a1"]);
  expect(await text('[data-ctl="marked"]')).toContain("1 marked");
  expect(
    await js<string>(
      `document.querySelector('#rows tr.selected')?.dataset.key ?? ''`,
    ),
  ).toContain("/a2");

  // Press m on a2: marks a2 too.
  await press("m");
  await until(`document.querySelectorAll('#rows tr.marked').length === 2`);
  expect(await markedIds()).toEqual(["a1", "a2"]);
  expect(await text('[data-ctl="marked"]')).toContain("2 marked");

  // * t inverts marks across all visible open agents.
  await press("* t");
  await until(
    `[...document.querySelectorAll('#rows tr.marked')].map(r => r.dataset.key?.split('/').pop()).join(',') === 'b1,b2'`,
  );
  expect(await markedIds()).toEqual(["b1", "b2"]);

  // C-x h marks all visible open agents.
  await press("C-x h");
  await until(`document.querySelectorAll('#rows tr.marked').length === 4`);
  expect(await text('[data-ctl="marked"]')).toContain("4 marked");

  // Clicking "4 marked ▾" opens the batch actions menu with Clear marks.
  await js(`document.querySelector('[data-ctl="marked"]')?.click()`);
  await until(`document.querySelector('.menu:popover-open') !== null`);
  expect(await text(".menu:popover-open")).toContain("Prompt 4 marked");
  expect(await text(".menu:popover-open")).toContain("Clear marks");
  await press("ESC");
  await until(`document.querySelector('.menu:popover-open') === null`);

  // U clears all marks and removes the mode-line segment.
  await press("U");
  await until(`document.querySelectorAll('#rows tr.marked').length === 0`);
  expect(await js(`document.querySelector('[data-ctl="marked"]')`)).toBeNull();

  // Marking on a group header toggles all visible open agents in that group.
  await selectRowById("a1");
  await press("u"); // jump to enclosing group header (alpha)
  await until(`document.querySelector('#rows tr.group.selected') !== null`);
  await press("m");
  await until(`document.querySelectorAll('#rows tr.marked').length === 2`);
  expect(await markedIds()).toEqual(["a1", "a2"]);

  // Pressing C-g on the list clears all marks.
  await press("C-g");
  await until(`document.querySelectorAll('#rows tr.marked').length === 0`);
});

test("Ctrl+click toggles and Shift+click marks a range", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  await js(`(() => {
    const tr = document.querySelector('#rows tr[data-key$="/a1"]');
    tr?.querySelector('td.pane')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
  })()`);
  await until(`document.querySelectorAll('#rows tr.marked').length === 1`);
  expect(await markedIds()).toEqual(["a1"]);

  // Shift+click on b1 marks the range a1, a2, b1.
  await js(`(() => {
    const tr = document.querySelector('#rows tr[data-key$="/b1"]');
    tr?.querySelector('td.pane')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
  })()`);
  await until(`document.querySelectorAll('#rows tr.marked').length === 3`);
  expect(await markedIds()).toEqual(["a1", "a2", "b1"]);

  await press("U");
  await until(`document.querySelectorAll('#rows tr.marked').length === 0`);
});

test("visible-only safety drops marks hidden by search or group folding", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  // Mark all 4 agents.
  await press("C-x h");
  await until(`document.querySelectorAll('#rows tr.marked').length === 4`);

  // Filter by search "alpha" -> beta agents disappear and their marks are dropped.
  await press("/");
  await type("alpha");
  await press("RET");
  await until(`document.querySelectorAll('#rows tr.agent').length === 2`);
  expect(await markedIds()).toEqual(["a1", "a2"]);
  expect(await text('[data-ctl="marked"]')).toContain("2 marked");

  // Clear search -> beta agents return unmarked.
  await press("/");
  await press("C-g");
  await press("C-g");
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);
  expect(await markedIds()).toEqual(["a1", "a2"]);

  // Fold alpha group -> its marked agents are hidden and dropped.
  await selectRowById("a1");
  await press("u");
  await press("TAB");
  await until(`document.querySelectorAll('#rows tr.agent').length === 2`);
  expect(await markedIds()).toEqual([]);

  // Unfold alpha back for subsequent tests.
  await press("TAB");
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);
});

test("tri-state labels (l), batch status, single-agent refusal, and read-only RET", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  // Add #urgent to a1 alone first.
  await selectRowById("a1");
  await press("l");
  await until(`document.querySelector('#palette[open]') !== null`);
  await type("urgent");
  await press("RET");
  await press("ESC");
  await until(
    `document.querySelector('#rows tr[data-key$="/a1"]')?.textContent?.includes('urgent')`,
  );

  // Mark a1 and a2 and open label picker: #urgent must show partial (mixed, 1/2).
  await selectRowById("a1");
  await press("m");
  await press("m");
  await until(`document.querySelectorAll('#rows tr.marked').length === 2`);
  await press("l");
  await until(`document.querySelector('#palette[open]') !== null`);
  expect(
    await js<string | null>(
      `document.querySelector('#palette-list li[data-partial]')?.getAttribute('aria-checked') ?? null`,
    ),
  ).toBe("mixed");
  expect(await text("#palette-list li[data-partial]")).toContain("1/2");

  // Pressing RET on partial #urgent adds it to all marked agents.
  // Because a1 and a2 are all agents in alpha, #urgent promotes to alpha's group header.
  await press("RET");
  await until(
    `document.querySelector('#palette-list li[aria-checked="true"]')?.textContent?.includes('urgent')`,
  );
  // Pressing RET again removes #urgent from all marked agents.
  await press("RET");
  await until(
    `document.querySelector('#palette-list li[aria-checked="false"]')?.textContent?.includes('urgent')`,
  );
  // Press RET once more so both agents have #urgent, then close palette.
  await press("RET");
  await until(
    `document.querySelector('#palette-list li[aria-checked="true"]')?.textContent?.includes('urgent')`,
  );
  await press("ESC");
  await until(
    `document.querySelector('#rows tr.group')?.textContent?.includes('urgent')`,
  );

  // Batch copy w i echoes "Copied 2 agent IDs".
  await press("w i");
  await until(
    `document.querySelector('#echo')?.textContent?.includes('Copied 2 agent IDs')`,
  );

  // Batch status S d sets both marked agents to Done and keeps marks intact.
  await press("S d");
  await until(
    `document.querySelector('#rows tr[data-key$="/a1"] .badge')?.textContent === 'Done' && document.querySelector('#rows tr[data-key$="/a2"] .badge')?.textContent === 'Done'`,
  );
  expect(await markedIds()).toEqual(["a1", "a2"]);

  // Single-agent command (F fork) refuses cleanly while marks are active.
  await press("F");
  await until(
    `document.querySelector('#echo')?.textContent?.includes('not supported for 2 marked')`,
  );

  // Read-only navigation (RET) still opens the cursor row's conversation.
  await selectRowById("b1");
  await press("RET");
  await until(
    `location.pathname.includes('/agents/') && location.pathname.includes('/b1')`,
  );
  await press("q");
  await until(`location.pathname === '/'`);
});

test("broadcast prompt (C-RET) sends prompt to all marked agents", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  await selectRowById("a1");
  await press("m");
  await press("m");
  await until(`document.querySelectorAll('#rows tr.marked').length === 2`);

  // Open broadcast panel with C-RET.
  await press("C-RET");
  await until(`document.querySelector('#panel[open]') !== null`);
  expect(await text("#panel-title")).toBe("Prompt 2 marked agents");
  expect(await text("#panel-sub")).toContain("agent one");
  expect(await text("#panel-sub")).toContain("agent two");

  await type("hello both agents");
  await press("RET");
  await until(
    `document.querySelector('#echo')?.textContent?.includes('Sent prompt to 2 marked agents')`,
  );

  // Close panel with C-g: marks stay intact; second C-g clears marks.
  await press("C-g");
  await until(`document.querySelector('#panel[open]') === null`);
  expect(await markedIds()).toEqual(["a1", "a2"]);

  const paths = sessionPaths(session.name, process.env);
  for (const id of ["a1", "a2"]) {
    await waitFor(async () => {
      const rec = await readRecord(agentDir(paths, id));
      return (rec?.turns ?? 0) >= 1;
    }, `${id} received broadcast prompt`);
  }

  await press("C-g");
  await until(`document.querySelectorAll('#rows tr.marked').length === 0`);
});

test("batch close (k) confirms and closes marked agents across workspaces", async () => {
  await load(base);
  await until(`document.querySelectorAll('#rows tr.agent').length === 4`);

  // Mark a2 (in alpha) and b2 (in beta).
  await selectRowById("a2");
  await press("m");
  await selectRowById("b2");
  await press("m");
  await until(`document.querySelectorAll('#rows tr.marked').length === 2`);

  await press("k");
  await until(`document.querySelector('#close-dialog[open]') !== null`);
  expect(await text("#close-title")).toBe("Close 2 marked agents?");
  expect(await text("#close-where")).toContain("Across 2 workspaces");
  const items = await js<string[]>(
    `[...document.querySelectorAll('#close-list li')].map(li => li.textContent ?? '')`,
  );
  expect(items.length).toBe(2);
  expect(items.some((s) => s.includes("agent two"))).toBe(true);
  expect(items.some((s) => s.includes("agent four"))).toBe(true);

  // Confirm with y -> closes both and drops their marks automatically.
  await press("y");
  await until(`document.querySelectorAll('#rows tr.agent').length === 2`);
  expect(await markedIds()).toEqual([]);
  expect(await js(`document.querySelector('[data-ctl="marked"]')`)).toBeNull();
});
