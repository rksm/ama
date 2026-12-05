import { expect, test } from "bun:test";
import { antigravityItems } from "./antigravity.ts";
import { claudeItems } from "./claude.ts";
import { codexItems } from "./codex.ts";
import { type Entry, type Item, markMerged } from "./entries.ts";
import {
  branchStartPrefix,
  branchStartText,
  MERGE_ID,
  type MergeMarker,
  markerDivider,
  markerText,
  mergeEndText,
  mergeMarkerText,
  newMarkerId,
  newMergeId,
  PI_MARKER_TYPE,
  PI_MERGE_TYPE,
  promptBranch,
  promptMerge,
  readBranchStart,
  readMarker,
  readMergeEnd,
  readMergeMarker,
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

const merge: MergeMarker = {
  id: "bm-0b8f6a3e-2d7c-4c1e-9a55-3f1e7d2b9c10",
  way: "turns",
  source: {
    agent: "quiet-otter-k7m2x",
    name: 'the "fast" try',
    harness: "codex",
    model: "gpt-6-luna",
  },
  upto: 4096,
};

test("a merge's markers read back, as dividers and from a prompt", () => {
  expect(newMergeId()).toMatch(MERGE_ID);
  const text = mergeMarkerText(merge);
  const named = { ...merge.source, name: "the 'fast' try" };
  expect(readMergeMarker(text)).toEqual({
    marker: { ...merge, source: named },
    body: "",
  });
  expect(text).toContain("You did not write the assistant turns");
  expect(markerDivider(text, time)).toEqual({
    kind: "divider",
    label: "Merged from the 'fast' try",
    text: "",
    time,
    merge: { ...merge, source: named, as: "history" },
  });
  expect(markerDivider(mergeEndText(merge.id, "x"), time)).toEqual({
    kind: "divider",
    label: "End of the merge from x",
    text: "",
    time,
    mergeEnd: merge.id,
  });
  const noModel: MergeMarker = {
    ...merge,
    way: "message",
    source: { ...merge.source, name: "b", model: null },
  };
  const prompt = `${mergeMarkerText(noModel)}\n\nWe found the leak.`;
  expect(
    promptMerge({
      kind: "prompt",
      text: prompt,
      absorbed: true,
      images: [],
      time,
      id: "p1",
    }),
  ).toEqual({
    kind: "divider",
    label: "Merged from b",
    text: "We found the leak.",
    time,
    merge: { ...noModel, as: "prompt" },
    // A fork's cut names it as the prompt's, and a steer goes on with its turn.
    id: "p1",
    absorbed: true,
  });
  // The opening marker alone is no prompt's merge, and other texts are no marker.
  expect(markerDivider(prompt, time)).toBeNull();
  // Only a merge of turns opens a merge as history.
  expect(markerDivider(mergeMarkerText(noModel), time)).toBeNull();
  expect(readMergeMarker(text.replace(merge.id, "bm-1"))).toBeNull();
  expect(readMergeEnd(`<branch-merge-end id="bm-1" name="x"/>`)).toBeNull();
  expect(readMergeMarker("<branch-merge>")).toBeNull();
});

test("each parser reads a merge's markers in the lines that the merge writes", () => {
  const open = mergeMarkerText(merge);
  const end = mergeEndText(merge.id, "x");
  const claude = (content: string) =>
    claudeItems(
      {
        type: "user",
        uuid: "u1",
        timestamp: time,
        message: { role: "user", content },
      },
      undefined,
    );
  const pi = (content: string) =>
    piItems(
      {
        type: "custom_message",
        id: "e3",
        parentId: "e2",
        timestamp: time,
        customType: PI_MERGE_TYPE,
        content,
        display: false,
      },
      undefined,
    );
  const codex = (text: string) =>
    codexItems(
      {
        timestamp: time,
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text }],
        },
      },
      undefined,
    );
  for (const parse of [claude, pi, codex]) {
    expect(parse(open)).toEqual([markerDivider(open, time) as Item]);
    expect(parse(end)).toEqual([markerDivider(end, time) as Item]);
  }
});

test("markMerged marks the entries of a merge of turns as history", () => {
  const at = (n: number, item: Item): Entry =>
    ({ ...item, at: n, n: 0 }) as Entry;
  const reply = (n: number) =>
    at(n, { kind: "reply", text: `r${n}`, final: true, time });
  const open = at(1, markerDivider(mergeMarkerText(merge), time) as Item);
  const end = at(4, markerDivider(mergeEndText(merge.id, "x"), time) as Item);
  const marks = (entries: Entry[]) => markMerged(entries).map((e) => e.merged);
  const id = merge.id;
  expect(marks([reply(0), open, reply(2), reply(3), end, reply(5)])).toEqual([
    undefined,
    undefined,
    id,
    id,
    undefined,
    undefined,
  ]);
  // A page that starts inside the span.
  expect(marks([reply(3), end, reply(5)])).toEqual([id, undefined, undefined]);
  // A merge without its end marks nothing.
  expect(marks([open, reply(2)])).toEqual([undefined, undefined]);
});

test("a branch's first prompt reads as it was typed, also before a merge's marker", () => {
  const start = branchStartText({
    agent: "fix-b2",
    name: 'the "fast" > try',
    parent: "relay-a1",
    parentName: "relay",
    turns: 3,
    folder: "/tmp/relay",
  });
  expect(start).toStartWith(
    `<branch-start agent="fix-b2" name="the 'fast' > try" parent="relay-a1" parent-name="relay">\n`,
  );
  expect(start).toContain('a copy of the conversation of the agent "relay"');
  expect(start).toContain("up to the end of its turn 3.");
  expect(start).toContain("/tmp/relay");
  const prompt = (text: string): Extract<Item, { kind: "prompt" }> => ({
    kind: "prompt",
    text,
    time,
    absorbed: false,
    images: [],
  });
  expect(promptBranch(prompt(`${start}\n\nFix it.\n\nNow.`))).toEqual({
    ...prompt("Fix it.\n\nNow."),
    branchStart: start,
  });
  expect(branchStartPrefix(start)).toBe(`${start}\n\n`);
  expect(readBranchStart(start)).toMatchObject({ parentName: "relay" });
  expect(readBranchStart(start)?.note).toStartWith(
    "You are a new agent from here on",
  );
  expect(readBranchStart("<branch-start>")).toBeNull();
  // Any other item stays as it is.
  const plain = prompt("Tell me about <branch-start agent=");
  expect(promptBranch(plain)).toBe(plain);
  const reply: Item = { kind: "reply", text: start, time, final: true };
  expect(promptBranch(reply)).toBe(reply);
  // A merge as the branch's first prompt is still the merge's divider.
  const merged = `${mergeMarkerText({ ...merge, way: "message" })}\n\nWhat it found.`;
  expect(
    promptMerge(promptBranch(prompt(`${start}\n\n${merged}`))),
  ).toMatchObject({ kind: "divider", text: "What it found." });
});
