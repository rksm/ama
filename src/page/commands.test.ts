import { describe, expect, test } from "bun:test";
import {
  buildMxEntries,
  commandSlug,
  commandSpec,
  type PageTableName,
  pageTableName,
  SECTION_ORDER,
} from "./commands.ts";
import {
  ARG_COMMANDS,
  CLOSED,
  CONVERSATION,
  LOG,
  NOTES,
  OLD_NOTES,
  OVERVIEW,
  QUOTA,
  SEARCH,
  STATS,
  STATUS,
  STATUS_LOG,
  type Table,
} from "./keys.ts";

const PAGE_TABLES: [PageTableName, Table][] = [
  ["overview", OVERVIEW],
  ["conversation", CONVERSATION],
  ["closed", CLOSED],
  ["stats", STATS],
  ["quota", QUOTA],
  ["search", SEARCH],
  ["notes", NOTES],
  ["old-notes", OLD_NOTES],
  ["status", STATUS],
  ["status-log", STATUS_LOG],
  ["log", LOG],
];

const ARG_SET = new Set<string>(ARG_COMMANDS);

describe("commands.ts", () => {
  test("every non-arg command of every page table has a canonical M-x spec", () => {
    const missing: string[] = [];
    for (const [page, table] of PAGE_TABLES) {
      expect(pageTableName(table)).toBe(page);
      for (const section of table) {
        for (const cmd of section.commands) {
          if (ARG_SET.has(cmd.name)) continue;
          const spec = commandSpec(cmd.name, page);
          if (!spec) missing.push(`${page}:${cmd.name}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("non-conversation pages deduplicate all-pins/pins and all-notes/list-notes with merged keys", () => {
    const entries = buildMxEntries({
      table: OVERVIEW,
      page: "overview",
      contexts: ["list", "everywhere"],
      run: (name) => name,
    });
    const pins = entries.filter((e) => e.label === "pin-list-all");
    expect(pins).toHaveLength(1);
    expect(pins[0]?.keys).toBe("C-x r l, C-x r L");

    const notes = entries.filter((e) => e.label === "note-list-all");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.keys).toBe("C-c n l, C-c n L");
  });

  test("conversation keeps pin-list vs pin-list-all and note-list vs note-list-all distinct", () => {
    const entries = buildMxEntries({
      table: CONVERSATION,
      page: "conversation",
      contexts: ["list", "everywhere"],
      run: (name) => name,
    });
    expect(entries.find((e) => e.label === "pin-list")?.doc).toBe(
      "List this conversation's pinned blocks",
    );
    expect(entries.find((e) => e.label === "pin-list-all")?.doc).toBe(
      "List all pinned blocks",
    );
    expect(entries.find((e) => e.label === "note-list")?.doc).toBe(
      "List this conversation's notes",
    );
    expect(entries.find((e) => e.label === "note-list-all")?.doc).toBe(
      "List all notes",
    );
  });

  test("old notes page deduplicates edit/note-in-editor and next-note/next-row", () => {
    const entries = buildMxEntries({
      table: OLD_NOTES,
      page: "old-notes",
      contexts: ["note", "list", "everywhere"],
      run: (name) => name,
    });
    expect(entries.filter((e) => e.label === "note-edit-file")).toHaveLength(1);
    expect(entries.filter((e) => e.label === "nav-next-row")).toHaveLength(1);
    expect(entries.filter((e) => e.label === "nav-previous-row")).toHaveLength(
      1,
    );
    expect(entries.find((e) => e.label === "edit-in-editor")).toBeUndefined();
    expect(entries.find((e) => e.label === "note-next")).toBeUndefined();
  });

  test("focus-local section floats to the top, and noisy sections stay at the bottom", () => {
    const sectionsOf = (
      table: Table,
      page: PageTableName,
      contexts: (
        | "list"
        | "everywhere"
        | "note"
        | "panel"
        | "merge"
        | "editor"
      )[],
    ) => {
      const entries = buildMxEntries({
        table,
        page,
        contexts,
        run: (name) => name,
        extra: [
          {
            label: "view-group-by-status",
            doc: "Group by status",
            section: "Settings & Quick Filters",
            run: "group-status",
          },
        ],
      });
      const seen: string[] = [];
      for (const e of entries) {
        if (e.section && seen[seen.length - 1] !== e.section)
          seen.push(e.section);
      }
      return seen;
    };

    const overviewSections = sectionsOf(OVERVIEW, "overview", [
      "list",
      "everywhere",
    ]);
    expect(overviewSections[0]).toBe("Agents");
    expect(overviewSections.slice(-3)).toEqual([
      "Settings & Quick Filters",
      "Multiple Cursors",
      "Text Editing",
    ]);

    expect(
      sectionsOf(CONVERSATION, "conversation", [
        "note",
        "list",
        "everywhere",
      ])[0],
    ).toBe("Notes");
    expect(
      sectionsOf(CONVERSATION, "conversation", ["panel", "everywhere"])[0],
    ).toBe("Prompt");
    expect(
      sectionsOf(CONVERSATION, "conversation", ["merge", "everywhere"])[0],
    ).toBe("Branching");
    expect(
      sectionsOf(CONVERSATION, "conversation", ["editor", "everywhere"])[0],
    ).toBe("Conversation");
  });

  test("custom tables without known commands stay flat and keep their labels", () => {
    const custom: Table = [
      {
        title: "Custom",
        context: "list",
        commands: [{ name: "count", label: "Count a run", keys: ["c"] }],
      },
    ];
    const entries = buildMxEntries({
      table: custom,
      contexts: ["list", "everywhere"],
      run: (name) => name,
    });
    expect(entries).toEqual([
      { label: "Count a run", keys: "c", run: "count" },
    ]);
  });

  test("commandSlug produces clean kebab-case suffixes", () => {
    expect(commandSlug("last 24 hours")).toBe("last-24-hours");
    expect(commandSlug("My Workspace (prod)")).toBe("my-workspace-prod");
    expect(commandSlug("   ")).toBe("item");
  });

  test("copy-quote wins on a conversation block and note-copy-quote wins inside a note", () => {
    const onBlock = buildMxEntries({
      table: CONVERSATION,
      page: "conversation",
      contexts: ["list", "everywhere"],
      run: (name) => name,
    }).map((e) => e.label);
    expect(onBlock.indexOf("copy-quote")).toBeLessThan(
      onBlock.indexOf("note-copy-quote"),
    );

    const inNote = buildMxEntries({
      table: CONVERSATION,
      page: "conversation",
      contexts: ["note", "list", "everywhere"],
      run: (name) => name,
    }).map((e) => e.label);
    expect(inNote.indexOf("note-copy-quote")).toBeLessThan(
      inNote.indexOf("copy-quote"),
    );
  });

  test("SECTION_ORDER has no duplicates", () => {
    expect(new Set(SECTION_ORDER).size).toBe(SECTION_ORDER.length);
  });
});
