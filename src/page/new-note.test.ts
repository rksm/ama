import { describe, expect, test } from "bun:test";
import { parseOrg } from "../shared/org.ts";
import { draftText, newNoteOf, orgQuote } from "./new-note.ts";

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
