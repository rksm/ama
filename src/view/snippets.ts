// Prompt snippets (BRIEF.org, "Snippets"): what the server and the prompt
// box share. A snippet is a file in yasnippet's format: header lines such as
// "# name: review" and "# key: rv", the line "# --", and the body. The body
// is text with places in it:
//
//   $1, ${1}          a field, which TAB stops at, in the order of the numbers
//   ${1:default}      a field that starts with a default text
//   ${1|a,b,c|}       a field that offers values and starts with the first
//   $0                where the cursor goes after the last field
//
// A number that comes again is a mirror: it repeats the field's text. The
// field is the place with a default or values, or else the first one.
// A backslash before "$" or another backslash gives that character, and in a
// default also before "}", and in the values before "," and "|". Everything
// else is plain text, backticks too, and "${" before anything but a digit.
//
// The server parses the files (src/server/snippets.ts), so the page gets
// only snippets that parse. The page expands one into the prompt box and
// keeps its stops in step with the edits (src/page/snippets.ts). This
// module uses no Bun or DOM APIs.

/** A place in a snippet's body: a field, a mirror, or the exit $0. */
export interface Place {
  /** The number. 0 is the exit. */
  n: number;
  /** The text it starts with: the default, the first value, or for a mirror its field's. */
  text: string;
  mirror: boolean;
  /** The values that a field offers, or null. */
  choices: string[] | null;
}

export interface Snippet {
  name: string;
  /** The name of its file in the snippets' folder, which edit-snippet opens. The name above can differ. */
  file: string;
  /** What TAB expands in the prompt box, or null for a snippet of the list alone. */
  key: string | null;
  body: (string | Place)[];
}

/** A place of an expanded snippet in the prompt box's text. An empty one has start = end. */
export interface Stop {
  n: number;
  start: number;
  end: number;
  mirror: boolean;
  choices: string[] | null;
}

/**
 * Reads a snippet file. Without the line "# --", the whole file is the body.
 * The name is the header's, or else the file's. Other header lines are
 * ignored, so a file from Emacs loads. One line break at the end of the
 * file is no part of the body. Throws an error that names the problem and
 * its line.
 */
export function parseSnippet(fileName: string, text: string): Snippet {
  // A textarea holds no "\r", so a file with such line ends would not fit
  // the box's text. A byte order mark would hide the first header line.
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const rule = lines.findIndex((line) => /^# --\s*$/.test(line));
  let name = fileName;
  let key: string | null = null;
  for (const [i, line] of lines.slice(0, Math.max(rule, 0)).entries()) {
    const [, field, value = ""] =
      /^#\s*(name|key)\s*:\s*(.*?)\s*$/.exec(line) ?? [];
    if (field === "name" && value) name = value;
    if (field === "key" && value) key = value;
    if (field === "key" && /\s/.test(value))
      throw new Error(
        `line ${i + 1}: the key ${JSON.stringify(value)} holds a space, so TAB could never expand it`,
      );
  }
  const body = lines
    .slice(rule + 1)
    .join("\n")
    .replace(/\n$/, "");
  return { name, file: fileName, key, body: parseBody(body, rule + 2) };
}

/**
 * A place as the body writes it. `defines` says that it has a default or
 * values, which makes it the field. `at` is where it starts in the body.
 */
type Written = Place & { defines: boolean; at: number };

/** The body's text and places. `firstLine` is the body's first line in the file, for the errors. */
function parseBody(body: string, firstLine: number): (string | Place)[] {
  const parts: (string | Written)[] = [];
  let i = 0;
  /** Throws the problem of the place that starts at `at` in the body, with its line in the file. */
  const fail = (problem: string, at: number): never => {
    const line = firstLine + body.slice(0, at).split("\n").length - 1;
    throw new Error(`line ${line}: ${problem}`);
  };
  /**
   * Reads text from i up to an unescaped character of `ends`, and leaves i
   * on it. A backslash before "$", a backslash, or a character of `ends`
   * gives that character. Another field in the text is an error. `what`
   * names the text for the errors, and `at` is where its place starts.
   */
  const until = (ends: string, what: string, at: number): string => {
    let text = "";
    for (; i < body.length; i++) {
      const [c = "", next = ""] = [body[i], body[i + 1]];
      if (c === "\\" && next && `$\\${ends}`.includes(next)) {
        text += next;
        i++;
      } else if (ends.includes(c)) return text;
      else if (c === "$" && /^(\d|\{\d)/.test(body.slice(i + 1)))
        fail(
          `${what} cannot hold another field. Write \\$ for a dollar sign`,
          i,
        );
      else text += c;
    }
    return fail(`${what} has no end`, at);
  };
  const add = (text: string) => {
    if (typeof parts.at(-1) === "string") parts[parts.length - 1] += text;
    else parts.push(text);
  };

  /** The start of a place at i: "$1" or "${1". */
  const start = /\$(\{?)(\d+)/y;
  while (i < body.length) {
    const [c = "", next = ""] = [body[i], body[i + 1]];
    start.lastIndex = i;
    const [opening, brace, digits] = (c === "$" && start.exec(body)) || [];
    if (c === "\\" && (next === "$" || next === "\\")) {
      add(next);
      i += 2;
    } else if (opening === undefined) {
      add(c);
      i++;
    } else {
      const place: Written = {
        n: Number(digits),
        text: "",
        mirror: false,
        choices: null,
        defines: false,
        at: i,
      };
      i += opening.length;
      if (brace) {
        const kind = body[i];
        const field = `\${${digits}`;
        if (kind === ":") {
          i++;
          place.text = until("}", `the default of ${field}:…}`, place.at);
          place.defines = true;
        } else if (kind === "|") {
          const values: string[] = [];
          do {
            i++;
            values.push(until(",|", `the values of ${field}|…|}`, place.at));
          } while (body[i] === ",");
          i++;
          if (body[i] !== "}") fail(`${field}|…| must end with |}`, place.at);
          if (values.some((value) => !value))
            fail(
              `${field}|…|} needs values, such as ${field}|yes,no|}`,
              place.at,
            );
          place.choices = values;
          place.text = values[0] ?? "";
          place.defines = true;
        } else if (kind !== "}") {
          fail(`${field} must go on with }, :, or |`, place.at);
        }
        i++;
      }
      parts.push(place);
    }
  }

  // The field of each number, by which the others become its mirrors.
  const fields = new Map<number, Written>();
  for (const part of parts) {
    if (typeof part === "string") continue;
    const field = fields.get(part.n);
    if (part.n === 0 && (field || part.defines))
      fail("$0 is where the cursor ends, once, without a default", part.at);
    if (field?.defines && part.defines)
      fail(`field ${part.n} has two defaults`, part.at);
    if (!field || part.defines) fields.set(part.n, part);
  }
  return parts.map((part) => {
    if (typeof part === "string") return part;
    const { n, choices } = part;
    const field = fields.get(n) ?? part;
    return field === part
      ? { n, text: part.text, mirror: false, choices }
      : { n, text: field.text, mirror: true, choices: null };
  });
}

/**
 * A snippet's text, and its stops in the order of the text for an insert at
 * `at`. The exit is the stop 0: where $0 is, or else at the end.
 */
export function expand(
  snippet: Snippet,
  at: number,
): { text: string; stops: Stop[] } {
  let text = "";
  const stops: Stop[] = [];
  for (const part of snippet.body) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const start = at + text.length;
    text += part.text;
    const { n, mirror, choices } = part;
    stops.push({ n, start, end: at + text.length, mirror, choices });
  }
  if (!stops.some((stop) => stop.n === 0)) {
    const end = at + text.length;
    stops.push({ n: 0, start: end, end, mirror: false, choices: null });
  }
  return { text, stops };
}

/** The indexes of the stops that TAB goes through: the fields by their numbers, then the exit. */
export function tabOrder(stops: readonly Stop[]): number[] {
  const order = stops
    .map((stop, i) => ({ stop, i }))
    .filter(({ stop }) => !stop.mirror)
    .sort((a, b) => a.stop.n - b.stop.n)
    .map(({ i }) => i);
  // The exit has the lowest number and comes last.
  return [...order.slice(1), ...order.slice(0, 1)];
}

/** Changes the length of the stop at `index` by `delta`, and moves the stops after it. */
export function resize(stops: Stop[], index: number, delta: number): void {
  for (const [i, stop] of stops.entries()) {
    if (i > index) stop.start += delta;
    if (i >= index) stop.end += delta;
  }
}

/**
 * Takes an edit into the stops: the text from `start` to `end` got `delta`
 * characters longer. Returns the index of the field that holds the edit,
 * the one at `current` first, since empty fields can share a place. Returns
 * -1 for an edit outside the fields, which ends the snippet.
 */
export function trackEdit(
  stops: Stop[],
  current: number,
  start: number,
  end: number,
  delta: number,
): number {
  const holds = (stop: Stop | undefined) =>
    stop !== undefined &&
    !stop.mirror &&
    stop.n !== 0 &&
    stop.start <= start &&
    end <= stop.end;
  const index = holds(stops[current]) ? current : stops.findIndex(holds);
  if (index >= 0) resize(stops, index, delta);
  return index;
}

/**
 * A new snippet's file: the header with the name and an empty key, and
 * `text` as the body, with each "$" and backslash escaped, so that the
 * snippet gives the text as it is. Without text, the body is the exit.
 */
export function snippetTemplate(name: string, text: string): string {
  const body = text.replace(/[\\$]/g, "\\$&") || "$0";
  return `# -*- mode: snippet -*-\n# name: ${name}\n# key: \n# --\n${body}\n`;
}

/**
 * Why a name cannot be a snippet's file name, or null. The name is also the
 * header's name, so it is one line.
 */
export function snippetNameProblem(name: string): string | null {
  if (!name) return "a snippet needs a name";
  if (name.length > 100) return "a snippet's name holds at most 100 characters";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a file name of one line, without control characters
  if (/[/\x00-\x1f\x7f]/.test(name))
    return "a snippet's name is a file name, without a slash or a line break";
  // The folder leaves such files out (src/server/snippets.ts).
  if (/^[.#]|~$/.test(name))
    return "a snippet's name must not start with a dot or # or end with ~";
  return null;
}

/** The text before the cursor back to a space or the start of the text: what TAB compares with the snippets' keys. */
export function keyBefore(text: string, cursor: number): string {
  return /\S*$/.exec(text.slice(0, cursor))?.[0] ?? "";
}
