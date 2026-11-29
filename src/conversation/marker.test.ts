import { expect, test } from "bun:test";
import { antigravityItems } from "./antigravity.ts";
import { claudeItems } from "./claude.ts";
import { codexItems } from "./codex.ts";
import type { Item } from "./entries.ts";
import {
  markerText,
  newMarkerId,
  PI_MARKER_TYPE,
  readMarker,
} from "./marker.ts";
import { piItems } from "./pi.ts";

const id = "hs-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10";
const from = { harness: "claude", model: "claude-opus-5-5" };
const to = { harness: "codex", model: "gpt-6.2-sol" };
const text = markerText(id, from, to);
const time = "2026-11-25T10:00:00.000Z";
const divider: Item = {
  kind: "divider",
  label: "Switched from Claude Code · claude-opus-5-5 to Codex · gpt-6.2-sol",
  text: readMarker(text)?.note ?? "",
  time,
};

test("a marker's text reads back, and other texts are no marker", () => {
  expect(newMarkerId()).toMatch(/^hs-[0-9a-f-]{36}$/);
  expect(text.split("\n", 1)[0]).toBe(
    `<harness-switch id="${id}" from="claude claude-opus-5-5" to="codex gpt-6.2-sol">`,
  );
  const marker = readMarker(text);
  expect(marker).toMatchObject({ id, from, to });
  expect(marker?.note).toContain("Claude Code with the model claude-opus-5-5");
  expect(marker?.note).toContain("those of the earlier programs");
  const noModel = { harness: "pi", model: null };
  expect(readMarker(markerText(id, noModel, to))?.from).toEqual(noModel);
  expect(readMarker(`${text}\nmore`)).toBeNull();
  expect(readMarker(text.replace(id, "hs-1"))).toBeNull();
  expect(readMarker(text.replace(id, `hs-${"-".repeat(36)}`))).toBeNull();
  expect(readMarker("<harness-switch>")).toBeNull();
});

test("each parser makes a divider of its marker line, and nothing else", () => {
  const claude = {
    type: "user",
    uuid: "u1",
    parentUuid: "u0",
    isMeta: true,
    timestamp: time,
    message: { role: "user", content: [{ type: "text", text }] },
  };
  expect(claudeItems(claude, undefined)).toEqual([divider]);
  const codex = {
    timestamp: time,
    ordinal: 17,
    type: "response_item",
    payload: {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text }],
    },
  };
  expect(codexItems(codex, undefined)).toEqual([divider]);
  const pi = {
    type: "custom_message",
    id: "e3",
    parentId: "e2",
    timestamp: time,
    customType: PI_MARKER_TYPE,
    content: text,
    display: false,
  };
  expect(piItems(pi, undefined)).toEqual([divider]);
  const agy = {
    step_index: 5,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: time,
    content: text,
  };
  expect(antigravityItems(agy, undefined)).toEqual([divider]);
  const codexEvent = {
    timestamp: time,
    type: "event_msg",
    payload: { type: "user_message", message: text },
  };
  expect(codexItems(codexEvent, undefined)).toEqual([divider]);
  // Codex's externalAgentConfig/import sentinel produces no reply entry.
  expect(
    codexItems(
      {
        timestamp: time,
        type: "event_msg",
        payload: {
          type: "agent_message",
          message: "<EXTERNAL SESSION IMPORTED>",
        },
      },
      undefined,
    ),
  ).toEqual([]);
});

test("lines of the same kinds without a marker stay as they were", () => {
  const other = "<system-reminder>Be brief.</system-reminder>";
  expect(
    claudeItems(
      {
        type: "user",
        isMeta: true,
        timestamp: time,
        message: { role: "user", content: other },
      },
      undefined,
    ),
  ).toEqual([{ kind: "context", label: "system-reminder", text: other, time }]);
  // A marker's text that is no meta line is a prompt, as typed.
  expect(
    claudeItems(
      {
        type: "user",
        timestamp: time,
        message: { role: "user", content: text },
      },
      undefined,
    )[0]?.kind,
  ).toBe("prompt");
  expect(
    codexItems(
      {
        timestamp: time,
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "You are Codex." }],
        },
      },
      undefined,
    ),
  ).toEqual([]);
  expect(
    piItems(
      {
        type: "custom_message",
        id: "e3",
        parentId: "e2",
        timestamp: time,
        customType: PI_MARKER_TYPE,
        content: "not a marker",
      },
      undefined,
    ),
  ).toEqual([
    { kind: "context", label: PI_MARKER_TYPE, text: "not a marker", time },
  ]);
});
