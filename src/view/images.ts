// The placeholders that mark a prompt's images in its text, as the page and
// the server share them. A placeholder reads "[Image #N]", as Claude Code
// and Codex show an attached image in their own input. The prompt box puts
// one at the cursor for each pasted image. The page sends image k with the
// placeholder [Image #k], and the server pastes the image's path in its
// place, so each agent attaches the image there (see src/server/prompt.ts).
//
// The page bundle imports this file, so it imports nothing and uses no
// server APIs.

/** The placeholder of image `n`. */
export function placeholder(n: number): string {
  return `[Image #${n}]`;
}

/**
 * The text cut at its placeholders: the text before the first, the number
 * of the first, the text after it, and so on. It starts and ends with text,
 * which may be empty. A number has no leading zero and at most six digits,
 * so each placeholder reads back as written.
 */
export function splitPlaceholders(text: string): (string | number)[] {
  return text
    .split(/\[Image #([1-9]\d{0,5})\]/)
    .map((part, i) => (i % 2 ? Number(part) : part));
}

/** The numbers of the text's placeholders, in their order. */
export function placeholderNumbers(text: string): number[] {
  return splitPlaceholders(text).filter((p) => typeof p === "number");
}

/**
 * The prompt to send: the images that the text's placeholders name, in
 * their order, and the text with those placeholders numbered from 1 in that
 * order, so that [Image #k] marks the k-th image. A placeholder that names
 * no image stays as it is.
 * lessismore: such a typed placeholder, say [Image #1], can then name a
 * sent image. Revisit when a prompt quotes placeholders.
 */
export function placeImages(
  text: string,
  images: Map<number, string>,
): { text: string; images: string[] } {
  const placed: string[] = [];
  const parts = splitPlaceholders(text).map((part) => {
    if (typeof part === "string") return part;
    const image = images.get(part);
    if (image === undefined) return placeholder(part);
    placed.push(image);
    return placeholder(placed.length);
  });
  return { text: parts.join(""), images: placed };
}

/** The text without image `n`'s placeholders, each with the space after it. */
export function withoutPlaceholder(text: string, n: number): string {
  return text.split(placeholder(n)).reduce((done, rest) => {
    return done + (rest.startsWith(" ") ? rest.slice(1) : rest);
  });
}

/**
 * A prompt back in a draft, as after a stop or a rewind. Its k-th
 * placeholder, whatever its number, names its k-th image, as the agents
 * record a prompt's images in the order of their marks. The images take
 * the numbers from `first` on. An image without a placeholder gets one in
 * front of the text, and a placeholder without an image goes, since it
 * would name another image of the draft or none.
 */
export function numberImages(
  text: string,
  images: string[],
  first: number,
): { text: string; images: { n: number; url: string }[] } {
  let k = 0;
  const parts = splitPlaceholders(text).map((part) => {
    if (typeof part === "string") return part;
    return k < images.length ? placeholder(first + k++) : "";
  });
  const unmarked = images.slice(k).map((_, i) => placeholder(first + k + i));
  return {
    text: [...unmarked, parts.join("")].filter((t) => t).join(" "),
    images: images.map((url, i) => ({ n: first + i, url })),
  };
}
