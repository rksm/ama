// `ama show FILE`: an agent shows an HTML page or a picture inside its
// conversation (src/shared/artifacts.ts, BRIEF.org, "Artifacts"). The command
// makes the file one page that needs no local file: each local file that the
// page names, such as an image, a script, a stylesheet, or a font, goes into
// it as a data URL. So the page shows on any machine, also after the files
// moved. A remote https URL stays, and the page loads it when it shows. The
// command saves the page in the agent's folder, which keeps it until a
// Forget, and prints the marker that the conversation page finds in the
// output.

import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ARTIFACT_ID, markerLine } from "../shared/artifacts.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentDir, type Env, sessionName, sessionPaths } from "./paths.ts";

/** The folder in an agent's folder that holds its artifacts, one file each. */
const ARTIFACTS = "artifacts";

/** The largest page, with its files in it. A data URL takes 4/3 of its file. */
const MAX_BYTES = 16 * 1024 * 1024;

/** The file of an artifact in the agent's folder. */
export function artifactFile(dir: string, id: string): string {
  if (!ARTIFACT_ID.test(id))
    throw new Error(`bad artifact ID ${JSON.stringify(id)}`);
  return join(dir, ARTIFACTS, `${id}.html`);
}

/** Runs `ama show`. Returns the exit code. */
export async function showCommand(args: string[], env: Env): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (err) {
    console.error(
      `ama show: ${errorMessage(err)}\nRun ama --help for the usage.`,
    );
    return 2;
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    console.error("ama show: give one file: an HTML page or a picture");
    return 2;
  }
  try {
    const agent = env.AMA_AGENT;
    if (!agent) {
      throw new Error(
        "only an agent that ama runs can show a page: $AMA_AGENT is not set",
      );
    }
    const dir = agentDir(sessionPaths(sessionName(undefined, env), env), agent);
    await stat(dir).catch(() => {
      throw new Error(`no agent ${agent} in this machine's session`);
    });
    const page = await buildPage(resolve(positionals[0] ?? ""), values.title);
    const bytes = Buffer.byteLength(page.html);
    if (bytes > MAX_BYTES) {
      throw new Error(
        `the page takes ${megabytes(bytes)} with its files in it, and may take ${megabytes(MAX_BYTES)}: use smaller images`,
      );
    }
    const id = createHash("sha256")
      .update(page.html)
      .digest("hex")
      .slice(0, 16);
    const file = artifactFile(dir, id);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, page.html);
    for (const warning of page.warnings) console.log(`warning: ${warning}`);
    console.log(markerLine({ agent, id, title: page.title }));
    return 0;
  } catch (err) {
    console.error(`ama show: ${errorMessage(err)}`);
    return 1;
  }
}

function parse(args: string[]) {
  return parseArgs({
    args,
    options: { title: { type: "string" } },
    allowPositionals: true,
  });
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * The page of an HTML file, with its local files in it, or of a picture.
 * Exported for the tests.
 */
export async function buildPage(
  file: string,
  title: string | undefined,
): Promise<{ html: string; title: string; warnings: string[] }> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error(`${file} is no file`);
  const type = Bun.file(file).type;
  const warnings: string[] = [];
  if (type.startsWith("image/")) {
    const name = oneLine(title ?? basename(file));
    const src = await dataUrl(file);
    return {
      html: `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${escapeHtml(name)}</title>
<style>html,body{margin:0}img{display:block;max-width:100%;height:auto}</style>
</head><body><img src="${src}" alt="${escapeHtml(name)}"></body></html>
`,
      title: name,
      warnings,
    };
  }
  if (!type.startsWith("text/html")) {
    throw new Error(
      `${file} is ${type}: ama show takes an HTML page (.html) or a picture`,
    );
  }
  const text = await readFile(file, "utf8");
  const html = await inline(text, dirname(file), warnings);
  const own = text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
  return {
    html,
    title: oneLine(title ?? (own?.trim() || basename(file))),
    warnings,
  };
}

/** A title fits the marker's one line. */
const oneLine = (text: string) =>
  text.replace(/\s+/g, " ").trim().slice(0, 200) || "artifact";

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );

/**
 * Puts each local file that the HTML names into it: the values of src,
 * poster, and href, but a link's, and each CSS url(). A stylesheet first gets
 * its own url()s, from its folder. Exported for the tests.
 */
export async function inline(
  html: string,
  base: string,
  warnings: string[],
): Promise<string> {
  const withCss = await inlineCss(html, base, warnings);
  return replaceAsync(withCss, TAG, async ([tag, name = ""]) => {
    // A link goes to a page, which the frame opens in a tab, so its file stays.
    if (/^(a|area|base|form)$/i.test(name)) return tag;
    return replaceAsync(tag, ATTRIBUTE, async ([whole, start, ...value]) => {
      const url = await localUrl(
        value.find((v) => v !== undefined) ?? "",
        base,
        warnings,
      );
      return url === null ? whole : `${start}"${url}"`;
    });
  });
}

/** An HTML tag and its name. */
const TAG = /<([a-z][a-z0-9:-]*)\b[^>]*>/gi;
/** An attribute that names a file, with its value in double quotes, single quotes, or none. */
const ATTRIBUTE =
  /(\s(?:src|poster|href|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
/** A CSS url(), with its value in quotes or none. */
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]+))\s*\)/gi;

async function inlineCss(
  css: string,
  base: string,
  warnings: string[],
): Promise<string> {
  return replaceAsync(css, CSS_URL, async ([whole, ...value]) => {
    const url = await localUrl(
      value.find((v) => v !== undefined) ?? "",
      base,
      warnings,
    );
    return url === null ? whole : `url("${url}")`;
  });
}

/**
 * The URL that takes a value's place: the data URL of the local file that
 * it names, or https for a URL without a scheme. Null for a value that
 * stays: a data URL, an anchor, an https URL, an http URL, which gets a
 * warning, or a path that names no file, which gets one too.
 */
async function localUrl(
  value: string,
  base: string,
  warnings: string[],
): Promise<string | null> {
  const given = value.trim();
  // Script code in an attribute, as in a template, names no file.
  if (!given || /[${}<>]/.test(given) || given.startsWith("#")) return null;
  // The page's own address is the dashboard's, often http, which its frame
  // may not load from (src/server/artifacts.ts).
  if (given.startsWith("//")) return `https:${given}`;
  if (/^http:/i.test(given)) {
    warnings.push(
      `${given} does not load: a page loads only https URLs. Use https, or download the file and name it instead.`,
    );
    return null;
  }
  let path: string;
  if (/^file:/i.test(given)) {
    path = decodeURIComponent(new URL(given).pathname);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(given)) {
    // data:, blob:, mailto:, javascript:, and the like.
    return null;
  } else {
    const plain = given.replace(/[?#].*$/, "");
    try {
      path = decodeURIComponent(plain);
    } catch {
      path = plain;
    }
  }
  if (path === "~" || path.startsWith("~/"))
    path = join(homedir(), path.slice(1));
  const file = isAbsolute(path) ? path : resolve(base, path);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) {
    warnings.push(`${given} names no file, so it stays as it is`);
    return null;
  }
  if (Bun.file(file).type.startsWith("text/css")) {
    const css = await inlineCss(
      await readFile(file, "utf8"),
      dirname(file),
      warnings,
    );
    return `data:text/css;base64,${Buffer.from(css).toString("base64")}`;
  }
  return dataUrl(file);
}

async function dataUrl(file: string): Promise<string> {
  const type = Bun.file(file).type;
  return `data:${type};base64,${(await readFile(file)).toString("base64")}`;
}

/** String.replace with an async replacer, whose matches run one after another. */
async function replaceAsync(
  text: string,
  pattern: RegExp,
  replacer: (match: RegExpMatchArray) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    parts.push(text.slice(last, at), await replacer(match));
    last = at + match[0].length;
  }
  parts.push(text.slice(last));
  return parts.join("");
}
