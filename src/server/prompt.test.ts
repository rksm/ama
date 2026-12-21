import { expect, test } from "bun:test";
import { fileName, promptParts, readPrompt } from "./prompt.ts";

/** A 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const dataUrl = (bytes: Buffer, type = "image/png") =>
  `data:${type};base64,${bytes.toString("base64")}`;
/** Bytes of the size that start as a PNG. */
const pngOfSize = (size: number) =>
  Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(size - 8)]);

test("a prompt's parts: text cut at the placeholders of its images, with a space next to each image", () => {
  expect(promptParts("a[Image #1]b [Image #2]", 2, [])).toEqual([
    { text: "a " },
    { image: 0 },
    { text: " b " },
    { image: 1 },
  ]);
  // A placeholder of no image is text, and text of only spaces goes.
  expect(promptParts("[Image #1] [Image #3] x", 1, [])).toEqual([
    { image: 0 },
    { text: " [Image #3] x" },
  ]);
  expect(promptParts("[Image #1] [Image #1]", 1, [])).toEqual([
    { image: 0 },
    { image: 0 },
  ]);
  expect(promptParts("just text", 0, [])).toEqual([{ text: "just text" }]);
  // A file's path goes into the text, apart from the words around it, and
  // a file without a placeholder goes first.
  expect(
    promptParts("Read [File #2],[Image #1]", 1, ["/a.pdf", "/b.txt"]),
  ).toEqual([{ text: "/a.pdf Read  /b.txt , " }, { image: 0 }]);
});

test("a quote's placeholders stay text, and the image after the quote goes in its place", () => {
  const quote = "From [a](ama:a), prompt:\n\n```quote\nSee [Image #1]\n```\n\n";
  expect(promptParts(`${quote}Mine: [Image #1]`, 1, [])).toEqual([
    { text: `${quote}Mine: ` },
    { image: 0 },
  ]);
});

test("a file's name keeps its last part, with safe characters only", () => {
  expect(fileName("Field report (final).pdf")).toBe("Field_report__final_.pdf");
  expect(fileName("../../etc/passwd")).toBe("passwd");
  expect(fileName("C:\\Users\\me\\notes.txt")).toBe("notes.txt");
  expect(fileName(".bashrc")).toBe("bashrc");
  expect(fileName("..")).toBe("file");
  expect(fileName("")).toBe("file");
  expect(fileName(`${"x".repeat(200)}.csv`)).toHaveLength(100);
  // ama agent save would read a leading dash as an option.
  expect(fileName("-notes.txt")).toBe("notes.txt");
  expect(fileName(`${"x".repeat(50)}-.${"y".repeat(98)}`)).toBe("y".repeat(98));
});

test("a bad prompt is refused", () => {
  const png = dataUrl(PNG);
  for (const body of [
    { text: "" },
    { text: "   " },
    { text: 42 },
    {},
    "text",
    null,
    { text: "x".repeat(20_001) },
    { text: "x".repeat(20_001), images: [png] },
    { text: "ok\u001b[201~rm -rf ~\r" },
    { text: "bell\u0007", images: [png] },
    { text: "c1\u009b" },
    { text: "", images: [] },
    { text: "hi", images: png },
    { text: "hi", images: null },
    { text: "hi", images: Array(11).fill(png) },
    { text: "hi", images: [png, 42] },
    { text: "hi", files: [{ name: "a.pdf", url: "nope" }] },
    { text: "hi", files: [{ url: png }] },
    { text: "hi", files: png },
    { text: "", files: [] },
    {
      text: "hi",
      images: Array(6).fill(png),
      files: Array(5).fill({ name: "a", url: png }),
    },
  ]) {
    expect([body, typeof readPrompt(body)]).toEqual([body, "string"]);
  }
});

test("an image must be a data URL in base64 of a PNG, JPEG, GIF, or WebP, whatever type the URL names", () => {
  const extension = (url: string) => {
    const prompt = readPrompt({ text: "", images: [url] });
    return typeof prompt === "string"
      ? prompt
      : prompt.images[0]?.name.replace("image.", "");
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  const webp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1");
  expect(extension(dataUrl(PNG, "image/jpeg"))).toBe("png");
  expect(extension(dataUrl(jpeg, "application/octet-stream"))).toBe("jpg");
  expect(extension(dataUrl(Buffer.from("GIF87a....", "latin1")))).toBe("gif");
  expect(extension(dataUrl(webp, ""))).toBe("webp");

  const notImage = "image 1 must be a PNG, JPEG, GIF, or WebP image";
  expect(extension(dataUrl(Buffer.from("<svg></svg>")))).toBe(notImage);
  expect(extension(dataUrl(Buffer.from("RIFF\x10\x00\x00\x00WAVE")))).toBe(
    notImage,
  );
  expect(extension(dataUrl(Buffer.from("BM\x00\x00")))).toBe(notImage);
  const notDataUrl = "image 1 must be a data URL in base64";
  expect(extension(`data:image/png,${PNG.toString("latin1")}`)).toBe(
    notDataUrl,
  );
  expect(extension("https://example.com/a.png")).toBe(notDataUrl);
});

test("an image may have 16 MB, and the images 32 MB in all", () => {
  const MB = 1024 * 1024;
  const prompt = (...sizes: number[]) =>
    readPrompt({
      text: "",
      images: sizes.map((size) => dataUrl(pngOfSize(size))),
    });
  expect(typeof prompt(16 * MB)).toBe("object");
  expect(prompt(16 * MB + 1)).toBe("image 1 must be at most 16 MB");
  expect(typeof prompt(16 * MB, 16 * MB)).toBe("object");
  expect(prompt(16 * MB, 16 * MB, 8)).toBe(
    "the attachments must be at most 32 MB in all",
  );
});
