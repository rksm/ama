import { describe, expect, test } from "bun:test";
import {
  checkStripSender,
  checkTabSender,
  isAllowedPermission,
  isDashboardUrl,
  isExternalWebUrl,
  isSavedStorage,
  isSha256Hex,
  isTrustedBackendUrl,
  markdownFileName,
  matchOfflineKey,
  parseAppCode,
  parseCliUrls,
  parseSettings,
  resolveBackend,
  resolveDashboardAddress,
  SseParser,
  visitOf,
} from "./rules.ts";

const BACKEND = new URL("http://127.0.0.1:4781");

describe("URL and navigation rules", () => {
  test("isDashboardUrl accepts backend pages and rejects other origins and /api/", () => {
    expect(isDashboardUrl("http://127.0.0.1:4781/", BACKEND)).toBe(true);
    expect(
      isDashboardUrl("http://127.0.0.1:4781/agents/storm/abc", BACKEND),
    ).toBe(true);
    expect(isDashboardUrl("http://127.0.0.1:4781/closed", BACKEND)).toBe(true);
    expect(isDashboardUrl("http://127.0.0.1:4781/api", BACKEND)).toBe(false);
    expect(isDashboardUrl("http://127.0.0.1:4781/api/events", BACKEND)).toBe(
      false,
    );
    expect(isDashboardUrl("http://127.0.0.1:4782/", BACKEND)).toBe(false);
    expect(isDashboardUrl("https://example.com/", BACKEND)).toBe(false);
    expect(isDashboardUrl("data:text/html,hi", BACKEND)).toBe(false);
  });

  test("isExternalWebUrl allows only http and https", () => {
    expect(isExternalWebUrl("https://example.com/path")).toBe(true);
    expect(isExternalWebUrl("http://127.0.0.1:4781/api/agents")).toBe(true);
    expect(isExternalWebUrl("file:///etc/passwd")).toBe(false);
    expect(isExternalWebUrl("javascript:alert(1)")).toBe(false);
    expect(isExternalWebUrl("not a url")).toBe(false);
  });

  test("resolveDashboardAddress resolves relative paths and rejects external URLs", () => {
    expect(resolveDashboardAddress(undefined, BACKEND)).toBe(
      "http://127.0.0.1:4781/",
    );
    expect(resolveDashboardAddress("/closed", BACKEND)).toBe(
      "http://127.0.0.1:4781/closed",
    );
    expect(resolveDashboardAddress("/api/events", BACKEND)).toBeNull();
    expect(
      resolveDashboardAddress("https://evil.example/", BACKEND),
    ).toBeNull();
  });
});

describe("permission and sender checks", () => {
  test("grants clipboard-read and clipboard-sanitized-write only to backend top frame", () => {
    expect(
      isAllowedPermission(
        "clipboard-read",
        true,
        "http://127.0.0.1:4781/",
        BACKEND,
      ),
    ).toBe(true);
    expect(
      isAllowedPermission(
        "clipboard-sanitized-write",
        true,
        "http://127.0.0.1:4781",
        BACKEND,
      ),
    ).toBe(true);
    expect(
      isAllowedPermission(
        "clipboard-read",
        false,
        "http://127.0.0.1:4781/",
        BACKEND,
      ),
    ).toBe(false);
    expect(
      isAllowedPermission(
        "clipboard-read",
        true,
        "https://other.example/",
        BACKEND,
      ),
    ).toBe(false);
    expect(
      isAllowedPermission(
        "notifications",
        true,
        "http://127.0.0.1:4781/",
        BACKEND,
      ),
    ).toBe(false);
    expect(
      isAllowedPermission(
        "geolocation",
        true,
        "http://127.0.0.1:4781/",
        BACKEND,
      ),
    ).toBe(false);
  });

  test("checkTabSender requires a known tab, top frame, and dashboard URL", () => {
    expect(
      checkTabSender({
        tabId: "t1",
        isMainFrame: true,
        frameUrl: "http://127.0.0.1:4781/agents/storm/a",
        backend: BACKEND,
      }),
    ).toBe("t1");
    expect(
      checkTabSender({
        tabId: undefined,
        isMainFrame: true,
        frameUrl: "http://127.0.0.1:4781/",
        backend: BACKEND,
      }),
    ).toBeNull();
    expect(
      checkTabSender({
        tabId: "t1",
        isMainFrame: false,
        frameUrl: "http://127.0.0.1:4781/",
        backend: BACKEND,
      }),
    ).toBeNull();
    expect(
      checkTabSender({
        tabId: "t1",
        isMainFrame: true,
        frameUrl: "http://127.0.0.1:4781/api/artifacts/1",
        backend: BACKEND,
      }),
    ).toBeNull();
    expect(
      checkTabSender({
        tabId: "t1",
        isMainFrame: true,
        frameUrl: "data:text/html,offline",
        backend: BACKEND,
      }),
    ).toBeNull();
  });

  test("checkStripSender accepts only the strip view top frame", () => {
    expect(checkStripSender(true, true)).toBe(true);
    expect(checkStripSender(true, false)).toBe(false);
    expect(checkStripSender(false, true)).toBe(false);
  });
});

describe("offline tab keys", () => {
  const key = (
    key: string,
    mods: Partial<{
      control: boolean;
      shift: boolean;
      alt: boolean;
      meta: boolean;
    }> = {},
    type = "keyDown",
  ) =>
    matchOfflineKey({
      type,
      key,
      control: mods.control ?? false,
      shift: mods.shift ?? false,
      alt: mods.alt ?? false,
      meta: mods.meta ?? false,
    });

  test("matches C-TAB, C-S-TAB, C-PgUp, C-PgDn, C-T, C-r, and F5", () => {
    expect(key("Tab", { control: true })).toEqual({
      type: "select-tab",
      step: 1,
    });
    expect(key("Tab", { control: true, shift: true })).toEqual({
      type: "select-tab",
      step: -1,
    });
    expect(key("PageDown", { control: true })).toEqual({
      type: "select-tab",
      step: 1,
    });
    expect(key("PageUp", { control: true })).toEqual({
      type: "select-tab",
      step: -1,
    });
    expect(key("T", { control: true, shift: true })).toEqual({
      type: "new-tab",
    });
    expect(key("r", { control: true })).toEqual({ type: "reload" });
    expect(key("F5")).toEqual({ type: "reload" });
  });

  test("ignores keyUp and unrelated combinations", () => {
    expect(key("F5", {}, "keyUp")).toBeNull();
    expect(key("t", { control: true })).toBeNull();
    expect(key("r", { control: true, shift: true })).toBeNull();
    expect(key("Tab", { control: true, alt: true })).toBeNull();
  });
});

describe("CLI, settings, validation, and SSE parsing", () => {
  test("visitOf takes the mark of ama open off a URL, and keeps its query and hash", () => {
    expect(
      visitOf(
        "http://127.0.0.1:4791/closed/storm/quiet-otter-k7m2x?ama-visit=1#block=81234.0.mif3k2l9",
      ),
    ).toBe(
      "http://127.0.0.1:4791/closed/storm/quiet-otter-k7m2x#block=81234.0.mif3k2l9",
    );
    expect(
      visitOf(
        "http://127.0.0.1:4791/status/log/runner/storm/x?source=unit&ama-visit=1",
      ),
    ).toBe("http://127.0.0.1:4791/status/log/runner/storm/x?source=unit");
    expect(visitOf("http://127.0.0.1:4791/closed")).toBeNull();
    expect(visitOf("not-a-url")).toBeNull();
  });

  test("parseCliUrls skips flags and app path", () => {
    expect(
      parseCliUrls(
        [
          "electron",
          "/app/bootstrap.js",
          "--user-data-dir=/tmp/x",
          "http://127.0.0.1:4791/closed",
          "not-a-url",
          "https://storm.example.ts.net/",
        ],
        2,
      ),
    ).toEqual([
      "http://127.0.0.1:4791/closed",
      "https://storm.example.ts.net/",
    ]);
  });

  test("parseSettings and resolveBackend apply CLI > settings > default", () => {
    const settings = parseSettings(
      JSON.stringify({
        url: "https://storm.ts.net/foo",
        spellcheck: ["en-US"],
      }),
    );
    expect(settings).toEqual({
      url: "https://storm.ts.net/foo",
      spellcheck: ["en-US"],
    });
    expect(resolveBackend([], settings).href).toBe("https://storm.ts.net/");
    expect(
      resolveBackend(["http://127.0.0.1:4791/agents/a"], settings).href,
    ).toBe("http://127.0.0.1:4791/");
    expect(resolveBackend([], parseSettings("bad json")).href).toBe(
      "http://127.0.0.1:4781/",
    );
    // Plain HTTP off loopback is rejected as a backend.
    expect(isTrustedBackendUrl("http://127.0.0.1:4781")).toBe(true);
    expect(isTrustedBackendUrl("http://localhost:4781")).toBe(true);
    expect(isTrustedBackendUrl("http://[::1]:4781")).toBe(true);
    expect(isTrustedBackendUrl("https://storm.example.ts.net")).toBe(true);
    expect(isTrustedBackendUrl("http://192.168.1.2:4781")).toBe(false);
    expect(
      resolveBackend(["http://evil.example/"], parseSettings("")).href,
    ).toBe("http://127.0.0.1:4781/");
  });

  test("validates SHA-256 hex, AppCode, and SavedStorage", () => {
    const hash = "a".repeat(64);
    expect(isSha256Hex(hash)).toBe(true);
    expect(isSha256Hex("not-a-hash")).toBe(false);
    expect(parseAppCode(JSON.stringify({ hash, needs: 2 }))).toEqual({
      hash,
      needs: 2,
    });
    expect(
      parseAppCode(JSON.stringify({ hash: "../etc", needs: 1 })),
    ).toBeNull();
    expect(isSavedStorage([["a", "b"]])).toBe(true);
    expect(isSavedStorage([["a", 1]])).toBe(false);
  });

  test("SseParser handles split chunks, retry, comments, and multi-line data", () => {
    const events: { event: string; data: string }[] = [];
    const retries: number[] = [];
    const parser = new SseParser(
      (ev) => events.push(ev),
      (ms) => retries.push(ms),
    );
    parser.feed("retry: 300\r\n: keepalive\r\nevent: code\r\n");
    parser.feed('data: {"hash":"abc"}\r\n\r\nevent: eval\ndata: tok');
    parser.feed("en-1\ndata: line2\n\n");
    expect(retries).toEqual([300]);
    expect(events).toEqual([
      { event: "code", data: '{"hash":"abc"}' },
      { event: "eval", data: "token-1\nline2" },
    ]);
  });
});

describe("names of copied files", () => {
  test("markdownFileName takes the first heading, else the first line, as a plain name", () => {
    expect(markdownFileName("Intro text\n\n## Slack: tables & *paste*\n")).toBe(
      "Slack tables paste.md",
    );
    expect(
      markdownFileName("\n- See [the plan](https://x.y/plan) / notes.\n"),
    ).toBe("See the plan notes.md");
    expect(markdownFileName(`# ${"word ".repeat(20)}`)).toBe(
      `${"word ".repeat(12).trim()}.md`,
    );
    expect(markdownFileName("../.hidden")).toBe("hidden.md");
    expect(markdownFileName("```\n")).toBe("text.md");
  });
});
