import { describe, expect, test } from "bun:test";
import { parseOrg } from "../shared/org.ts";
import { draftText, newNoteOf, orgQuote, pinNoteText } from "./new-note.ts";

describe("orgQuote", () => {
  test("puts the text into a quote block", () => {
    expect(orgQuote("The relay waits.\nThen it sends.\n")).toBe(
      "#+begin_quote\nThe relay waits.\nThen it sends.\n#+end_quote",
    );
  });

  test("a line of stars and a space gets one space in front, so it is no heading (O12)", () => {
    const quote = orgQuote("* Kiln\n** Shelf two\n*bold* and **x\n***");
    expect(quote).toBe(
      "#+begin_quote\n * Kiln\n ** Shelf two\n*bold* and **x\n***\n#+end_quote",
    );
    expect(parseOrg(`* Note\n${quote}\n`).headings).toHaveLength(1);
  });
});

describe("newNoteOf", () => {
  const quote = orgQuote("The kiln cools for a day.");

  test("the first line of Robert's own text is the title, and the quote goes under it", () => {
    expect(newNoteOf(`Cooling time\n${quote}\nCheck the shelf.`)).toEqual({
      title: "Cooling time",
      text: `${quote}\n\nCheck the shelf.`,
    });
  });

  test("own text after the quote gives the title too, and the rest follows the quote", () => {
    expect(
      newNoteOf(
        `${draftText(quote)}Cooling time\n\nOne day.\n  - and a list\n`,
      ),
    ).toEqual({
      title: "Cooling time",
      text: `${quote}\n\nOne day.\n  - and a list`,
    });
  });

  test("a draft of nothing but the quote takes the quote's first words", () => {
    expect(newNoteOf(draftText(quote))).toEqual({
      title: "The kiln cools for a day.",
      text: quote,
    });
    const long = orgQuote("one two three four five six seven eight nine ten");
    expect(newNoteOf(long)?.title).toBe(
      "one two three four five six seven eight …",
    );
  });

  test("a draft without a quote is all Robert's own text", () => {
    expect(newNoteOf("\n  Water the beds  \nAt dawn.")).toEqual({
      title: "Water the beds",
      text: "At dawn.",
    });
  });

  test("a draft without text makes no note", () => {
    expect(newNoteOf("")).toBeNull();
    expect(newNoteOf(" \n\n")).toBeNull();
    expect(newNoteOf(draftText(orgQuote("")))).toBeNull();
  });
});

describe("pinNoteText", () => {
  test("a reply goes into a Markdown source block, with org's comma before a star or #+ at a line's start", () => {
    const text = pinNoteText({
      kind: "entry",
      key: "1 0",
      entry: {
        at: 1,
        n: 0,
        time: null,
        kind: "reply",
        text: "# Plan\n* one\n  #+begin\n,* kept\n- [ ] two\n\n",
        final: true,
      },
    });
    expect(text).toBe(
      "#+begin_src markdown\n# Plan\n,* one\n  ,#+begin\n,,* kept\n- [ ] two\n#+end_src",
    );
    // The block stays one note, without headings of its own.
    expect(parseOrg(`* Note\n${text}\n`).headings).toHaveLength(1);
  });

  test("a tool call and its result go into an example block, as w w copies them", () => {
    const at = { n: 0, time: null };
    expect(
      pinNoteText({
        kind: "call",
        key: "2 0",
        id: "c1",
        call: {
          ...at,
          at: 2,
          kind: "call",
          id: "c1",
          tool: "Bash",
          title: "ls",
          input: "ls",
        },
        result: {
          ...at,
          at: 3,
          kind: "result",
          id: "c1",
          output: "a.txt",
          error: false,
          diff: null,
          images: [],
        },
      }),
    ).toBe("#+begin_example\nBash: ls\n\na.txt\n#+end_example");
  });
});
