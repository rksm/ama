import { expect, test } from "bun:test";
import { changePins, isPins, type Pin, readPinChange } from "./pins.ts";

const A = "81234.0.mif3k2l9";
const B = "90000.2.mif3k2la";

test("a change names its action and a block address, and a rename a name of one line", () => {
  expect(readPinChange({ action: "pin", block: A })).toEqual({
    action: "pin",
    block: A,
  });
  expect(readPinChange({ action: "unpin", block: A, id: "x" })).toEqual({
    action: "unpin",
    block: A,
  });
  // A name of only spaces names the pin by its first words again.
  expect(readPinChange({ action: "rename", block: A, name: "  " })).toEqual({
    action: "rename",
    block: A,
    name: null,
  });
  expect(
    readPinChange({ action: "rename", block: A, name: " The plan " }),
  ).toEqual({ action: "rename", block: A, name: "The plan" });
  for (const body of [
    undefined,
    {},
    { action: "pin" },
    { action: "pin", block: "81234" },
    { action: "pin", block: "81234.0.MIF" },
    { action: "keep", block: A },
    { action: "rename", block: A },
    { action: "rename", block: A, name: 7 },
    { action: "rename", block: A, name: "two\nlines" },
    { action: "rename", block: A, name: "x".repeat(121) },
  ])
    expect(typeof readPinChange(body)).toBe("string");
});

test("a pin goes last, once, and an unpin and a rename change only its own", () => {
  let pins: Pin[] = [];
  pins = changePins(pins, { action: "pin", block: A });
  pins = changePins(pins, { action: "pin", block: B });
  pins = changePins(pins, { action: "pin", block: A });
  expect(pins).toEqual([
    { block: A, name: null },
    { block: B, name: null },
  ]);
  pins = changePins(pins, { action: "rename", block: B, name: "Todo" });
  // A rename of a block without a pin pins nothing.
  pins = changePins(pins, { action: "rename", block: "1.0.a", name: "No" });
  expect(pins).toEqual([
    { block: A, name: null },
    { block: B, name: "Todo" },
  ]);
  expect(changePins(pins, { action: "unpin", block: A })).toEqual([
    { block: B, name: "Todo" },
  ]);
  expect(isPins(pins)).toBe(true);
  expect(isPins([])).toBe(false);
  expect(isPins([{ block: "x", name: null }])).toBe(false);
});
