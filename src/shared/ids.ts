// The IDs of new agents and workspaces, which the pages, the server, and the
// runner make. An ID becomes a folder's, a socket's, and a systemd unit's or
// launchd job's name, so it keeps to isName's rule in src/runner/paths.ts: 1 to 32
// lowercase letters, digits, and "-".

/** Letters and digits without look-alikes, such as 0 and o, or 1 and l. */
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
/** The random characters at an agent ID's end, which keep it unique. */
const SUFFIX = 5;
const MAX = 32;

// For an agent without a name. 64 each, so a byte picks one evenly.
// biome-ignore format: the words read best in rows
const ADJECTIVES = [
  "amber", "azure", "bold", "brave", "bright", "brisk", "calm", "clear",
  "coral", "cosmic", "crisp", "dapper", "deft", "eager", "fair", "fleet",
  "fond", "glad", "gold", "grand", "green", "jolly", "keen", "kind",
  "lively", "lucid", "lunar", "merry", "mild", "misty", "neat", "nimble",
  "noble", "plucky", "polar", "prime", "proud", "quick", "quiet", "rapid",
  "ready", "regal", "rosy", "ruby", "rustic", "sage", "sandy", "sharp",
  "shiny", "silver", "snowy", "solar", "steady", "sunny", "swift", "tidy",
  "true", "vivid", "warm", "wise", "witty", "young", "zesty", "humble",
];
// biome-ignore format: the words read best in rows
const NOUNS = [
  "badger", "beaver", "bison", "bobcat", "condor", "crane", "dingo", "egret",
  "falcon", "ferret", "finch", "fox", "gecko", "gibbon", "hare", "hawk",
  "heron", "ibis", "iguana", "jaguar", "kiwi", "koala", "lark", "lemur",
  "llama", "lynx", "marten", "mole", "moose", "narwhal", "newt", "okapi",
  "orca", "osprey", "otter", "owl", "panda", "pelican", "puffin", "quail",
  "raven", "robin", "salmon", "seal", "shrew", "sloth", "stork", "swan",
  "tapir", "tiger", "toucan", "trout", "turtle", "vole", "walrus", "weasel",
  "whale", "wolf", "wren", "yak", "zebra", "bear", "dove", "elk",
];

/**
 * A new agent's ID: the words of its name, as ui-redesign for "UI
 * redesign", or two random words for an agent without one, and random
 * characters that keep it unique, as in ui-redesign-k7m2x or
 * quiet-otter-k7m2x. A meta agent's ID starts with ama-. With `seed`, hex
 * digits such as a request's ID, the same seed makes the same ID, so that
 * a start that is tried again finds the agent of the first try.
 * lessismore: a start with an ID that exists returns that agent, and the
 * suffix's 31^5 values make that unlikely among agents of one name, not
 * impossible. Revisit when two agents collide.
 */
export function agentId(
  name: string,
  { meta = false, seed }: { meta?: boolean; seed?: string } = {},
): string {
  const prefix = meta ? "ama-" : "";
  const bytes = randomBytes(SUFFIX + 2, seed);
  const room = MAX - prefix.length - SUFFIX - 1;
  const words =
    nameWords(name, room) ||
    `${ADJECTIVES[(bytes[SUFFIX] ?? 0) % 64]}-${NOUNS[(bytes[SUFFIX + 1] ?? 0) % 64]}`;
  return `${prefix}${words}-${chars(bytes.slice(0, SUFFIX))}`;
}

/** A new random ID, as for a workspace. */
export const randomId = (): string => chars(randomBytes(12));

/**
 * The name's words in lowercase letters and digits, joined by "-", as many
 * as fit in `room`, or the first word cut to it.
 */
function nameWords(name: string, room: number): string {
  const words = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  let fit = "";
  for (const word of words) {
    const longer = fit ? `${fit}-${word}` : word;
    if (longer.length > room) break;
    fit = longer;
  }
  return fit || (words[0]?.slice(0, room) ?? "");
}

/** `count` random bytes, or the bytes that the hex digits of `seed` name. */
function randomBytes(count: number, seed?: string): Uint8Array {
  const hex = seed?.replaceAll("-", "").toLowerCase() ?? "";
  if (/^[0-9a-f]+$/.test(hex) && hex.length >= 2 * count) {
    return Uint8Array.from({ length: count }, (_, i) =>
      Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16),
    );
  }
  return crypto.getRandomValues(new Uint8Array(count));
}

const chars = (bytes: Uint8Array): string =>
  [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
