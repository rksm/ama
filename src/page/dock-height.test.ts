import { describe, expect, test } from "bun:test";
import { allocatePanes, dockMaxHeight, planDock } from "./dock-height.ts";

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
    expect(plan.promptMax).toBe(500);
    expect(plan.paneCaps.size).toBe(0);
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
    expect(plan.promptMax).toBe(137);
  });

  test("keeps tall pin box full when prompt is short, and shrinks pin smoothly as prompt grows", () => {
    const base = {
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      panes: [{ id: "pin", natural: 700, cap: 420, min: 64 }],
    };
    // dockMax = 675, budget = 624.
    const shortPrompt = planDock({
      ...base,
      prompt: { current: 88, min: 88, cap: 500 },
    });
    // Prompt gets its fair share ceiling; pin fits uncapped (88 + 420 = 508 <= 624).
    expect(shortPrompt.paneCaps.has("pin")).toBe(false);
    expect(shortPrompt.promptMax).toBeLessThan(500);
    expect(shortPrompt.promptMax).toBeGreaterThan(250);

    // As prompt grows to 250 px, promptMax stays identical (no OverType reinit!)
    // and pin yields to 624 - 250 = 374 px.
    const midPrompt = planDock({
      ...base,
      prompt: { current: 250, min: 88, cap: 500 },
    });
    expect(midPrompt.promptMax).toBe(shortPrompt.promptMax);
    expect(midPrompt.paneCaps.get("pin")).toBe(374);

    // When prompt hits its ceiling, pin and prompt sum exactly to budget (624).
    const fullPrompt = planDock({
      ...base,
      prompt: { current: 500, min: 88, cap: 500 },
    });
    expect(fullPrompt.promptMax).toBe(shortPrompt.promptMax);
    expect(
      (fullPrompt.promptMax ?? 0) + (fullPrompt.paneCaps.get("pin") ?? 0),
    ).toBe(624);
  });

  test("gives a short pin box only what it needs so the prompt keeps full room", () => {
    const plan = planDock({
      windowHeight: 1000,
      headHeight: 100,
      chromeHeight: 51,
      prompt: { current: 500, min: 88, cap: 500 },
      panes: [{ id: "pin", natural: 100, cap: 420, min: 64 }],
    });
    // budget = 624; pin needs 100, prompt gets full 500, total 600 <= 624.
    expect(plan.promptMax).toBe(500);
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
    // dockMax = 596, budget = 541.
    const pin = plan.paneCaps.get("pin") ?? 0;
    const side = plan.paneCaps.get("side") ?? 0;
    const prompt = plan.promptMax ?? 0;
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
    // belowHead = 350, reserve = 140 -> dockMax = 210, budget = 194 >= 189.
    expect(plan.promptMax).toBeNull();
    expect(plan.paneCaps.has("pin")).toBe(false);
  });

  test("transient completion list shares remaining room without changing promptMax", () => {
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
    expect(withCompletion.promptMax).toBe(without.promptMax);
    expect(withCompletion.paneCaps.get("completion")).toBe(124);
  });
});
