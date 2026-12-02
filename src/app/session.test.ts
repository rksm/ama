import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESTORED_KEY } from "../shared/app.ts";
import {
  buildSavedSession,
  parseSession,
  readSessionSync,
  restoreSessionState,
  SESSION_VERSION,
  sessionFilePath,
  stripRestoredFlag,
  withRestoredFlag,
  writeSession,
} from "./session.ts";
import { closeTab, emptyTabsState, openTab } from "./tabs.ts";

const BACKEND = new URL("http://127.0.0.1:4781");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ama-session-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("session persistence", () => {
  test("sessionFilePath isolates backends by encoded origin", () => {
    const a = sessionFilePath("/data", new URL("http://127.0.0.1:4781"));
    const b = sessionFilePath("/data", new URL("http://127.0.0.1:4782"));
    const c = sessionFilePath("/data", new URL("https://storm.example.ts.net"));
    expect(a).toBe("/data/sessions/http%3A%2F%2F127.0.0.1%3A4781.json");
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  test("withRestoredFlag and stripRestoredFlag avoid duplicate keys", () => {
    const seeded = withRestoredFlag([
      ["k", "v"],
      [RESTORED_KEY, "old"],
    ]);
    expect(seeded).toEqual([
      ["k", "v"],
      [RESTORED_KEY, "1"],
    ]);
    expect(stripRestoredFlag(seeded)).toEqual([["k", "v"]]);
    expect(withRestoredFlag(null)).toEqual([[RESTORED_KEY, "1"]]);
    expect(stripRestoredFlag(null)).toBeNull();
  });

  test("parseSession validates version, dashboard URLs, selection, storage, and reopen cap", () => {
    expect(parseSession("not json", BACKEND)).toBeNull();
    expect(
      parseSession(JSON.stringify({ version: 99, tabs: [] }), BACKEND),
    ).toBeNull();
    expect(
      parseSession(
        JSON.stringify({
          version: SESSION_VERSION,
          tabs: [
            { url: "https://other.example/", title: "Bad", storage: null },
          ],
          selected: 0,
          reopen: [],
        }),
        BACKEND,
      ),
    ).toBeNull();

    const parsed = parseSession(
      JSON.stringify({
        version: SESSION_VERSION,
        tabs: [
          { url: "https://other.example/", title: "Skipped", storage: null },
          {
            url: "http://127.0.0.1:4781/",
            title: "Home",
            storage: [
              ["ama-layout", "{}"],
              [RESTORED_KEY, "1"],
            ],
          },
          {
            url: "http://127.0.0.1:4781/closed",
            title: "Closed",
            storage: "bad",
          },
        ],
        selected: 2,
        reopen: [
          {
            url: "http://127.0.0.1:4781/api/events",
            title: "Bad",
            storage: null,
          },
          {
            url: "http://127.0.0.1:4781/agents/storm/a",
            title: "Agent A",
            storage: [["x", "1"]],
          },
        ],
      }),
      BACKEND,
    );
    expect(parsed).toEqual({
      version: SESSION_VERSION,
      tabs: [
        {
          url: "http://127.0.0.1:4781/",
          title: "Home",
          storage: [["ama-layout", "{}"]],
        },
        {
          url: "http://127.0.0.1:4781/closed",
          title: "Closed",
          storage: null,
        },
      ],
      selected: 1,
      reopen: [
        {
          url: "http://127.0.0.1:4781/agents/storm/a",
          title: "Agent A",
          storage: [["x", "1"]],
        },
      ],
    });
  });

  test("writeSession writes atomically and round-trips through readSessionSync and restoreSessionState", async () => {
    const dir = tempDir();
    const file = sessionFilePath(dir, BACKEND);

    let state = emptyTabsState();
    state = openTab(state, {
      id: "t1",
      url: "http://127.0.0.1:4781/",
      title: "Overview",
      loaded: true,
    });
    state = openTab(state, {
      id: "t2",
      url: "http://127.0.0.1:4781/closed",
      title: "Recently closed",
      loaded: false,
      lastStorage: [["saved", "lazy"]],
    });
    state = openTab(state, {
      id: "t3",
      url: "http://127.0.0.1:4781/agents/storm/a",
      title: "Agent A",
      loaded: true,
    });
    state = closeTab(state, "t3", [["closed-key", "val"]]).state;

    const saved = buildSavedSession(
      state,
      (tab) => (tab.id === "t1" ? [["live", "yes"]] : tab.lastStorage),
      BACKEND,
    );
    expect(saved).not.toBeNull();
    if (!saved) throw new Error("expected saved session");

    await writeSession(file, saved);
    // No leftover temp files in sessions directory.
    expect(readdirSync(join(dir, "sessions"))).toEqual([
      "http%3A%2F%2F127.0.0.1%3A4781.json",
    ]);

    const readBack = readSessionSync(file, BACKEND);
    expect(readBack).toEqual(saved);
    if (!readBack) throw new Error("expected readBack");

    let n = 0;
    const restored = restoreSessionState(readBack, () => `r${++n}`);
    expect(restored.tabs.map((t) => [t.id, t.title, t.loaded])).toEqual([
      ["r1", "Overview", false],
      ["r2", "Recently closed", false],
    ]);
    expect(restored.selectedId).toBe("r2");
    expect(restored.tabs[0]?.seed).toEqual([
      ["live", "yes"],
      [RESTORED_KEY, "1"],
    ]);
    expect(restored.tabs[0]?.lastStorage).toEqual([["live", "yes"]]);
    expect(restored.tabs[1]?.seed).toEqual([
      ["saved", "lazy"],
      [RESTORED_KEY, "1"],
    ]);
    expect(restored.tabs[1]?.lastStorage).toEqual([["saved", "lazy"]]);
    expect(restored.reopen).toEqual([
      {
        url: "http://127.0.0.1:4781/agents/storm/a",
        title: "Agent A",
        storage: [["closed-key", "val"]],
      },
    ]);
  });

  test("readSessionSync returns null when file is missing or corrupted", () => {
    const dir = tempDir();
    expect(readSessionSync(join(dir, "missing.json"), BACKEND)).toBeNull();
    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{not valid json");
    expect(readSessionSync(corrupt, BACKEND)).toBeNull();
  });

  test("parseSession selects next surviving tab (else last) when the saved selected tab is dropped", () => {
    const parsed = parseSession(
      JSON.stringify({
        version: SESSION_VERSION,
        tabs: [
          { url: "http://127.0.0.1:4781/", title: "First", storage: null },
          { url: "https://other.example/1", title: "Dropped1", storage: null },
          { url: "https://other.example/2", title: "Dropped2", storage: null },
          { url: "http://127.0.0.1:4781/closed", title: "Next", storage: null },
        ],
        selected: 1,
        reopen: [],
      }),
      BACKEND,
    );
    expect(parsed?.tabs.map((t) => t.title)).toEqual(["First", "Next"]);
    expect(parsed?.selected).toBe(1);
  });
});
