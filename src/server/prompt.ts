// POST /api/agents/<machine>/<pane>/prompt {text, images, files}: types a
// prompt into the agent and presses Enter. `images` is an optional list of
// data URLs, and `files` of {name, url}, from a paste, a drop, or an upload
// on the page. The placeholder [Image #k] in the text marks where image k
// goes, and [File #k] where file k goes (src/view/attachments.ts).
//
// Herdr's API takes no files, so the server does what Herdr's own client
// does when you paste an image into a remote pane: it saves each attachment
// as a file on the agent's machine and pastes the file's path. Claude Code
// and Codex turn a pasted image path into an attached image at the cursor,
// and Pi's model reads the file. So the server pastes the text up to an
// image's placeholder, then that image's path, and so on. A file's path goes
// into the text, and the agent reads the file with its own tools.
// docs/images.org holds the research on each agent.

import { randomBytes } from "node:crypto";
import { runScript } from "../conversation/read.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import {
  FOLDER,
  type Mark,
  placeholder,
  splitPlaceholders,
} from "../view/attachments.ts";
import { type ActionClient, findAgent, sendingTo } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** An attachment to save: the name of its file, and its content. */
export interface Saved {
  name: string;
  bytes: Buffer;
}

/** A checked prompt: its text, its images, and its other files. */
export interface Prompt {
  text: string;
  images: Saved[];
  files: Saved[];
}

const MAX_PROMPT_LENGTH = 20_000;
/** Herdr's own client takes as many images, as large. */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
/** server.ts sizes its request body limit for this. */
const MAX_ATTACHMENTS_BYTES = 32 * 1024 * 1024;

/**
 * Claude Code reads and resizes a pasted image before it attaches it, and
 * drops an Enter that arrives meanwhile. A text pasted meanwhile could also
 * land before the image. So each path gets this long before the next paste
 * or the Enter.
 * lessismore: a fixed pause; an image that takes Claude Code longer leaves
 * the prompt unsent in its box. Revisit when that happens, by watching the
 * agent's screen for the attached image.
 */
const IMAGE_PAUSE_MS = 1_000;

/**
 * The folder for the attachments on the agent's machine, as a shell word.
 * Herdr's client keeps its pasted images in herdr-clipboard-images-<uid>
 * next to it.
 */
const ATTACHMENT_FOLDER = `"\${TMPDIR:-/tmp}/${FOLDER}-$(id -u)"`;

/** Handles the route. The caller has checked the request's Host and Origin. */
export async function sendPrompt(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  // Tests save the images to a folder of their own, without the pause.
  options = { folder: ATTACHMENT_FOLDER, pauseMs: IMAGE_PAUSE_MS },
): Promise<Response> {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const prompt = readPrompt(await req.json().catch(() => undefined));
  if (typeof prompt === "string") return errorResponse(400, prompt);
  const { target } = found;
  const { pane } = path;
  const { text, images, files } = prompt;
  const attachments = [...images, ...files];
  if (attachments.length) {
    // agent.prompt refuses a blocked agent, but pane.send_input does not:
    // the paths would go into the agent's dialog.
    if (found.agent.herdr.agent_status === "blocked") {
      return errorResponse(409, "the agent waits on a dialog; answer it first");
    }
    // Saving the attachments over SSH, and the pauses, can outlast Bun's
    // 10 s limit for a request without traffic.
    server.timeout(req, 0);
  }
  return sendingTo(target, pane, async () => {
    try {
      const paths = attachments.length
        ? await saveAttachments(target, attachments, options.folder)
        : [];
      const parts = promptParts(
        text,
        images.length,
        paths.slice(images.length),
      );
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1;
        if ("text" in part) {
          // agent.prompt presses Enter after its paste.
          if (last) await client.promptAgent(target, pane, part.text);
          else await client.pasteText(target, pane, part.text);
        } else {
          await client.pasteText(target, pane, paths[part.image] ?? "");
          await Bun.sleep(options.pauseMs);
          if (last) await client.sendKeys(target, pane, ["enter"]);
        }
      }
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    return Response.json({ ok: true });
  });
}

/** One paste of a prompt: some of its text, or the index of an image. */
export type Part = { text: string } | { image: number };

/**
 * The pastes of a prompt with `images` images, and with its other files
 * saved at `files`: its text, cut at each placeholder [Image #k] of an
 * image, with image k-1 in its place. Codex attaches a path only when its
 * paste holds nothing else, so each image gets its own paste. A file's path
 * takes the place of its placeholder [File #k] in the text. An attachment
 * that no placeholder marks goes first, as from a page that sends no
 * placeholders. Text next to a path gets a space there, as Pi keeps a
 * pasted path as text, and text of only spaces goes.
 */
export function promptParts(
  text: string,
  images: number,
  files: string[],
): Part[] {
  const split = splitPlaceholders(text);
  const names = (p: string | Mark, kind: Mark["kind"], count: number) =>
    typeof p !== "string" && p.kind === kind && p.n <= count;
  const marked = (kind: Mark["kind"], count: number) =>
    new Set(
      split.flatMap((p) => (names(p, kind, count) ? [(p as Mark).n] : [])),
    );
  const markedImages = marked("Image", images);
  const markedFiles = marked("File", files.length);
  const parts: Part[] = [];
  for (let k = 1; k <= images; k++)
    if (!markedImages.has(k)) parts.push({ image: k - 1 });
  let pending = files
    .filter((_, i) => !markedFiles.has(i + 1))
    .map((path) => `${path} `)
    .join("");
  const flush = () => {
    if (pending.trim()) parts.push({ text: pending });
    pending = "";
  };
  for (const part of split) {
    if (typeof part === "string") pending += part;
    else if (names(part, "Image", images)) {
      flush();
      parts.push({ image: part.n - 1 });
    } else if (names(part, "File", files.length)) {
      pending += ` ${files[part.n - 1]} `;
    } else pending += placeholder(part);
  }
  flush();
  return parts.map((part, i) => {
    if (!("text" in part)) return part;
    const before = i > 0 && !/^\s/.test(part.text) ? " " : "";
    const after = i < parts.length - 1 && !/\s$/.test(part.text) ? " " : "";
    return { text: `${before}${part.text}${after}` };
  });
}

/** The prompt in the request's body, or what is wrong with it. */
export function readPrompt(body: unknown): Prompt | string {
  const {
    text,
    images = [],
    files = [],
  } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof text !== "string" ||
    text.length > MAX_PROMPT_LENGTH ||
    // Herdr pastes the text into the agent. An escape character in it could
    // end the paste and send keys, so only newline and tab may appear as
    // controls.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)
  ) {
    return `text must be at most ${MAX_PROMPT_LENGTH} characters, without control characters other than newline and tab`;
  }
  if (
    !Array.isArray(images) ||
    !Array.isArray(files) ||
    images.length + files.length > MAX_ATTACHMENTS
  ) {
    return `images and files must be lists of at most ${MAX_ATTACHMENTS} attachments in all`;
  }
  if (!text.trim() && !images.length && !files.length) {
    return "send a text or an attachment";
  }
  const read: Prompt = { text, images: [], files: [] };
  for (const [i, url] of images.entries()) {
    const bytes = dataBytes(url);
    if (!bytes) return `image ${i + 1} must be a data URL in base64`;
    // The type that the data URL names may be wrong, so the bytes tell.
    const extension = imageExtension(bytes);
    if (!extension) {
      return `image ${i + 1} must be a PNG, JPEG, GIF, or WebP image`;
    }
    read.images.push({ name: `image.${extension}`, bytes });
  }
  for (const [i, file] of files.entries()) {
    const { name, url } = (file ?? {}) as Record<string, unknown>;
    const bytes = dataBytes(url);
    if (typeof name !== "string" || !bytes) {
      return `file ${i + 1} must be {name, url}, with a data URL in base64`;
    }
    read.files.push({ name: fileName(name), bytes });
  }
  const mb = (bytes: number) => `${bytes / 1024 / 1024} MB`;
  for (const [kind, list] of [
    ["image", read.images],
    ["file", read.files],
  ] as const) {
    const big = list.findIndex((a) => a.bytes.length > MAX_ATTACHMENT_BYTES);
    if (big !== -1) {
      return `${kind} ${big + 1} must be at most ${mb(MAX_ATTACHMENT_BYTES)}`;
    }
  }
  const total = [...read.images, ...read.files].reduce(
    (sum, a) => sum + a.bytes.length,
    0,
  );
  if (total > MAX_ATTACHMENTS_BYTES) {
    return `the attachments must be at most ${mb(MAX_ATTACHMENTS_BYTES)} in all`;
  }
  return read;
}

/** The bytes of a data URL in base64, or null for anything else. */
function dataBytes(url: unknown): Buffer | null {
  const header =
    typeof url === "string" ? /^data:[^,]*;base64,/.exec(url) : null;
  return header
    ? Buffer.from((url as string).slice(header[0].length), "base64")
    : null;
}

/**
 * A file's name that is safe in a path and in a shell word: its last part,
 * with each character other than a letter, a digit, a dot, a dash, or an
 * underscore as an underscore, at most 100 characters, and without
 * leading dots or dashes, which a shell word would read as an option. The
 * agent sees it in the file's path.
 */
export function fileName(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? "";
  const safe = last
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(-100)
    .replace(/^[.-]+/, "");
  return safe || "file";
}

/**
 * The file extension for the image's type, from its first bytes, or null
 * for another type. These are the types that Claude Code takes from a path.
 */
function imageExtension(bytes: Buffer): string | null {
  const head = bytes.toString("latin1", 0, 12);
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (head.startsWith("\xff\xd8\xff")) return "jpg";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "gif";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "webp";
  return null;
}

/**
 * Saves the attachments in `folder`, a shell word, on the target's machine,
 * each in a folder of its own under its name, and returns their absolute
 * paths. Only Robert's user can read them, and files older than a day go,
 * as in Herdr's own client.
 * lessismore: runScript's 30 s limit covers the upload too, so 32 MB of
 * attachments need about 1.5 MB/s to a saved machine. Revisit when a save
 * over SSH runs out of time.
 */
export async function saveAttachments(
  target: Target,
  attachments: Saved[],
  folder: string,
): Promise<string[]> {
  // The script writes each file from a here-document, in lines of base64 as
  // base64 itself writes them. The end mark holds a "-", which base64 never
  // writes, so no line of data can end the here-document. fileName and
  // readPrompt make each name safe in double quotes.
  const files = attachments.map(({ name, bytes }) => {
    const dir = `$d/${randomBytes(8).toString("hex")}`;
    const file = `"${dir}/${name}"`;
    return `mkdir "${dir}" || exit 2
base64 -d > ${file} <<'ATTACHMENT-END' || exit 2
${bytes.toString("base64").replace(/.{76}/g, "$&\n")}
ATTACHMENT-END
printf '%s\\n' ${file}`;
  });
  // The chmod fails on a folder that another user made, so the script
  // stops there.
  const script = `umask 077
d=${folder}
mkdir -p "$d" && chmod 700 "$d" || exit 2
find "$d" -mindepth 1 -mmin +1440 -delete 2>/dev/null
${files.join("\n")}
`;
  const what = `saving the attachments on ${target.label}`;
  const output = await runScript(script, target.ssh, undefined, what);
  if (output === null) throw new Error(`${what} failed`);
  return output.trimEnd().split("\n");
}
