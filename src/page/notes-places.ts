// What the notes page (notes.ts) knows of its places without the DOM, so
// that bun test runs it: the names of a file's headings, the keys of the
// tree's rows, the address of a place, the place that a link names in the
// notes folder, and how a place in a file's text moves when the text
// changes on disk.
//
// A heading's name is its ID, as "id:<ID>", or else its title, as org's
// search option "*<title>", with "::<n>" for the nth heading of that name,
// as two headings with one ID after a failed move (O18). A row's key is
// "d:<folder>", "f:<file>", or "h:<file>::<heading's name>".

import type { Org } from "../shared/org.ts";

/** Where a view's document stands: a file, and a heading's name in it or null for its top. */
export interface Place {
  file: string;
  heading: string | null;
}

/** The names of a file's headings, in its order (see the header). */
export function headingNames(org: {
  headings: readonly Pick<Org["headings"][number], "id" | "title">[];
}): string[] {
  const seen = new Map<string, number>();
  return org.headings.map((heading) => {
    const name = heading.id ? `id:${heading.id}` : `*${heading.title}`;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}::${n}`;
  });
}

/**
 * The place of a link [[*Title]] by its heading's name, which is the ID's
 * for a heading with one, once `org` holds the place's file. Null when the
 * place needs no change.
 */
export function namedPlace(place: Place, org: Org | undefined): Place | null {
  const title = place.heading?.startsWith("*") ? place.heading.slice(1) : null;
  if (!org || title === null) return null;
  const names = headingNames(org);
  if (names.includes(place.heading ?? "")) return null;
  const name = names[org.headings.findIndex((h) => h.title === title)];
  return name ? { ...place, heading: name } : null;
}

export const rowKey = ({ file, heading }: Place) =>
  heading === null ? `f:${file}` : `h:${file}::${heading}`;

/** The place that a row of a file or a heading names, or null for a folder. */
export function placeOfKey(key: string): Place | null {
  if (key.startsWith("f:")) return { file: key.slice(2), heading: null };
  if (!key.startsWith("h:")) return null;
  const at = key.indexOf("::");
  return { file: key.slice(2, at), heading: key.slice(at + 2) };
}

/** The address of the notes page at `place`. */
export function addressOf({ file, heading }: Place): string {
  const hash = new URLSearchParams({ file });
  if (heading !== null) hash.set("heading", heading);
  return `/notes#${hash}`;
}

/** The folders that hold `path`, as "a", "a/b". */
export const foldersOf = (path: string) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, n, parts) => parts.slice(0, n + 1).join("/"));

/**
 * The place in the notes folder that a link names, where the page follows
 * it cheaply: a file of the folder, by its path from the folder of the file
 * `from` that holds the link, as "file:../tide.org" or "./tide.org", with
 * org's search option of a heading's title, as "::*Replay"; or a heading of
 * `from` itself, as "*Replay". Null for another link. `files` are the
 * folder's files.
 */
export function linkPlace(
  target: string,
  from: string,
  files: readonly string[],
): Place | null {
  if (target.startsWith("*")) return { file: from, heading: target };
  const m = /^(?:file:)?((?:\.\.?\/|[^/~:])[^:]*)(?:::(\*.+))?$/i.exec(target);
  if (!m?.[1]) return null;
  // The path from the folder of `from`, without "." and "..", as a URL
  // resolves it. A path that climbs out of the folder leaves "/notes/".
  const path = new URL(m[1], `file:///notes/${from}`).pathname;
  if (!path.startsWith("/notes/")) return null;
  const file = decodeURIComponent(path.slice("/notes/".length));
  return files.includes(file) ? { file, heading: m[2] ?? null } : null;
}

/** The line of the place `pos` in `text`, from 1. */
export function lineOf(text: string, pos: number): number {
  let line = 1;
  for (
    let at = text.indexOf("\n");
    at >= 0 && at < pos;
    at = text.indexOf("\n", at + 1)
  )
    line += 1;
  return line;
}

/**
 * Maps a place in the text `old` to the same character in `next`: a place
 * in the unchanged end moves by the change's length, a place in the
 * unchanged start stays, and a place in the change goes to its start. The
 * end comes first, so that a heading's line right after an inserted heading
 * keeps its line.
 */
export function movePlace(old: string, next: string): (pos: number) => number {
  const max = Math.min(old.length, next.length);
  let head = 0;
  while (head < max && old[head] === next[head]) head++;
  let tail = 0;
  while (
    tail < max &&
    old[old.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail++;
  const shift = next.length - old.length;
  return (pos) =>
    pos >= old.length - tail ? pos + shift : pos < head ? pos : head;
}
