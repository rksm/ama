import { expect, test } from "bun:test";
import type { Entry } from "../conversation/entries.ts";
import { radarRows } from "./radar.ts";

const prompt = (at: number, n: number, text: string) =>
  ({
    kind: "prompt",
    text,
    absorbed: false,
    images: [],
    time: null,
    at,
    n,
  }) as Extract<Entry, { kind: "prompt" }>;

test("the radar's rows: the outline's prompts, the live ones after it, with the blocks' keys and the turns' sizes", () => {
  const outline = {
    prompts: [
      { at: 0, n: 0, who: "you" as const, text: "first", time: null },
      // A rewind starts this line, so its block's n is one more.
      { at: 500, n: 0, who: "you" as const, text: "second", time: null },
      { at: 2000, n: 0, who: "you" as const, text: "third", time: null },
    ],
    end: 3000,
  };
  const loaded = [
    prompt(500, 1, "second"),
    prompt(2000, 0, "third"),
    prompt(3000, 0, "a live one"),
  ];
  expect(
    radarRows(outline, loaded, 3400).map(({ key, text, size, loaded }) => ({
      key,
      text,
      size,
      loaded,
    })),
  ).toEqual([
    { key: "0 0", text: "first", size: 500, loaded: false },
    { key: "500 1", text: "second", size: 1500, loaded: true },
    { key: "2000 0", text: "third", size: 1000, loaded: true },
    { key: "3000 0", text: "a live one", size: 400, loaded: true },
  ]);
  // Without an outline, the loaded prompts alone.
  expect(radarRows(null, loaded, 3400).map((r) => r.key)).toEqual([
    "500 1",
    "2000 0",
    "3000 0",
  ]);
});
