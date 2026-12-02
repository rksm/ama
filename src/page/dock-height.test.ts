import { describe, expect, test } from "bun:test";
import {
  allocatePanes,
  dockMaxHeight,
  dragDockPane,
  hardDockMaxHeight,
  planDock,
} from "./dock-height.ts";

describe("dockMaxHeight", () => {
  test("reserves 25% below the header on tall windows", () => {
    // 1440 - 105 = 1335 below head; 25% = 334 reserved -> 1001 for dock.
    expect(dockMaxHeight(1440, 105)).toBe(1001);
    // 900 - 105 = 795 below head; 25% = 199 reserved -> 596 for dock.
    expect(dockMaxHeight(900, 105)).toBe(596);
  });

  test("reserves at least 100 px on mid-sized windows", () => {
    // 450 - 100 = 350 below head; 25% = 88 < 100 <= 35% (123) -> 100 reserved.
    expect(dockMaxHeight(450, 100)).toBe(250);
  });

  test("caps the reserve at 35% on short windows so the dock keeps room", () => {
    // 300 - 100 = 200 below head; 35% = 70 reserved -> 130 for dock.
    expect(dockMaxHeight(300, 100)).toBe(130);
    expect(dockMaxHeight(100, 100)).toBe(0);
    expect(dockMaxHeight(80, 100)).toBe(0);
  });

  test("hardDockMaxHeight leaves at least 96 px (capped at 35%) even when dragged tall", () => {
    expect(hardDockMaxHeight(1000, 100)).toBe(804);
    expect(hardDockMaxHeight(493, 82)).toBe(315);
    expect(hardDockMaxHeight(300, 100)).toBe(130);
  });
});

describe("allocatePanes", () => {
  test("gives every pane what it wants when the sum fits the budget", () => {
    const got = allocatePanes(
      [
        { id: "pin", natural: 200, cap: 420, min: 64 },
        { id: "prompt", natural: 150, cap: 500, min: 88 },
      ],
      600,
    );
    expect(got.get("pin")).toBe(200);
    expect(got.get("prompt")).toBe(150);
  });

  test("caps panes at their individual cap even when budget is larger", () => {
    const got = allocatePanes(
      [{ id: "pin", natural: 900, cap: 420, min: 64 }],
      600,
    );
    expect(got.get("pin")).toBe(420);
  });

  test("lets a tall pane use slack left by a short pane", () => {
    const got = allocatePanes(
      [
        { id: "pin", natural: 100, cap: 420, min: 64 },
        { id: "prompt", natural: 500, cap: 500, min: 88 },
      ],
      550,
    );
    expect(got.get("pin")).toBe(100);
    expect(got.get("prompt")).toBe(450);
  });

  test("splits budget proportionally to caps while honoring floors", () => {
    const got = allocatePanes(
      [
        { id: "pin", natural: 800, cap: 420, min: 64 },
        { id: "side", natural: 800, cap: 380, min: 64 },
        { id: "prompt", natural: 800, cap: 500, min: 88 },
      ],
      550,
    );
    const pin = got.get("pin") ?? 0;
    const side = got.get("side") ?? 0;
    const prompt = got.get("prompt") ?? 0;
    expect(pin).toBeGreaterThanOrEqual(64);
    expect(side).toBeGreaterThanOrEqual(64);
    expect(prompt).toBeGreaterThanOrEqual(88);
    expect(pin + side + prompt).toBe(550);
    expect(prompt).toBeGreaterThan(pin);
    expect(pin).toBeGreaterThan(side);
  });

  test("keeps sum <= budget when a high-floor pane coexists with a short pane", () => {
    const got = allocatePanes(
      [
        { id: "a", natural: 10, cap: 10, min: 0 },
        { id: "b", natural: 60, cap: 60, min: 50 },
        { id: "c", natural: 80, cap: 80, min: 0 },
      ],
      100,
    );
    const sum = (got.get("a") ?? 0) + (got.get("b") ?? 0) + (got.get("c") ?? 0);
    expect(sum).toBe(100);
    expect(got.get("b")).toBeGreaterThanOrEqual(50);
    expect(got.get("b")).toBeLessThanOrEqual(60);
  });

  test("returns floors when the budget is smaller than the sum of floors", () => {
    const got = allocatePanes(
      [
        { id: "pin", natural: 400, cap: 420, min: 64 },
        { id: "prompt", natural: 400, cap: 500, min: 88 },
      ],
      100,
    );
    expect(got.get("pin")).toBe(64);
    expect(got.get("prompt")).toBe(88);
  });
});

describe("planDock", () => {
  test("leaves the default 50% prompt box untouched when alone", () => {
    const plan = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 45,
      prompt: { current: 88, min: 88, cap: 500 },
      panes: [],
    });
    expect(plan.dockMax).toBe(675);
    expect(plan.promptLimit).toEqual({ max: 500 });
    expect(plan.paneCaps.size).toBe(0);
    expect(plan.paneHeights.size).toBe(0);
  });

  test("clamps the prompt box alone on a short window so conversation stays visible", () => {
    const plan = planDock({
      windowHeight: 380,
      headHeight: 100,
      chromeHeight: 45,
      prompt: { current: 88, min: 88, cap: 190 },
      panes: [],
    });
    // belowHead = 280, reserve = 98 (35%) -> dockMax = 182, budget = 137.
    expect(plan.dockMax).toBe(182);
    expect(plan.promptLimit).toEqual({ max: 137 });
  });

  test("keeps tall pin box full when prompt is short, and shrinks pin smoothly as prompt grows", () => {
    const base = {
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      panes: [{ id: "pin", natural: 700, cap: 420, min: 64 }],
    };
    const shortPrompt = planDock({
      ...base,
      prompt: { current: 88, min: 88, cap: 500 },
    });
    const max =
      shortPrompt.promptLimit && "max" in shortPrompt.promptLimit
        ? shortPrompt.promptLimit.max
        : 0;
    expect(shortPrompt.paneCaps.has("pin")).toBe(false);
    expect(max).toBeLessThan(500);
    expect(max).toBeGreaterThan(250);

    const midPrompt = planDock({
      ...base,
      prompt: { current: 250, min: 88, cap: 500 },
    });
    expect(midPrompt.promptLimit).toEqual({ max });
    expect(midPrompt.paneCaps.get("pin")).toBe(374);

    const fullPrompt = planDock({
      ...base,
      prompt: { current: 500, min: 88, cap: 500 },
    });
    expect(fullPrompt.promptLimit).toEqual({ max });
    expect(max + (fullPrompt.paneCaps.get("pin") ?? 0)).toBe(624);
  });

  test("gives a short pin box only what it needs so the prompt keeps full room", () => {
    const plan = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      prompt: { current: 500, min: 88, cap: 500 },
      panes: [{ id: "pin", natural: 100, cap: 420, min: 64 }],
    });
    expect(plan.promptLimit).toEqual({ max: 500 });
    expect(plan.paneCaps.has("pin")).toBe(false);
  });

  test("splits space among tall pin box, tall side chat, and prompt while keeping conversation visible", () => {
    const plan = planDock({
      windowHeight: 900,
      headHeight: 105,
      chromeHeight: 55,
      prompt: { current: 300, min: 88, cap: 450 },
      panes: [
        { id: "pin", natural: 700, cap: 378, min: 64 },
        { id: "side", natural: 700, cap: 342, min: 64 },
      ],
    });
    const pin = plan.paneCaps.get("pin") ?? 0;
    const side = plan.paneCaps.get("side") ?? 0;
    const prompt =
      plan.promptLimit && "max" in plan.promptLimit ? plan.promptLimit.max : 0;
    expect(pin).toBeGreaterThanOrEqual(64);
    expect(side).toBeGreaterThanOrEqual(64);
    expect(prompt).toBeGreaterThanOrEqual(88);
    expect(pin + side + prompt).toBe(541);
  });

  test("handles closed agent (pins-only, no prompt) cleanly", () => {
    const plan = planDock({
      windowHeight: 450,
      headHeight: 100,
      chromeHeight: 16,
      panes: [{ id: "pin", natural: 500, cap: 189, min: 64 }],
    });
    expect(plan.promptLimit).toBeNull();
    expect(plan.paneCaps.has("pin")).toBe(false);
  });

  test("transient completion list shares remaining room without changing promptLimit", () => {
    const without = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      prompt: { current: 500, min: 88, cap: 500 },
      panes: [],
    });
    const withCompletion = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      prompt: { current: 500, min: 88, cap: 500 },
      panes: [],
      transient: [{ id: "completion", natural: 300, cap: 300, min: 120 }],
    });
    expect(withCompletion.promptLimit).toEqual(without.promptLimit);
    expect(withCompletion.paneCaps.get("completion")).toBe(124);
  });

  test("manual heights hold exact sizes and expand up to hardDockMaxHeight without hiding conversation", () => {
    // 1000 px window, 100 px header -> autoDockMax = 675, hardDockMax = 804.
    // Chrome = 54 -> autoBudget = 621, hardBudget = 750.
    const plan = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 54,
      prompt: { current: 87, min: 87, cap: 500, floor: 60 },
      panes: [{ id: "pin", natural: 120, cap: 420, min: 64 }],
      manual: { pin: 500, prompt: 200 },
    });
    expect(plan.paneHeights.get("pin")).toBe(500);
    expect(plan.promptLimit).toEqual({ fixed: 200 });
    expect(plan.dockMax).toBe(754); // 500 + 200 + 54 <= 804
  });

  test("manual panes take priority over automatic siblings so dragging tracks 1:1", () => {
    const plan = planDock({
      windowHeight: 493,
      headHeight: 82,
      chromeHeight: 70,
      prompt: { current: 87, min: 87, cap: 246, floor: 60 },
      panes: [
        { id: "pin", natural: 408, cap: 207, min: 64 },
        { id: "side", natural: 95, cap: 187, min: 64 },
      ],
      manual: { side: 94 },
    });
    // hardDockMax = 315, hardBudget = 245; autoFloors = 64 + 87 = 151 -> side gets full 94.
    expect(plan.paneHeights.get("side")).toBe(94);
    expect(plan.paneCaps.get("pin")).toBe(64);
  });

  test("manual heights scale down gracefully when the window shrinks", () => {
    const plan = planDock({
      windowHeight: 500,
      headHeight: 100,
      chromeHeight: 54,
      prompt: { current: 200, min: 87, cap: 250, floor: 60 },
      panes: [{ id: "pin", natural: 500, cap: 210, min: 64 }],
      manual: { pin: 400, prompt: 400 },
    });
    // belowHead = 400, hardDockMax = 304, hardBudget = 250.
    const pin = plan.paneHeights.get("pin") ?? 0;
    const prompt =
      plan.promptLimit && "fixed" in plan.promptLimit
        ? plan.promptLimit.fixed
        : 0;
    expect(pin + prompt).toBe(250);
    expect(pin).toBeGreaterThanOrEqual(64);
    expect(prompt).toBeGreaterThanOrEqual(60);
  });
});

describe("dragDockPane", () => {
  test("dragging the prompt handle up grows prompt and yields manual panes above when hitting hardBudget", () => {
    const next = dragDockPane({
      target: "prompt",
      dy: -250,
      startManual: { pin: 350 },
      active: [
        { id: "pin", height: 350, floor: 64, clamped: true },
        { id: "prompt", height: 300, floor: 60, clamped: true },
      ],
      hardBudget: 750,
    });
    // Prompt grows 300 -> 550; pin trims 350 -> 200 so 550 + 200 = 750.
    expect(next.prompt).toBe(550);
    expect(next.pin).toBe(200);
  });

  test("dragging the pin handle down locks a clamped prompt below so the handle tracks 1:1", () => {
    const next = dragDockPane({
      target: "pin",
      dy: 60,
      startManual: {},
      active: [
        { id: "pin", height: 280, floor: 64, clamped: true },
        { id: "prompt", height: 340, floor: 60, clamped: true },
      ],
      hardBudget: 750,
    });
    expect(next.pin).toBe(220);
    expect(next.prompt).toBe(340);
  });

  test("dragging the pin handle does not lock an unclamped short prompt below", () => {
    const next = dragDockPane({
      target: "pin",
      dy: 60,
      startManual: {},
      active: [
        { id: "pin", height: 400, floor: 64, clamped: true },
        { id: "prompt", height: 87, floor: 60, clamped: false },
      ],
      hardBudget: 750,
    });
    expect(next.pin).toBe(340);
    expect(next.prompt).toBeUndefined();
  });

  test("dragging the side handle up keeps prompt below steady and trims manual pin above at hardBudget", () => {
    const next = dragDockPane({
      target: "side",
      dy: -200,
      startManual: { pin: 300, prompt: 250 },
      active: [
        { id: "pin", height: 300, floor: 64, clamped: true },
        { id: "side", height: 150, floor: 64, clamped: true },
        { id: "prompt", height: 250, floor: 60, clamped: true },
      ],
      hardBudget: 750,
    });
    // Side grows 150 -> 350; prompt stays 250; pin trims 300 -> 150 (total 750).
    expect(next.side).toBe(350);
    expect(next.prompt).toBe(250);
    expect(next.pin).toBe(150);
  });

  test("clamps dragged height between floor and hardBudget minus sibling floors/below", () => {
    const tooSmall = dragDockPane({
      target: "prompt",
      dy: 500,
      startManual: {},
      active: [{ id: "prompt", height: 200, floor: 60, clamped: false }],
      hardBudget: 750,
    });
    expect(tooSmall.prompt).toBe(60);

    const tooTall = dragDockPane({
      target: "pin",
      dy: -900,
      startManual: {},
      active: [
        { id: "pin", height: 200, floor: 64, clamped: true },
        { id: "prompt", height: 300, floor: 60, clamped: true },
      ],
      hardBudget: 750,
    });
    expect(tooTall.pin).toBe(450); // 750 - 300
  });
});
