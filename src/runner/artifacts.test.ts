import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactsIn } from "../shared/artifacts.ts";
import { artifactFile, buildPage, showCommand } from "./artifacts.ts";
import { agentDir, sessionPaths } from "./paths.ts";

/** A PNG of one pixel. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const base64 = (text: string) => Buffer.from(text).toString("base64");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-artifacts-test-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, content: string | Buffer) => {
  const file = join(dir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  return file;
};

test("a page gets the local files that it names, and keeps the rest", async () => {
  write("img/plot.png", PNG);
  write("font.woff2", "font");
  write("app.js", "console.log('app')");
  write("css/style.css", 'body { background: url("../img/plot.png") }');
  const page = write(
    "index.html",
    `<!doctype html><html><head><title> Test
  times </title>
<link rel="stylesheet" href="css/style.css">
<style>@font-face { font-family: x; src: url(font.woff2) }</style>
<script src='app.js'></script>
<script src="https://cdn.example.com/chart.js"></script>
<link rel="stylesheet" href="//cdn.example.com/chart.css">
<img src="http://example.com/old.png">
</head><body>
<img src=img/plot.png alt="plot">
<img src="${join(dir, "img", "plot.png")}">
<img src="gone.png">
<a href="img/plot.png">the plot</a>
<img src="data:image/gif;base64,R0lG">
<script>const tag = "<img src='{{name}}.png'>";</script>
</body></html>`,
  );
  const { html, title, warnings } = await buildPage(page, undefined);
  expect(title).toBe("Test times");
  // The stylesheet's url() counts from the stylesheet's folder.
  expect(html).toContain(
    `href="data:text/css;base64,${base64(`body { background: url("${PNG_URL}") }`)}"`,
  );
  expect(html).toContain(`url("data:font/woff2;base64,${base64("font")}")`);
  expect(html).toContain(
    `src="data:text/javascript;charset=utf-8;base64,${base64("console.log('app')")}"`,
  );
  expect(html.split(`<img src="${PNG_URL}"`)).toHaveLength(3);
  // A link opens a page, a data URL is in the page already, and script code
  // names no file.
  expect(html).toContain('<a href="img/plot.png">');
  expect(html).toContain('src="data:image/gif;base64,R0lG"');
  expect(html).toContain("src='{{name}}.png'");
  expect(html).toContain('<img src="gone.png">');
  // A remote URL loads when the page shows, over https only.
  expect(html).toContain('src="https://cdn.example.com/chart.js"');
  expect(html).toContain('href="https://cdn.example.com/chart.css"');
  expect(html).toContain('<img src="http://example.com/old.png">');
  expect(warnings).toEqual([
    "http://example.com/old.png does not load: a page loads only https URLs. Use https, or download the file and name it instead.",
    "gone.png names no file, so it stays as it is",
  ]);
});

test("a picture becomes a page of its own", async () => {
  const picture = write("shot.png", PNG);
  const { html, title } = await buildPage(picture, "A <shot>");
  expect(title).toBe("A <shot>");
  expect(html).toContain(`<img src="${PNG_URL}" alt="A &lt;shot&gt;">`);
  expect(html).toContain("<title>A &lt;shot&gt;</title>");
});

test("ama show takes only an HTML page or a picture", async () => {
  const notes = write("notes.txt", "notes");
  await expect(buildPage(notes, undefined)).rejects.toThrow(
    "ama show takes an HTML page (.html) or a picture",
  );
  await expect(buildPage(join(dir, "none.html"), undefined)).rejects.toThrow(
    "is no file",
  );
});

test("ama show saves the page in the agent's folder and prints its marker", async () => {
  const env = {
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_SESSION: "s1",
    AMA_AGENT: "quiet-otter-k7m2x",
  };
  const folder = agentDir(sessionPaths("s1", env), "quiet-otter-k7m2x");
  mkdirSync(folder, { recursive: true });
  const page = write("index.html", "<title>T</title><p>hi</p>");
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => {
    printed.push(String(line));
  });
  try {
    expect(await showCommand([page], env)).toBe(0);
    // The same page has the same ID.
    expect(await showCommand([page, "--title", "Again"], env)).toBe(0);
  } finally {
    log.mockRestore();
  }
  const [first, second] = printed.flatMap(artifactsIn);
  expect(first).toEqual({
    agent: "quiet-otter-k7m2x",
    id: expect.stringMatching(/^[0-9a-f]{16}$/),
    title: "T",
  });
  expect(second?.id).toBe(first?.id ?? "");
  expect(second?.title).toBe("Again");
  expect(readFileSync(artifactFile(folder, first?.id ?? ""), "utf8")).toBe(
    "<title>T</title><p>hi</p>",
  );
});

test("ama show refuses outside an agent of ama", async () => {
  const page = write("index.html", "<p>hi</p>");
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const env = { AMA_STATE_DIR: dir, AMA_RUNTIME_DIR: dir };
    expect(await showCommand([page], env)).toBe(1);
    expect(await showCommand([], env)).toBe(2);
    expect(await showCommand([page], { ...env, AMA_AGENT: "gone" })).toBe(1);
  } finally {
    error.mockRestore();
  }
});
