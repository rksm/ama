import { describe, expect, test } from "bun:test";
import {
  closeOtherTabs,
  closeTab,
  closeTabs,
  emptyTabsState,
  MAX_REOPEN,
  moveTab,
  moveTabTo,
  openTab,
  reopenTab,
  selectedTab,
  selectTab,
  tabList,
  updateTab,
} from "./tabs.ts";

const URL_BASE = "http://127.0.0.1:4781";

function withTabs(count: number) {
  let state = emptyTabsState();
  for (let i = 1; i <= count; i++) {
    state = openTab(state, {
      id: `t${i}`,
      url: `${URL_BASE}/p${i}`,
      title: `Tab ${i}`,
    });
  }
  return state;
}

describe("tabs state", () => {
  test("opening inserts after the selected tab and selects the new tab", () => {
    let state = withTabs(3); // t1, t2, t3 (selected: t3)
    state = selectTab(state, { id: "t1" });
    state = openTab(state, {
      id: "t4",
      url: `${URL_BASE}/p4`,
      title: "Tab 4",
    });
    expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t4", "t2", "t3"]);
    expect(state.selectedId).toBe("t4");
  });

  test("opening can specify afterId and select=false", () => {
    let state = withTabs(2); // t1, t2 (selected: t2)
    state = openTab(
      state,
      { id: "t3", url: `${URL_BASE}/p3`, title: "Tab 3" },
      { afterId: "t1", select: false },
    );
    expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);
    expect(state.selectedId).toBe("t2");
  });

  test("closing the selected tab moves selection to the next tab, else the one before", () => {
    let state = withTabs(3); // t1, t2, t3
    state = selectTab(state, { id: "t2" });

    // Middle selected tab closes -> next tab (t3)
    const r1 = closeTab(state, "t2");
    expect(r1.closed?.id).toBe("t2");
    expect(r1.state.tabs.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(r1.state.selectedId).toBe("t3");

    // Last selected tab closes -> previous tab (t1)
    const r2 = closeTab(r1.state, "t3");
    expect(r2.state.tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(r2.state.selectedId).toBe("t1");

    // Only remaining tab closes -> null
    const r3 = closeTab(r2.state, "t1");
    expect(r3.state.tabs).toEqual([]);
    expect(r3.state.selectedId).toBeNull();
  });

  test("closing a non-selected tab keeps the current selection", () => {
    let state = withTabs(3); // t1, t2, t3 (selected: t3)
    state = selectTab(state, { id: "t2" });
    const res = closeTab(state, "t1");
    expect(res.state.tabs.map((t) => t.id)).toEqual(["t2", "t3"]);
    expect(res.state.selectedId).toBe("t2");
  });

  test("selectTab wraps round the strip for positive and negative steps", () => {
    let state = withTabs(3); // t1, t2, t3 (selected: t3)
    state = selectTab(state, { step: 1 });
    expect(state.selectedId).toBe("t1");
    state = selectTab(state, { step: -1 });
    expect(state.selectedId).toBe("t3");
    state = selectTab(state, { step: -2 });
    expect(state.selectedId).toBe("t1");
    state = selectTab(state, { step: 5 });
    expect(state.selectedId).toBe("t3");
  });

  test("selectTab ignores unknown IDs and non-integer steps", () => {
    const state = withTabs(2);
    expect(selectTab(state, { id: "missing" })).toBe(state);
    expect(selectTab(state, { step: 0 })).toBe(state);
    expect(selectTab(state, { step: 1.5 })).toBe(state);
  });

  test("moveTab stops at either end without wrapping", () => {
    let state = withTabs(3); // t1, t2, t3 (selected: t3)
    state = moveTab(state, 1);
    expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);

    state = moveTab(state, -1);
    expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t3", "t2"]);

    state = moveTab(state, -5);
    expect(state.tabs.map((t) => t.id)).toEqual(["t3", "t1", "t2"]);

    state = moveTabTo(state, "t3", 99);
    expect(state.tabs.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  test("reopen stack keeps at most 10 closed tabs and reopens newest next to selected", () => {
    let state = withTabs(MAX_REOPEN + 3);
    for (let i = 1; i <= MAX_REOPEN + 2; i++) {
      state = closeTab(state, `t${i}`, [["k", `v${i}`]]).state;
    }
    expect(state.tabs.map((t) => t.id)).toEqual([`t${MAX_REOPEN + 3}`]);
    expect(state.reopen.length).toBe(MAX_REOPEN);
    expect(state.reopen[0]?.title).toBe("Tab 3");
    expect(state.reopen[MAX_REOPEN - 1]?.title).toBe(`Tab ${MAX_REOPEN + 2}`);

    const r = reopenTab(state, "reopened-1");
    expect(r.reopened?.id).toBe("reopened-1");
    expect(r.reopened?.title).toBe(`Tab ${MAX_REOPEN + 2}`);
    expect(r.reopened?.seed).toEqual([["k", `v${MAX_REOPEN + 2}`]]);
    expect(r.reopened?.loaded).toBe(false);
    expect(r.state.tabs.map((t) => t.id)).toEqual([
      `t${MAX_REOPEN + 3}`,
      "reopened-1",
    ]);
    expect(r.state.selectedId).toBe("reopened-1");
    expect(r.state.reopen.length).toBe(MAX_REOPEN - 1);
  });

  test("closeOtherTabs closes all tabs except keepId and pushes them onto reopen", () => {
    const state = withTabs(3);
    const res = closeOtherTabs(state, "t2", (id) => [["tab", id]]);
    expect(res.closed.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(res.state.tabs.map((t) => t.id)).toEqual(["t2"]);
    expect(res.state.selectedId).toBe("t2");
    expect(res.state.reopen.map((r) => r.title)).toEqual(["Tab 1", "Tab 3"]);
    expect(res.state.reopen[1]?.storage).toEqual([["tab", "t3"]]);
  });

  test("closeTabs closes only the named IDs and leaves newer tabs intact", () => {
    const state = withTabs(4); // t1, t2, t3, t4
    const res = closeTabs(
      state,
      new Set(["t1", "t3"]),
      (id) => [["tab", id]],
      "t2",
    );
    expect(res.closed.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(res.state.tabs.map((t) => t.id)).toEqual(["t2", "t4"]);
    expect(res.state.selectedId).toBe("t2");
  });

  test("updateTab, selectedTab, and tabList reflect plain tab data", () => {
    let state = withTabs(2);
    state = updateTab(state, "t1", {
      title: "Custom",
      marks: { unread: 2, blocked: 1, working: 0 },
      loaded: true,
    });
    expect(selectedTab(state)?.id).toBe("t2");
    expect(tabList(state)).toEqual([
      { id: "t1", title: "Custom", selected: false },
      { id: "t2", title: "Tab 2", selected: true },
    ]);
    expect(state.tabs[0]?.marks).toEqual({ unread: 2, blocked: 1, working: 0 });
  });
});
