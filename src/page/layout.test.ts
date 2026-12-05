import { expect, test } from "bun:test";
import {
  balanceWindows,
  boxes,
  configuration,
  deleteOtherWindows,
  deleteWindow,
  dividers,
  type Layout,
  oneWindow,
  otherWindow,
  parseLayout,
  replaceWindow,
  resize,
  type Split,
  splitBefore,
  splitWindow,
  type Window,
  windmove,
  windows,
} from "./layout.ts";

function win(id: string, address = "/"): Window {
  return { id, address, back: [], forward: [] };
}

function split(
  direction: Split["split"],
  ...children: [number, Layout][]
): Split {
  return {
    split: direction,
    children: children.map(([share, node]) => ({ share, node })),
  };
}

// The tree of IDs and shares, with the shares rounded, for comparisons.
function shape(layout: Layout): unknown {
  if (!("split" in layout)) return layout.id;
  return {
    [layout.split]: layout.children.map((child) => [
      Math.round(child.share * 1000) / 1000,
      shape(child.node),
    ]),
  };
}

// A | (B over (C | D)), a nested split balance check.
const nested = split(
  "row",
  [0.5, win("1")],
  [
    0.5,
    split(
      "column",
      [0.5, win("2")],
      [0.5, split("row", [0.5, win("3")], [0.5, win("4")])],
    ),
  ],
);

test("a new tab has one window on its address", () => {
  expect(oneWindow("/closed")).toEqual(win("1", "/closed"));
});

test("the windows go from left to right and top to bottom", () => {
  expect(windows(nested).map((window) => window.id)).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
});

test("C-x o goes to the next window and wraps after the last", () => {
  expect(otherWindow(nested, "1")).toBe("2");
  expect(otherWindow(nested, "3")).toBe("4");
  expect(otherWindow(nested, "4")).toBe("1");
  expect(otherWindow(oneWindow("/"), "1")).toBe("1");
});

test("a split halves the window, and the new one copies its buffer and history", () => {
  const old: Window = {
    id: "1",
    address: "/closed",
    back: ["/"],
    forward: ["/x"],
  };
  const layout = splitWindow(old, "1", "row");
  expect(shape(layout)).toEqual({
    row: [
      [0.5, "1"],
      [0.5, "2"],
    ],
  });
  const copy = windows(layout)[1];
  expect(copy).toEqual({ ...old, id: "2" });
  expect(copy?.back).not.toBe(old.back);
  // The new window has no remembered focus: it was never left.
  const left: Window = { ...old, focus: "prompt" };
  expect(windows(splitWindow(left, "1", "row"))).toEqual([
    left,
    { ...old, id: "2" },
  ]);
  expect(shape(splitWindow(old, "1", "column"))).toEqual({
    column: [
      [0.5, "1"],
      [0.5, "2"],
    ],
  });
});

test("a split's new window copies the old one's memory, deeply", () => {
  const old: Window = {
    ...win("1"),
    memory: {
      "/": { state: { query: "show=done", collapsed: ["status done"] } },
      "/closed": { state: 1, place: { selected: "x", scrollY: 40 } },
    },
  };
  const layout = splitWindow(old, "1", "row");
  const [first, copy] = windows(layout);
  expect(first).toBe(old);
  expect(copy).toEqual({ ...old, id: "2" });
  // A change to the copy's memory leaves the old window's as it was.
  const state = copy?.memory?.["/"]?.state as { collapsed: string[] };
  state.collapsed.push("status working");
  expect(old.memory?.["/"]?.state).toEqual({
    query: "show=done",
    collapsed: ["status done"],
  });
  // A window without memory splits into one without.
  expect(windows(splitWindow(win("1"), "1", "row"))[1]).toEqual(win("2"));
});

test("a split inside a split of the same direction adds a sibling", () => {
  const layout = split("row", [0.5, win("1")], [0.5, win("2")]);
  expect(shape(splitWindow(layout, "2", "row"))).toEqual({
    row: [
      [0.5, "1"],
      [0.25, "2"],
      [0.25, "3"],
    ],
  });
});

test("splitBefore puts a new window with empty lists on the left of one", () => {
  const old = { ...win("1", "/agents/storm/a"), back: ["/"] };
  const layout = splitBefore(old, "1", "/branches/storm/a", 0.4);
  expect(shape(layout)).toEqual({
    row: [
      [0.4, "2"],
      [0.6, "1"],
    ],
  });
  expect(windows(layout)).toEqual([win("2", "/branches/storm/a"), old]);
  const two = split("row", [0.5, win("1")], [0.5, win("2")]);
  expect(shape(splitBefore(two, "2", "/x", 0.4))).toEqual({
    row: [
      [0.5, "1"],
      [0.2, "3"],
      [0.3, "2"],
    ],
  });
});

test("a split the other way nests a split in the window's place", () => {
  const layout = split("row", [0.5, win("1")], [0.5, win("2")]);
  expect(shape(splitWindow(layout, "2", "column"))).toEqual({
    row: [
      [0.5, "1"],
      [
        0.5,
        {
          column: [
            [0.5, "2"],
            [0.5, "3"],
          ],
        },
      ],
    ],
  });
});

test("a new window's ID follows the highest one", () => {
  const layout = split("row", [0.5, win("3")], [0.5, win("1")]);
  expect(windows(splitWindow(layout, "1", "row")).map((w) => w.id)).toEqual([
    "3",
    "1",
    "4",
  ]);
});

test("C-x 0 refuses the last window", () => {
  expect(deleteWindow(oneWindow("/"), "1")).toBeUndefined();
});

test("a closed window's share goes to its siblings in proportion to theirs", () => {
  const layout = split(
    "row",
    [0.5, win("1")],
    [0.3, win("2")],
    [0.2, win("3")],
  );
  expect(shape(deleteWindow(layout, "1") as Layout)).toEqual({
    row: [
      [0.6, "2"],
      [0.4, "3"],
    ],
  });
});

test("a window that was split off another one gives its space back to it", () => {
  const two = split("row", [0.5, win("1")], [0.5, win("2")]);
  // The log's window, split off window 2, and closed again.
  const withLog = splitBefore(two, "2", "/branches/local/a", 0.4);
  expect(shape(withLog)).toEqual({
    row: [
      [0.5, "1"],
      [0.2, "3"],
      [0.3, "2"],
    ],
  });
  expect(shape(deleteWindow(withLog, "3", "2") as Layout)).toEqual(shape(two));
  // An heir that is not the sibling right after it takes no more than its part.
  expect(shape(deleteWindow(withLog, "3", "1") as Layout)).toEqual({
    row: [
      [0.625, "1"],
      [0.375, "2"],
    ],
  });
  // The heir can be a window inside the sibling, after a split of it.
  const below = splitWindow(withLog, "2", "column");
  expect(shape(deleteWindow(below, "3", "2") as Layout)).toEqual({
    row: [
      [0.5, "1"],
      [
        0.5,
        {
          column: [
            [0.5, "2"],
            [0.5, "4"],
          ],
        },
      ],
    ],
  });
});

test("a split left with one child becomes that child", () => {
  expect(
    deleteWindow(split("row", [0.5, win("1")], [0.5, win("2")]), "2"),
  ).toEqual(win("1"));
  expect(shape(deleteWindow(nested, "2") as Layout)).toEqual({
    row: [
      [0.5, "1"],
      [0.25, "3"],
      [0.25, "4"],
    ],
  });
  const layout = split(
    "row",
    [0.4, win("1")],
    [0.6, split("column", [0.5, win("2")], [0.5, win("3")])],
  );
  expect(shape(deleteWindow(layout, "3") as Layout)).toEqual({
    row: [
      [0.4, "1"],
      [0.6, "2"],
    ],
  });
});

test("C-x 1 keeps only the window", () => {
  expect(deleteOtherWindows(nested, "3")).toEqual(win("3"));
});

test("a change to one window leaves the others", () => {
  const layout = replaceWindow(nested, "3", (window) => ({
    ...window,
    address: "/closed",
  }));
  expect(windows(layout).map((window) => window.address)).toEqual([
    "/",
    "/",
    "/closed",
    "/",
  ]);
});

test("balance counts the windows of nested splits along each direction", () => {
  const balanced = balanceWindows(splitWindow(nested, "1", "column"));
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const sizes = boxes(balanced).map((box) => [
    box.id,
    round(box.width),
    round(box.height),
  ]);
  expect(sizes).toEqual([
    ["1", 0.333, 0.5],
    ["5", 0.333, 0.5],
    ["2", 0.667, 0.5],
    ["3", 0.333, 0.5],
    ["4", 0.333, 0.5],
  ]);
  expect(balanceWindows(win("1"))).toEqual(win("1"));
});

test("balance evens out the shares of one split", () => {
  const layout = split(
    "column",
    [0.7, win("1")],
    [0.2, win("2")],
    [0.1, win("3")],
  );
  expect(shape(balanceWindows(layout))).toEqual({
    column: [
      [0.333, "1"],
      [0.333, "2"],
      [0.333, "3"],
    ],
  });
});

test("a divider's drag resizes only its two neighbors", () => {
  const layout = split(
    "row",
    [0.4, win("1")],
    [0.4, win("2")],
    [0.2, win("3")],
  );
  expect(shape(resize(layout, [0], 0.1, 0.05))).toEqual({
    row: [
      [0.5, "1"],
      [0.3, "2"],
      [0.2, "3"],
    ],
  });
  expect(shape(resize(layout, [1], -0.1, 0.05))).toEqual({
    row: [
      [0.4, "1"],
      [0.3, "2"],
      [0.3, "3"],
    ],
  });
});

test("a divider's drag stops at the minimum on either side", () => {
  const layout = split(
    "row",
    [0.4, win("1")],
    [0.4, win("2")],
    [0.2, win("3")],
  );
  expect(shape(resize(layout, [0], 0.5, 0.1))).toEqual({
    row: [
      [0.7, "1"],
      [0.1, "2"],
      [0.2, "3"],
    ],
  });
  expect(shape(resize(layout, [0], -0.5, 0.1))).toEqual({
    row: [
      [0.1, "1"],
      [0.7, "2"],
      [0.2, "3"],
    ],
  });
});

test("a neighbor below the minimum shrinks no further, but can grow", () => {
  const layout = split("row", [0.05, win("1")], [0.95, win("2")]);
  expect(shape(resize(layout, [0], -0.1, 0.1))).toEqual({
    row: [
      [0.05, "1"],
      [0.95, "2"],
    ],
  });
  expect(shape(resize(layout, [0], 0.1, 0.1))).toEqual({
    row: [
      [0.15, "1"],
      [0.85, "2"],
    ],
  });
});

test("a divider's drag keeps each window on its side at the minimum, also windows side by side", () => {
  // The two upper windows on the left side by side, as C-x 3, C-x 2 in the
  // left window, and C-x 3 in its upper one make them.
  const layout = split(
    "row",
    [
      0.5,
      split(
        "column",
        [0.5, split("row", [0.5, win("1")], [0.5, win("4")])],
        [0.5, win("3")],
      ),
    ],
    [0.5, win("2")],
  );
  const dragged = resize(layout, [0], -1, 0.1);
  const widths = Object.fromEntries(
    boxes(dragged).map((box) => [box.id, Math.round(box.width * 1000) / 1000]),
  );
  expect(widths).toEqual({ "1": 0.1, "4": 0.1, "3": 0.2, "2": 0.8 });
});

test("a divider's path reaches into nested splits", () => {
  expect(shape(resize(nested, [1, 1, 0], 0.2, 0.1))).toEqual({
    row: [
      [0.5, "1"],
      [
        0.5,
        {
          column: [
            [0.5, "2"],
            [
              0.5,
              {
                row: [
                  [0.7, "3"],
                  [0.3, "4"],
                ],
              },
            ],
          ],
        },
      ],
    ],
  });
});

test("each window's box follows the shares", () => {
  const layout = split(
    "column",
    [0.25, win("1")],
    [0.75, split("row", [0.4, win("2")], [0.6, win("3")])],
  );
  expect(boxes(layout)).toEqual([
    { id: "1", x: 0, y: 0, width: 1, height: 0.25 },
    { id: "2", x: 0, y: 0.25, width: 0.4, height: 0.75 },
    { id: "3", x: 0.4, y: 0.25, width: expect.closeTo(0.6), height: 0.75 },
  ]);
  expect(boxes(win("1"), { x: 0, y: 0, width: 800, height: 600 })).toEqual([
    { id: "1", x: 0, y: 0, width: 800, height: 600 },
  ]);
});

test("each split has a divider between its neighbors, with the path that resize takes", () => {
  const layout = split(
    "column",
    [0.25, win("1")],
    [0.75, split("row", [0.4, win("2")], [0.6, win("3")])],
  );
  expect(dividers(layout)).toEqual([
    {
      before: [0],
      split: "column",
      box: { x: 0, y: 0, width: 1, height: 1 },
      at: 0.25,
    },
    {
      before: [1, 0],
      split: "row",
      box: { x: 0, y: 0.25, width: 1, height: 0.75 },
      at: 0.4,
    },
  ]);
  expect(dividers(win("1"))).toEqual([]);
});

test("windmove goes to the window past the middle of the edge", () => {
  // A | B over C | D, with the lower divider to the left of the upper one.
  const layout = split(
    "column",
    [0.5, split("row", [0.5, win("1")], [0.5, win("2")])],
    [0.5, split("row", [0.3, win("3")], [0.7, win("4")])],
  );
  expect(windmove(layout, "1", "right")).toBe("2");
  expect(windmove(layout, "2", "left")).toBe("1");
  expect(windmove(layout, "1", "down")).toBe("3");
  expect(windmove(layout, "2", "down")).toBe("4");
  expect(windmove(layout, "4", "up")).toBe("2");
  expect(windmove(layout, "3", "up")).toBe("1");
});

test("windmove crosses nested splits", () => {
  const layout = balanceWindows(nested);
  expect(windmove(layout, "3", "left")).toBe("1");
  expect(windmove(layout, "4", "up")).toBe("2");
  // B's middle meets the divider between C and D: the first of them wins.
  expect(windmove(layout, "2", "down")).toBe("3");
  expect(windmove(layout, "1", "right")).toBe("2");
});

test("windmove finds nothing at the frame's edge", () => {
  for (const direction of ["left", "up", "down"] as const)
    expect(windmove(nested, "1", direction)).toBeUndefined();
  expect(windmove(nested, "4", "right")).toBeUndefined();
  expect(windmove(nested, "2", "up")).toBeUndefined();
  expect(windmove(oneWindow("/"), "1", "right")).toBeUndefined();
});

test("a stored layout reads back", () => {
  expect(parseLayout(JSON.stringify(nested))).toEqual(nested);
  const history: Window = {
    id: "7",
    address: "/closed",
    back: ["/"],
    forward: [],
  };
  expect(parseLayout(JSON.stringify({ ...history, extra: 1 }))).toEqual(
    history,
  );
  const prompt: Window = { ...history, focus: "prompt" };
  expect(parseLayout(JSON.stringify(prompt))).toEqual(prompt);
  // A focus that is neither "prompt" nor "list" is dropped, not the layout.
  expect(parseLayout(JSON.stringify({ ...history, focus: "dock" }))).toEqual(
    history,
  );
  // A window's memory keeps any state, and only the known fields of a place.
  const remembering: Window = {
    ...history,
    memory: {
      "/": {
        state: { query: "show=done", compact: true },
        place: { selected: "agent local/a", scrollY: 120 },
      },
      "/closed": {},
    },
  };
  expect(parseLayout(JSON.stringify(remembering))).toEqual(remembering);
  expect(
    parseLayout(
      JSON.stringify({
        ...history,
        memory: { "/": { state: 1, place: { scrollY: 0, extra: 2 } } },
      }),
    ),
  ).toEqual({
    ...history,
    memory: { "/": { state: 1, place: { selected: undefined, scrollY: 0 } } },
  });
});

test("stored data that does not fit the types is refused", () => {
  const bad: unknown[] = [
    "not json",
    [],
    5,
    { id: 1, address: "/", back: [], forward: [] },
    { id: "a", address: "/", back: [], forward: [] },
    { id: "1", address: "/", back: [3], forward: [] },
    { id: "1", address: "/", back: [] },
    { split: "diagonal", children: [] },
    split("row", [1, win("1")]),
    split("row", [0.5, win("1")], [0.5, win("1")]),
    split("row", [0.5, win("1")], [0.6, win("2")]),
    split("row", [1.5, win("1")], [-0.5, win("2")]),
    split(
      "row",
      [0.5, win("1")],
      [0.5, split("row", [0.5, win("2")], [0.5, win("3")])],
    ),
    { split: "row", children: [{ share: 0.5, node: win("1") }, null] },
    // A window's memory that does not fit.
    { ...win("1"), memory: [] },
    { ...win("1"), memory: "/" },
    { ...win("1"), memory: { "/": null } },
    { ...win("1"), memory: { "/": [] } },
    { ...win("1"), memory: { "/": { place: { scrollY: "0" } } } },
    { ...win("1"), memory: { "/": { place: { scrollY: 0, focus: "x" } } } },
  ];
  expect(parseLayout(null)).toBeUndefined();
  for (const data of bad)
    expect(
      parseLayout(typeof data === "string" ? data : JSON.stringify(data)),
    ).toBeUndefined();
});

test("a configuration is the splits, their shares, and each window's ID and buffer", () => {
  const two = split("row", [0.5, win("1")], [0.5, win("2", "/closed")]);
  // A buffer's arguments, a window's lists, and its focus do not count.
  const moved = split(
    "row",
    [0.5, { ...win("1", "/?show=all#workspace=x"), back: ["/closed"] }],
    [0.5, { ...win("2", "/closed?q=a"), focus: "prompt" }],
  );
  expect(configuration(moved)).toBe(configuration(two));
  // A resize, another buffer, another window, and another split do.
  const others = [
    split("row", [0.6, win("1")], [0.4, win("2", "/closed")]),
    split("row", [0.5, win("1")], [0.5, win("2")]),
    split("row", [0.5, win("1")], [0.5, win("3", "/closed")]),
    split("column", [0.5, win("1")], [0.5, win("2", "/closed")]),
    win("1"),
  ];
  for (const other of others)
    expect(configuration(other)).not.toBe(configuration(two));
});
