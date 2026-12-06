// The overview's live reorder animation (main.ts, motion.ts). The checks run
// against fake agents as real units, like test/keys.ts. They assert the
// animation state, not timed pixel samples: a render that changes no row keeps
// the rows and their animations, a content change continues a running slide,
// a new target starts a new slide from the visual place, and reduced motion
// animates nothing.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { join } from "node:path";
import { type StoredSummary, summaryKey } from "../src/server/state.ts";
import {
  cdp,
  js,
  load,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys-motion");
setDefaultTimeout(CHECK_MS);

const panes = ["m0", "m1", "m2", "m3"];
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base: string;

/** The test dashboard's store, once it runs. */
function store() {
  if (!dashboard) throw new Error("no dashboard");
  return dashboard.store;
}

/** The row animations of the overview, as the page sees them now. */
const ROW_ANIMS = `document.getAnimations().filter((a) =>
  a.effect?.target instanceof Element &&
  a.effect.target.matches("#rows tr[data-key]"))`;

const rowSelector = (id: string) => `#rows tr[data-key="agent local/${id}"]`;
const rowKeys = () =>
  js<string[]>(
    `[...document.querySelectorAll('#rows tr[data-key]')].map((tr) => tr.dataset.key)`,
  );
const rowTops = () =>
  js<Record<string, number>>(
    `Object.fromEntries([...document.querySelectorAll('#rows tr[data-key]')].map((tr) => [tr.dataset.key, tr.getBoundingClientRect().top]))`,
  );
const rowOffsets = () =>
  js<Record<string, number>>(
    `Object.fromEntries([...document.querySelectorAll('#rows tr[data-key]')].map((tr) => [tr.dataset.key, tr.offsetTop]))`,
  );

interface ShownAnimation {
  key: string;
  startTime: number | null;
  frames: Keyframe[];
}

const animations = () =>
  js<ShownAnimation[]>(`${ROW_ANIMS}.map((a) => ({
    key: a.effect.target.dataset.key,
    startTime: a.startTime,
    frames: a.effect.getKeyframes(),
  }))`);

/**
 * Makes the last agent row the newest, so it moves to the top and every other
 * row moves down. Each call uses a newer time than the last.
 */
async function reorderLastToTop(): Promise<void> {
  const last = await js<string | undefined>(
    `[...document.querySelectorAll('#rows tr[data-key^="agent "]')].at(-1)?.dataset.key.split("/").at(-1)`,
  );
  if (!last) throw new Error("no agent rows");
  const db = store();
  const record = db.record("local", last);
  if (!record) throw new Error(`no record for ${last}`);
  const times = panes.map((id) => db.agent("local", id)?.lastActivity ?? 0);
  const next = Math.max(Date.now(), ...times) + 1000;
  db.addActivity("local", record, next);
}

/**
 * Gives every fake agent the same summary, so a later change of its run time
 * changes the row's HTML but not its height.
 */
function setSummaries(runMs: number): void {
  const db = store();
  for (const id of panes) {
    const record = db.record("local", id);
    if (!record) continue;
    const stored: StoredSummary = {
      summary: { work: "work", status: "done", next: "next", links: [] },
      ranAt: Date.now(),
      lastActivity: null,
      conversation: record.conversation?.value ?? null,
      stateChangeSeq: record.seq,
      effort: "low",
      runMs,
    };
    db.setSummary(summaryKey("local", record), stored);
  }
}

beforeAll(async () => {
  await session.start();
  await Bun.write(join(session.dir, "config.yaml"), "");
  await session.workspace("motion", "motion", "/tmp");
  for (const id of panes) await session.agent(id, "motion", { folder: "/tmp" });
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(
    async () =>
      (
        (await (await fetch(new URL("api/agents", base))).json()) as {
          total: number;
        }
      ).total === panes.length,
    "the agents",
  );
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

beforeEach(async () => {
  setSummaries(1000);
  await load(base);
  await until(
    `document.querySelectorAll('#rows tr[data-key^="agent "]').length === ${panes.length}`,
  );
  // Long enough for the checks to inspect a slide before it ends. The page's
  // own animations use 250 ms; a clone keeps the timing it reads here.
  await js(`{
    const original = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      if (options && typeof options === "object" && options.duration === 250)
        options = { ...options, duration: 4000 };
      return original.call(this, frames, options);
    };
  }`);
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("a live update that leaves the rows unchanged keeps their animations", async () => {
  await reorderLastToTop();
  await until(`${ROW_ANIMS}.length > 0`);
  await js(
    `window.motionRows = [...document.querySelectorAll('#rows tr[data-key]')]`,
  );
  const before = await animations();
  expect(before.length).toBeGreaterThan(0);

  // A snippets change reaches every page's render but changes no row. The
  // banner proves that the render happened.
  const db = store();
  const snippetChange = db.snippetsChange();
  if (snippetChange.type !== "snippets") throw new Error("no snippets change");
  const original = {
    snippets: db.getSnippets(),
    problems: snippetChange.problems,
  };
  try {
    db.setSnippets({
      snippets: original.snippets,
      problems: [...original.problems, "motion-test"],
    });
    await until(
      `document.getElementById("banners").textContent.includes("motion-test")`,
    );
    expect(
      await js<boolean>(
        `window.motionRows.every((tr, i) => tr === document.querySelectorAll('#rows tr[data-key]')[i])`,
      ),
    ).toBe(true);
    expect(await animations()).toEqual(before);
  } finally {
    db.setSnippets(original);
  }
});

test("a content change during a slide continues the same animations", async () => {
  await reorderLastToTop();
  await until(`${ROW_ANIMS}.length > 0`);
  await js(
    `window.motionRows = [...document.querySelectorAll('#rows tr[data-key]')]`,
  );
  const before = await animations();
  const offsets = await rowOffsets();

  const id = panes[0];
  if (!id) throw new Error("no pane");
  const db = store();
  const record = db.record("local", id);
  const stored = db.agent("local", id)?.summary;
  if (!record || !stored) throw new Error(`no summary for ${id}`);
  db.setSummary(summaryKey("local", record), {
    ...stored,
    runMs: stored.runMs + 1000,
  });
  await until(
    `document.querySelector('${rowSelector(id)} .ran').textContent.includes("2.0 s")`,
  );

  // The content changed, so the rows are new elements. Their slides go on at
  // the same point, unless their layout place really moved.
  expect(
    await js<boolean>(
      `window.motionRows.some((tr, i) => tr !== document.querySelectorAll('#rows tr[data-key]')[i])`,
    ),
  ).toBe(true);
  const after = await animations();
  const offsetsAfter = await rowOffsets();
  for (const old of before) {
    const now = after.find((a) => a.key === old.key);
    expect(now, old.key).toBeDefined();
    if (offsets[old.key] !== offsetsAfter[old.key]) continue;
    expect(now?.startTime, old.key).toBe(old.startTime);
    expect(now?.frames, old.key).toEqual(old.frames);
  }
});

test("a row whose target changes starts a new slide from where it was", async () => {
  await reorderLastToTop();
  await until(`${ROW_ANIMS}.length > 0`);
  const visual = await rowTops();
  const offsets = await rowOffsets();
  const before = await animations();

  await reorderLastToTop();
  await waitFor(async () => {
    const now = await rowOffsets();
    return Object.keys(now).some((key) => now[key] !== offsets[key]);
  }, "the rows to move again");
  const after = await animations();
  const offsetsAfter = await rowOffsets();
  const firstFrames = await js<Record<string, string>>(
    `Object.fromEntries(${ROW_ANIMS}.map((a) => [a.effect.target.dataset.key, a.effect.getKeyframes()[0]?.transform ?? ""]))`,
  );
  // Without the slides, the rows show where the new layout puts them.
  await js(`document.getAnimations().forEach((a) => a.cancel())`);
  const natural = await rowTops();

  let fresh = 0;
  for (const [key, top] of Object.entries(visual)) {
    const old = before.find((a) => a.key === key);
    const now = after.find((a) => a.key === key);
    if (offsets[key] === offsetsAfter[key]) {
      // The same target: the slide goes on where it was.
      if (!old || !now) continue;
      expect(now.startTime, key).toBe(old.startTime);
      expect(now.frames, key).toEqual(old.frames);
      continue;
    }
    const transform = firstFrames[key] ?? "";
    const match = /translateY\((-?[\d.]+)px\)/.exec(transform);
    expect(match, `${key}: ${transform}`).not.toBeNull();
    expect(
      Math.abs(Number(match?.[1]) - (top - (natural[key] ?? 0))),
      key,
    ).toBeLessThan(1.5);
    fresh++;
  }
  expect(fresh).toBeGreaterThan(0);
});

test("reduced motion switches rows without animations", async () => {
  await cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    await load(base);
    await until(
      `document.querySelectorAll('#rows tr[data-key^="agent "]').length === ${panes.length}`,
    );
    const order = await rowKeys();
    await reorderLastToTop();
    await waitFor(
      async () => JSON.stringify(await rowKeys()) !== JSON.stringify(order),
      "the rows to reorder",
    );
    expect(await js<number>(`${ROW_ANIMS}.length`)).toBe(0);
  } finally {
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
  }
});
