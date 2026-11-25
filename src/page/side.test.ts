import { expect, test } from "bun:test";
import { sideQuestion } from "./side.ts";

test("/btw asks a side question, alone it opens the chat, and an open chat takes any text", () => {
  expect(sideQuestion("/btw Why the cap?", false)).toBe("Why the cap?");
  expect(sideQuestion("  /btw\nWhy\nthe cap?  ", false)).toBe("Why\nthe cap?");
  expect(sideQuestion("/btw", false)).toBe("");
  expect(sideQuestion("/btwx", false)).toBeNull();
  expect(sideQuestion("Fix it", false)).toBeNull();
  expect(sideQuestion(" Fix it ", true)).toBe("Fix it");
});
