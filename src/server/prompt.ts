// POST /api/agents/<machine>/<pane>/prompt {text, images}: types a prompt
// into the agent and presses Enter. `images` is an optional list of data
// URLs, from a paste or a drop on the page. The placeholder [Image #k] in
// the text marks where image k goes (src/view/images.ts).
//
// Herdr's API takes no images, so the server does what Herdr's own client
// does when you paste an image into a remote pane: it saves each image as a
// file on the agent's machine and pastes the file's path. Claude Code and
// Codex turn such a paste into an attached image at the cursor, and Pi's
// model reads the file. So the server pastes the text up to a placeholder,
// then that image's path, and so on. docs/images.org holds the research on
// each agent.

import { randomBytes } from "node:crypto";
import { runScript } from "../conversation/read.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import { placeholder, splitPlaceholders } from "../view/images.ts";
import { type ActionClient, findAgent, sendingTo } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** A checked prompt: its text, and each image with the file extension of its type. */
export interface Prompt {
  text: string;
  images: { extension: string; bytes: Buffer }[];
}

const MAX_PROMPT_LENGTH = 20_000;
/** Herdr's own client takes as many images, as large. */
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** server.ts sizes its request body limit for this. */
const MAX_IMAGES_BYTES = 32 * 1024 * 1024;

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
 * The folder for the images on the agent's machine, as a shell word. Herdr's
 * client keeps its pasted images in herdr-clipboard-images-<uid> next to it.
 */
const IMAGE_FOLDER = `"\${TMPDIR:-/tmp}/herdr-dashboard-images-$(id -u)"`;

/** Handles the route. The caller has checked the request's Host and Origin. */
export async function sendPrompt(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  // Tests save the images to a folder of their own, without the pause.
  options = { folder: IMAGE_FOLDER, pauseMs: IMAGE_PAUSE_MS },
): Promise<Response> {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const prompt = readPrompt(await req.json().catch(() => undefined));
  if (typeof prompt === "string") return errorResponse(400, prompt);
  const { target } = found;
  const { pane } = path;
  const { text, images } = prompt;
  if (images.length) {
    // agent.prompt refuses a blocked agent, but pane.send_input does not:
    // the paths would go into the agent's dialog.
    if (found.agent.herdr.agent_status === "blocked") {
      return errorResponse(409, "the agent waits on a dialog; answer it first");
    }
    // Saving the images over SSH, and the pauses, can outlast Bun's 10 s
    // limit for a request without traffic.
    server.timeout(req, 0);
  }
  return sendingTo(target, pane, async () => {
    try {
      const files = images.length
        ? await saveImages(target, images, options.folder)
        : [];
      const parts = promptParts(text, images.length);
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1;
        if ("text" in part) {
          // agent.prompt presses Enter after its paste.
          if (last) await client.promptAgent(target, pane, part.text);
          else await client.pasteText(target, pane, part.text);
        } else {
          await client.pasteText(target, pane, files[part.image] ?? "");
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
 * The pastes of a prompt with `count` images: its text, cut at each
 * placeholder [Image #k] of an image, with image k-1 in its place. Codex
 * attaches a path only when its paste holds nothing else, so each image
 * gets its own paste. An image that no placeholder marks goes first, as
 * from a page that sends no placeholders. Text next to an image gets a
 * space there, as Pi keeps a pasted path as text, and text of only spaces
 * goes.
 */
export function promptParts(text: string, count: number): Part[] {
  const split = splitPlaceholders(text);
  const isImage = (p: string | number): p is number =>
    typeof p === "number" && p >= 1 && p <= count;
  const marked = new Set(split.filter(isImage));
  const parts: Part[] = [];
  for (let k = 1; k <= count; k++)
    if (!marked.has(k)) parts.push({ image: k - 1 });
  let pending = "";
  const flush = () => {
    if (pending.trim()) parts.push({ text: pending });
    pending = "";
  };
  for (const part of split) {
    if (isImage(part)) {
      flush();
      parts.push({ image: part - 1 });
    } else {
      pending += typeof part === "string" ? part : placeholder(part);
    }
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
  const { text, images = [] } = (body ?? {}) as Record<string, unknown>;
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
  if (!Array.isArray(images) || images.length > MAX_IMAGES) {
    return `images must be a list of at most ${MAX_IMAGES} data URLs`;
  }
  if (!text.trim() && !images.length) return "send a text or an image";
  const read: Prompt["images"] = [];
  let total = 0;
  for (const [i, url] of images.entries()) {
    const header =
      typeof url === "string" ? /^data:[^,]*;base64,/.exec(url) : null;
    if (!header) return `image ${i + 1} must be a data URL in base64`;
    // The type that the data URL names may be wrong, so the bytes tell.
    const bytes = Buffer.from(url.slice(header[0].length), "base64");
    const extension = imageExtension(bytes);
    if (!extension) {
      return `image ${i + 1} must be a PNG, JPEG, GIF, or WebP image`;
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      return `image ${i + 1} must be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
    }
    total += bytes.length;
    read.push({ extension, bytes });
  }
  if (total > MAX_IMAGES_BYTES) {
    return `the images must be at most ${MAX_IMAGES_BYTES / 1024 / 1024} MB in all`;
  }
  return { text, images: read };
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
 * Saves the images as files in `folder`, a shell word, on the target's
 * machine, and returns their absolute paths. Only Robert's user can read
 * them, and files older than a day go, as in Herdr's own client.
 * lessismore: runScript's 30 s limit covers the upload too, so 32 MB of
 * images need about 1.5 MB/s to a saved machine. Revisit when a save over
 * SSH runs out of time.
 */
export async function saveImages(
  target: Target,
  images: Prompt["images"],
  folder: string,
): Promise<string[]> {
  // The script writes each file from a here-document, in lines of base64 as
  // base64 itself writes them. The end mark holds a "-", which base64 never
  // writes, so no line of data can end the here-document.
  const files = images.map(({ extension, bytes }) => {
    const file = `"$d/${randomBytes(8).toString("hex")}.${extension}"`;
    return `base64 -d > ${file} <<'IMAGE-END' || exit 2
${bytes.toString("base64").replace(/.{76}/g, "$&\n")}
IMAGE-END
printf '%s\\n' ${file}`;
  });
  // The chmod fails on a folder that another user made, so the script
  // stops there.
  const script = `umask 077
d=${folder}
mkdir -p "$d" && chmod 700 "$d" || exit 2
find "$d" -type f -mmin +1440 -delete
${files.join("\n")}
`;
  const what = `saving the images on ${target.label}`;
  const output = await runScript(script, target.ssh, undefined, what);
  if (output === null) throw new Error(`${what} failed`);
  return output.trimEnd().split("\n");
}
