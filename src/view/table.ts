// Tables (DATA-FEED.org, "Tables"): the rows that a machine owns, such as
// its open or its closed agents, and a dashboard's copy of them. A connect
// sends the digest of each group of rows that the dashboard holds, and the
// machine sends a whole replacement for each group that differs, so a
// dashboard that slept gets only what changed meanwhile.
//
// Both sides compute the same digests from the same rows: a row's tag is a
// digest of its value as a fixed text, and a group's digest one of its rows'
// sorted keys and tags.

/** How many groups the rows fall into. */
const GROUPS = 256;

/** A row's value as a fixed text: object keys sorted at every level, so that two equal values give one text whatever order their keys came in. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
      );
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A digest of a text, as 16 hex digits: two 32-bit lanes of a
 * multiply-and-xor hash (cyrb53's mixing). It only tells changed rows
 * apart, and is no protection against a crafted collision: both sides
 * are Robert's.
 */
export function digest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(h1) + hex(h2);
}

/** The tag of a row's value. */
export function rowTag(value: unknown): string {
  return digest(canonical(value));
}

/** The group of a row's key: two hex digits, one of GROUPS. */
export function groupOf(key: string): string {
  return digest(key).slice(0, 2);
}

/** The digest of each group that holds a row, from each row's key and tag. */
export function groupDigests(
  rows: Iterable<readonly [key: string, tag: string]>,
): Record<string, string> {
  const groups = new Map<string, string[]>();
  for (const [key, tag] of rows) {
    const group = groupOf(key);
    groups.set(group, [...(groups.get(group) ?? []), `${key}\u0000${tag}`]);
  }
  const digests: Record<string, string> = {};
  for (const [group, entries] of groups)
    digests[group] = digest(entries.sort().join("\u0001"));
  return digests;
}

/** The groups whose digests differ, a group that only one side holds included, in order. */
export function differingGroups(
  mine: Record<string, string>,
  theirs: Record<string, string>,
): string[] {
  const all = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
  return [...all].filter((g) => mine[g] !== theirs[g]).sort();
}

/** Whether the value maps groups to digests, as a dashboard sends them. */
export function isDigests(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([group, digest]) => isGroup(group) && typeof digest === "string",
    )
  );
}

/** Whether a text names a group: two lowercase hex digits. */
export function isGroup(text: string): boolean {
  return /^[0-9a-f]{2}$/.test(text) && Number.parseInt(text, 16) < GROUPS;
}
