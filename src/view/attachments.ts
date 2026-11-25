// The placeholders that mark a prompt's attachments in its text, as the
// page and the server share them. An image's placeholder reads "[Image #N]",
// as Claude Code and Codex show an attached image in their own input, and
// any other file's reads "[File #N]". The prompt box puts one at the cursor
// for each pasted, dropped, or uploaded file, with one count for both
// kinds. The page sends image k with [Image #k] and file k with [File #k].
// The server saves each into the agent's folder (`ama agent save`). The
// harness takes the images apart from the text, which keeps their
// placeholders, and a file's path takes its placeholder's place, for the
// agent to read (src/server/requests.ts).
//
// The page bundle imports this file, so it imports only page-safe code.

import { IMAGE_TYPES } from "../conversation/entries.ts";

export type Kind = "Image" | "File";

/** A placeholder in a text: what it names, and its number. */
export interface Mark {
  kind: Kind;
  n: number;
}

/** A draft's attachment: its number, its data URL, and a file's name. */
export interface Attachment {
  n: number;
  url: string;
  name?: string;
}

/** A sent file: its name, and its data URL. */
export interface SentFile {
  name: string;
  url: string;
}

/** The placeholder of an attachment. */
export function placeholder({ kind, n }: Mark): string {
  return `[${kind} #${n}]`;
}

/** Whether a data URL holds an image of a type that the agents attach and the page shows. */
export function isImage(url: string): boolean {
  return IMAGE_TYPES.has(url.match(/^data:([^;,]+)/)?.[1] ?? "");
}

/**
 * A quote's fence (src/page/quote.ts): a line of three or more backticks
 * and "quote", the quoted text, and a line of the same backticks, which the
 * text never holds. A placeholder inside is quoted text, which names no
 * attachment of the draft.
 */
const QUOTE = /^(`{3,})quote\n[\s\S]*?\n\1$/gm;
/** The info string of a quote's fence, which QUOTE matches. */
export const QUOTE_INFO = "quote";

/**
 * The text cut at its placeholders: the text before the first, the first,
 * the text after it, and so on. It starts and ends with text, which may be
 * empty. A number has no leading zero and at most six digits, so each
 * placeholder reads back as written. A quote's fence is text throughout.
 */
export function splitPlaceholders(text: string): (string | Mark)[] {
  const split: (string | Mark)[] = [""];
  const addText = (part: string) => {
    split[split.length - 1] += part;
  };
  const addMarks = (part: string) => {
    const parts = part.split(/\[(Image|File) #([1-9]\d{0,5})\]/);
    addText(parts[0] ?? "");
    for (let i = 1; i < parts.length; i += 3)
      split.push(
        { kind: parts[i] as Kind, n: Number(parts[i + 1]) },
        parts[i + 2] ?? "",
      );
  };
  let from = 0;
  for (const quote of text.matchAll(QUOTE)) {
    addMarks(text.slice(from, quote.index));
    addText(quote[0]);
    from = quote.index + quote[0].length;
  }
  addMarks(text.slice(from));
  return split;
}

/** The numbers of the text's placeholders, of both kinds, in their order. */
export function placeholderNumbers(text: string): number[] {
  return splitPlaceholders(text).flatMap((p) =>
    typeof p === "string" ? [] : [p.n],
  );
}

/**
 * The prompt to send: the attachments that the text's placeholders name, in
 * their order, images apart from other files, and the text with those
 * placeholders numbered from 1 per kind, so that [Image #k] marks the k-th
 * image and [File #k] the k-th file. A placeholder that names no attachment
 * stays as it is.
 * lessismore: such a typed placeholder, say [Image #1], can then name a
 * sent image. Revisit when a prompt quotes placeholders outside a quote.
 */
export function placeAttachments(
  text: string,
  attachments: Map<number, Attachment>,
): { text: string; images: string[]; files: SentFile[] } {
  const images: string[] = [];
  const files: SentFile[] = [];
  const parts = splitPlaceholders(text).map((part) => {
    if (typeof part === "string") return part;
    const found = attachments.get(part.n);
    if (!found) return placeholder(part);
    if (isImage(found.url)) {
      images.push(found.url);
      return placeholder({ kind: "Image", n: images.length });
    }
    files.push({ name: found.name ?? "file", url: found.url });
    return placeholder({ kind: "File", n: files.length });
  });
  return { text: parts.join(""), images, files };
}

/** The text without attachment `n`'s placeholders, each with the space after it. */
export function withoutPlaceholder(text: string, n: number): string {
  let done = "";
  let dropped = false;
  for (const part of splitPlaceholders(text)) {
    if (typeof part !== "string" && part.n === n) {
      dropped = true;
      continue;
    }
    const kept = typeof part === "string" ? part : placeholder(part);
    done += dropped && kept.startsWith(" ") ? kept.slice(1) : kept;
    dropped = false;
  }
  return done;
}

/**
 * A prompt back in a draft, as after a stop or a rewind. Its k-th image
 * placeholder, whatever its number, names its k-th image, as the agents
 * record a prompt's images in the order of their marks, and its k-th file
 * placeholder its k-th file. The attachments take the numbers from `first`
 * on. One without a placeholder gets one in front of the text, and a
 * placeholder without an attachment goes, since it would name another
 * attachment of the draft or none.
 */
export function numberAttachments(
  text: string,
  images: string[],
  files: SentFile[],
  first: number,
): { text: string; attachments: Attachment[] } {
  const attachments: Attachment[] = [];
  const queues = {
    Image: images.map((url) => ({ url, name: undefined })),
    File: [...files],
  };
  const take = (kind: Kind, from?: { url: string; name?: string }) => {
    const next = from ?? queues[kind].shift();
    if (!next) return "";
    const n = first + attachments.length;
    attachments.push({
      n,
      url: next.url,
      ...(next.name && { name: next.name }),
    });
    return placeholder({ kind, n });
  };
  const parts = splitPlaceholders(text).map((part) =>
    typeof part === "string" ? part : take(part.kind),
  );
  const unmarked = (["Image", "File"] as const).flatMap((kind) =>
    queues[kind].splice(0).map((rest) => take(kind, rest)),
  );
  return {
    text: [...unmarked, parts.join("")].filter((t) => t).join(" "),
    attachments,
  };
}
