import { describe, expect, test } from "bun:test";
import { parseOrg } from "../shared/org.ts";
import {
  headingNames,
  lineOf,
  linkPlace,
  movePlace,
  namedPlace,
  placeOfKey,
  rowKey,
} from "./notes-places.ts";

const ORG = parseOrg(`* Kiln
:PROPERTIES:
:ID:       kiln-a1
:END:
* Relay
* Relay
* Copy
:PROPERTIES:
:ID:       kiln-a1
:END:
`);

describe("the names of headings and the keys of rows", () => {
  test("a heading is named by its ID, or by its title, with a count for a name that comes again", () => {
    expect(headingNames(ORG)).toEqual([
      "id:kiln-a1",
      "*Relay",
      "*Relay::2",
      "id:kiln-a1::2",
    ]);
  });

  test("a row's key names its place, also with a heading's name that holds '::'", () => {
    for (const place of [
      { file: "a/b.org", heading: null },
      { file: "a/b.org", heading: "*Relay::2" },
      { file: "b.org", heading: "id:kiln-a1" },
    ])
      expect(placeOfKey(rowKey(place))).toEqual(place);
    expect(placeOfKey("d:a")).toBeNull();
  });

  test("a link's heading by its title takes the name of the heading, also when it has an ID", () => {
    expect(namedPlace({ file: "a.org", heading: "*Kiln" }, ORG)).toEqual({
      file: "a.org",
      heading: "id:kiln-a1",
    });
    expect(namedPlace({ file: "a.org", heading: "*Relay" }, ORG)).toBeNull();
    expect(namedPlace({ file: "a.org", heading: "*Gone" }, ORG)).toBeNull();
    expect(
      namedPlace({ file: "a.org", heading: "*Kiln" }, undefined),
    ).toBeNull();
  });
});

describe("the place that a link names in the notes folder", () => {
  const files = ["inbox.org", "projects/tide.org", "projects/old/kiln.org"];

  test("a heading of the same file", () => {
    expect(linkPlace("*Replay", "inbox.org", files)).toEqual({
      file: "inbox.org",
      heading: "*Replay",
    });
  });

  test("a file by its path from the link's file, with or without file: and a heading", () => {
    expect(linkPlace("file:projects/tide.org", "inbox.org", files)).toEqual({
      file: "projects/tide.org",
      heading: null,
    });
    expect(
      linkPlace("old/kiln.org::*Timer", "projects/tide.org", files),
    ).toEqual({
      file: "projects/old/kiln.org",
      heading: "*Timer",
    });
    expect(linkPlace("../inbox.org", "projects/tide.org", files)).toEqual({
      file: "inbox.org",
      heading: null,
    });
    expect(linkPlace("./tide.org", "projects/tide.org", files)).toEqual({
      file: "projects/tide.org",
      heading: null,
    });
  });

  test("no place for a file outside the folder's files, an absolute path, or another link", () => {
    for (const target of [
      "file:missing.org",
      "/etc/hosts",
      "~/org/inbox.org",
      "https://example.com",
      "elisp:(beep)",
      "../../inbox.org::*Kiln",
    ])
      expect(linkPlace(target, "inbox.org", files)).toBeNull();
  });
});

describe("a place in a file's text", () => {
  test("its line counts from 1", () => {
    expect(lineOf("a\nb\nc", 0)).toBe(1);
    expect(lineOf("a\nb\nc", 2)).toBe(2);
    expect(lineOf("a\nb\nc", 4)).toBe(3);
  });

  test("a place after a change moves by its length, before it stays, and in it goes to its start", () => {
    const old = "* A\ntext\n* B\nmore\n";
    const next = old.replace("* B", "* New\n* B");
    const moved = movePlace(old, next);
    expect(moved(old.indexOf("text"))).toBe(next.indexOf("text"));
    // The heading after an inserted heading keeps its line.
    expect(moved(old.indexOf("* B"))).toBe(next.indexOf("* B"));
    expect(moved(old.indexOf("more"))).toBe(next.indexOf("more"));
    const shorter = movePlace(old, old.replace("text\n", ""));
    expect(shorter(old.indexOf("text") + 2)).toBe(old.indexOf("text"));
  });
});
