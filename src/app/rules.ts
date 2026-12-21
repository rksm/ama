// Pure rules shared by the app's bootstrap and logic: URL checks, sender
// checks, permissions, offline-tab keys, CLI arguments, SSE parsing, and the
// names of copied files.
// Kept free of Electron imports so `bun test` runs them directly.

import {
  type AppCode,
  type AppSettings,
  DEFAULT_BACKEND,
  type SavedStorage,
  VISIT_PARAM,
} from "../shared/app.ts";

/** Whether `raw` is a dashboard page URL: same origin as `backend` and not `/api/`. */
export function isDashboardUrl(raw: string, backend: URL): boolean {
  const url = URL.parse(raw);
  if (!url) return false;
  if (url.origin !== backend.origin) return false;
  return url.pathname !== "/api" && !url.pathname.startsWith("/api/");
}

/** Whether `raw` is a web address (`http:` or `https:`) safe to hand to the external browser. */
export function isExternalWebUrl(raw: string): boolean {
  const url = URL.parse(raw);
  return url?.protocol === "http:" || url?.protocol === "https:";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Whether `raw` is a trusted backend address (BRIEF.org,
 * "Security of the desktop app"): HTTPS, or plain HTTP on the loopback
 * interface only.
 */
export function isTrustedBackendUrl(raw: string): boolean {
  const url = URL.parse(raw);
  if (!url) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return false;
}

/**
 * Resolves an optional tab address (a path like `/closed` or a full URL)
 * against `backend`. Returns null if it is not a dashboard page URL.
 */
export function resolveDashboardAddress(
  address: string | undefined,
  backend: URL,
): string | null {
  const target = address ? URL.parse(address, backend) : new URL("/", backend);
  if (!target) return null;
  return isDashboardUrl(target.href, backend) ? target.href : null;
}

/**
 * Whether `permission` is granted in Electron's permission check/request
 * handlers (BRIEF.org, "Links, navigation, permissions, and Chrome features"): only
 * `clipboard-read` and `clipboard-sanitized-write` for the backend's top frame.
 */
export function isAllowedPermission(
  permission: string,
  isMainFrame: boolean,
  urlOrOrigin: string | undefined,
  backend: URL,
): boolean {
  if (!isMainFrame) return false;
  if (
    permission !== "clipboard-read" &&
    permission !== "clipboard-sanitized-write"
  ) {
    return false;
  }
  if (!urlOrOrigin) return false;
  const parsed = URL.parse(urlOrOrigin);
  return parsed !== null && parsed.origin === backend.origin;
}

/** Sender metadata checked before honoring a bridge IPC call from a tab. */
export interface TabSenderCheck {
  tabId: string | undefined;
  isMainFrame: boolean;
  frameUrl: string | undefined;
  backend: URL;
}

/**
 * Returns the sender's tab ID when the IPC call came from a known tab view's
 * top frame showing a page of the backend, else null.
 */
export function checkTabSender(sender: TabSenderCheck): string | null {
  if (!sender.tabId) return null;
  if (!sender.isMainFrame) return null;
  if (!sender.frameUrl) return null;
  if (!isDashboardUrl(sender.frameUrl, sender.backend)) return null;
  return sender.tabId;
}

/**
 * Whether an IPC call came from the strip view's top frame.
 */
export function checkStripSender(
  isStripWebContents: boolean,
  isMainFrame: boolean,
): boolean {
  return isStripWebContents && isMainFrame;
}

/** Minimal keyboard input shape matching Electron's `before-input-event` `Input`. */
export interface OfflineKeyInput {
  type: string;
  key: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

export type OfflineKeyAction =
  | { type: "select-tab"; step: number }
  | { type: "new-tab" }
  | { type: "reload" };

/**
 * Keys the app handles itself while a tab shows no page of the dashboard
 * (BRIEF.org, "App keys"): C-TAB, C-S-TAB, C-PgUp, C-PgDn, C-T, C-r, and F5.
 */
export function matchOfflineKey(
  input: OfflineKeyInput,
): OfflineKeyAction | null {
  if (input.type !== "keyDown") return null;
  const noAltMeta = !input.alt && !input.meta;
  if (!noAltMeta) return null;

  if (!input.control && !input.shift && input.key === "F5") {
    return { type: "reload" };
  }
  if (!input.control) return null;

  if (input.key === "Tab") {
    return { type: "select-tab", step: input.shift ? -1 : 1 };
  }
  if (!input.shift && input.key === "PageDown") {
    return { type: "select-tab", step: 1 };
  }
  if (!input.shift && input.key === "PageUp") {
    return { type: "select-tab", step: -1 };
  }
  if (input.shift && input.key.toLowerCase() === "t") {
    return { type: "new-tab" };
  }
  if (!input.shift && input.key.toLowerCase() === "r") {
    return { type: "reload" };
  }
  return null;
}

/** The URL without the mark of `ama open` (VISIT_PARAM), or null for a URL without the mark. */
export function visitOf(raw: string): string | null {
  const url = URL.parse(raw);
  if (!url?.searchParams.has(VISIT_PARAM)) return null;
  url.searchParams.delete(VISIT_PARAM);
  return url.href;
}

/**
 * The name of the file that `copy-markdown-file` writes, which Slack shows as
 * the file's title: the text's first Markdown heading, or else its first line,
 * with only letters, digits, spaces, and `_.-`, cut to at most 60 characters
 * at a space, and "text" when nothing is left.
 */
export function markdownFileName(text: string): string {
  const lines = text.split("\n").filter((line) => line.trim());
  const line = lines.find((l) => /^#{1,6}\s/.test(l)) ?? lines[0] ?? "";
  const words = line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}_.-]+/gu, " ")
    .replace(/^[\s.-]+|[\s.]+$/g, "");
  const name =
    words.length > 60 ? words.slice(0, 60).replace(/\s+\S*$/, "") : words;
  return `${name || "text"}.md`;
}

/** Extracts HTTP(S) URLs from Electron's process.argv (skipping flags and app path). */
export function parseCliUrls(
  argv: readonly string[],
  startIndex = 1,
): string[] {
  const urls: string[] = [];
  let afterDoubleDash = false;
  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) continue;
    if (isExternalWebUrl(arg)) {
      urls.push(new URL(arg).href);
    }
  }
  return urls;
}

/** Parses `ama app --settings` JSON, falling back to defaults on invalid input. */
export function parseSettings(raw: string): AppSettings {
  const defaults: AppSettings = { url: null, spellcheck: ["en-US", "de-DE"] };
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object") return defaults;
    const obj = data as Record<string, unknown>;
    const url =
      typeof obj.url === "string" && isTrustedBackendUrl(obj.url)
        ? obj.url
        : null;
    const spellcheck = Array.isArray(obj.spellcheck)
      ? obj.spellcheck.filter((s): s is string => typeof s === "string")
      : defaults.spellcheck;
    return { url, spellcheck };
  } catch {
    return defaults;
  }
}

/** Resolves the backend origin from CLI URLs, settings, and DEFAULT_BACKEND. */
export function resolveBackend(
  cliUrls: readonly string[],
  settings: AppSettings,
): URL {
  const candidate = cliUrls.find(isTrustedBackendUrl) ?? settings.url;
  const raw =
    candidate && isTrustedBackendUrl(candidate) ? candidate : DEFAULT_BACKEND;
  return new URL(new URL(raw).origin);
}

/** Validates a SHA-256 hex digest before using it as a cache filename. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Validates a `SavedStorage` array (`[string, string][]`). */
export function isSavedStorage(value: unknown): value is SavedStorage {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        typeof item[1] === "string",
    )
  );
}

/** Parses an `AppCode` payload from the SSE `code` event. */
export function parseAppCode(raw: string): AppCode | null {
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object") return null;
    const obj = data as Record<string, unknown>;
    if (!isSha256Hex(obj.hash)) return null;
    if (
      typeof obj.needs !== "number" ||
      !Number.isInteger(obj.needs) ||
      obj.needs < 1
    ) {
      return null;
    }
    return { hash: obj.hash, needs: obj.needs };
  } catch {
    return null;
  }
}

/** One parsed Server-Sent Event. */
export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent Events parser for Node's `fetch` body stream.
 * Calls `onEvent` for each dispatched event and `onRetry` for `retry:` lines.
 */
export class SseParser {
  private buffer = "";
  private event = "message";
  private data: string[] = [];

  constructor(
    private readonly onEvent: (ev: SseEvent) => void,
    private readonly onRetry?: (ms: number) => void,
  ) {}

  feed(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    if (line === "") {
      if (this.data.length > 0) {
        this.onEvent({ event: this.event, data: this.data.join("\n") });
      }
      this.event = "message";
      this.data = [];
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      this.event = value || "message";
    } else if (field === "data") {
      this.data.push(value);
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) {
        this.onRetry?.(Number.parseInt(value, 10));
      }
    }
  }
}
