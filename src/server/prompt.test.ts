import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HerdrAgent,
  HerdrError,
  shellQuote,
  type Target,
} from "../herdr/client.ts";
import type { ActionClient } from "./actions.ts";
import {
  fileName,
  promptParts,
  readPrompt,
  saveAttachments,
  sendPrompt,
} from "./prompt.ts";
import { Store } from "./state.ts";

const local: Target = { id: "local", label: "storm", ssh: null };
// The tests send it no images: those would go over SSH.
const remote: Target = { id: "m1", label: "agent-1", ssh: ["ssh", "agent-1"] };

const dir = mkdtempSync(join(tmpdir(), "prompt-images-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const dataUrl = (bytes: Buffer, type = "image/png") =>
  `data:${type};base64,${bytes.toString("base64")}`;
/** Bytes of the size that start as a PNG. */
const pngOfSize = (size: number) =>
  Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(size - 8)]);

function agent(pane_id: string, patch: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id,
    workspace_id: pane_id.split(":")[0] ?? "",
    tab_id: `${pane_id.split(":")[0]}:t1`,
    agent: "claude",
    agent_status: "idle",
    state_change_seq: 1,
    ...patch,
  };
}

/** Agents w1:p1, which is idle, and w1:p2, which is blocked, here, and wJ:pK on agent-1. */
function setup() {
  const store = new Store(7, [local, remote]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "herdr", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: [agent("w1:p1"), agent("w1:p2", { agent_status: "blocked" })],
  });
  store.applySnapshot("m1", {
    workspaces: [{ workspace_id: "wJ", label: "remote", number: 1 }],
    tabs: [{ tab_id: "wJ:t1", label: "1" }],
    agents: [agent("wJ:pK")],
  });
  const folder = mkdtempSync(join(dir, "images-"));
  const calls: unknown[][] = [];
  const client = {
    async promptAgent(target, pane, text) {
      calls.push(["prompt", target.id, pane, text]);
    },
    async sendKeys(target, pane, keys) {
      calls.push(["keys", target.id, pane, keys]);
    },
    async pasteText(target, pane, text) {
      calls.push(["paste", target.id, pane, text]);
    },
  } as ActionClient;

  /** Posts the body to <machine>/<pane>/prompt. */
  async function send(agentPath: string, body: unknown) {
    const [machine = "", pane = ""] = agentPath.split("/");
    const req = new Request(
      `http://127.0.0.1:4780/api/agents/${agentPath}/prompt`,
      { method: "POST", body: JSON.stringify(body) },
    );
    const res = await sendPrompt(
      req,
      { timeout() {} },
      { machine, pane },
      store,
      [local, remote],
      client,
      { folder: shellQuote(folder), pauseMs: 0 },
    );
    return { status: res.status, json: await res.json() };
  }
  return { calls, client, folder, send };
}

test("a prompt without images reaches the agent as one agent.prompt, on this machine and on a saved one", async () => {
  const { calls, send } = setup();
  const text = "Fix the test.\nThen push.";
  expect((await send("local/w1:p1", { text })).status).toBe(200);
  // A machine is its ID or its label.
  expect((await send("agent-1/wJ:pK", { text: "go on" })).status).toBe(200);
  // Herdr's agent.prompt refuses a blocked agent itself.
  expect((await send("local/w1:p2", { text: "hi", images: [] })).status).toBe(
    200,
  );
  expect(calls).toEqual([
    ["prompt", "local", "w1:p1", text],
    ["prompt", "m1", "wJ:pK", "go on"],
    ["prompt", "local", "w1:p2", "hi"],
  ]);
});

test("each image goes in its placeholder's place as its own pasted path, and Enter follows a last image", async () => {
  const { calls, send } = setup();
  const images = [dataUrl(PNG), dataUrl(GIF, "image/gif")];
  const text = "Before [Image #2] middle [Image #1] end";
  expect((await send("local/w1:p1", { text, images })).status).toBe(200);
  const second = calls[1]?.[3] as string;
  const first = calls[3]?.[3] as string;
  expect(calls).toEqual([
    ["paste", "local", "w1:p1", "Before "],
    ["paste", "local", "w1:p1", second],
    ["paste", "local", "w1:p1", " middle "],
    ["paste", "local", "w1:p1", first],
    ["prompt", "local", "w1:p1", " end"],
  ]);
  expect(readFileSync(first)).toEqual(PNG);
  expect(readFileSync(second)).toEqual(GIF);

  calls.length = 0;
  await send("local/w1:p1", { text: "Look:[Image #1]", images: [images[0]] });
  expect(calls.map((call) => call[0])).toEqual(["paste", "paste", "keys"]);
  expect(calls[0]?.[3]).toBe("Look: ");
});

test("a prompt's pastes: text cut at the placeholders of its images, with a space next to each image", () => {
  expect(promptParts("a[Image #1]b [Image #2]", 2, [])).toEqual([
    { text: "a " },
    { image: 0 },
    { text: " b " },
    { image: 1 },
  ]);
  // A placeholder of no image is text, and text of only spaces goes.
  expect(promptParts("[Image #1] [Image #3] x", 1, [])).toEqual([
    { image: 0 },
    { text: " [Image #3] x" },
  ]);
  expect(promptParts("[Image #1] [Image #1]", 1, [])).toEqual([
    { image: 0 },
    { image: 0 },
  ]);
  expect(promptParts("just text", 0, [])).toEqual([{ text: "just text" }]);
  // A file's path goes into the text, apart from the words around it, and
  // a file without a placeholder goes first.
  expect(
    promptParts("Read [File #2],[Image #1]", 1, ["/a.pdf", "/b.txt"]),
  ).toEqual([{ text: "/a.pdf Read  /b.txt , " }, { image: 0 }]);
});

test("an image that no placeholder marks goes first as its own pasted path, then the text after a space", async () => {
  const { calls, folder, send } = setup();
  const images = [dataUrl(PNG), dataUrl(GIF, "image/gif")];
  const sent = await send("local/w1:p1", { text: "What broke?", images });
  expect(sent).toEqual({ status: 200, json: { ok: true } });
  const [first, second] = calls.map((call) => call[3] as string);
  expect(calls).toEqual([
    ["paste", "local", "w1:p1", first],
    ["paste", "local", "w1:p1", second],
    ["prompt", "local", "w1:p1", " What broke?"],
  ]);
  expect(first?.slice(0, folder.length + 1)).toBe(`${folder}/`);
  expect(first?.slice(folder.length + 1)).toMatch(/^[0-9a-f]{16}\/image\.png$/);
  expect(second).toMatch(/\/image\.gif$/);
  expect(readFileSync(first as string)).toEqual(PNG);
  expect(readFileSync(second as string)).toEqual(GIF);

  // Without text, Enter sends the images.
  calls.length = 0;
  await send("local/w1:p1", { text: " \n", images: [dataUrl(PNG)] });
  expect(calls.map((call) => call[0])).toEqual(["paste", "keys"]);
  expect(calls[1]).toEqual(["keys", "local", "w1:p1", ["enter"]]);
});

test("a file's path goes into the text in its placeholder's place, under the file's name", async () => {
  const { calls, folder, send } = setup();
  const pdf = Buffer.from("%PDF-1.4 OSPREY 19");
  const sent = await send("local/w1:p1", {
    text: "Read [File #1] now",
    files: [{ name: "Field report.pdf", url: dataUrl(pdf, "application/pdf") }],
  });
  expect(sent.status).toBe(200);
  const path =
    String(calls[0]?.[3])
      .split(" ")
      .find((w) => w.startsWith("/")) ?? "";
  expect(calls).toEqual([["prompt", "local", "w1:p1", `Read  ${path}  now`]]);
  expect(path.slice(0, folder.length + 1)).toBe(`${folder}/`);
  expect(path).toMatch(/\/[0-9a-f]{16}\/Field_report\.pdf$/);
  expect(readFileSync(path)).toEqual(pdf);
});

test("a file's name keeps its last part, with safe characters only", () => {
  expect(fileName("Field report (final).pdf")).toBe("Field_report__final_.pdf");
  expect(fileName("../../etc/passwd")).toBe("passwd");
  expect(fileName("C:\\Users\\me\\notes.txt")).toBe("notes.txt");
  expect(fileName(".bashrc")).toBe("bashrc");
  expect(fileName("..")).toBe("file");
  expect(fileName("")).toBe("file");
  expect(fileName(`${"x".repeat(200)}.csv`)).toHaveLength(100);
  // ama agent save would read a leading dash as an option.
  expect(fileName("-notes.txt")).toBe("notes.txt");
  expect(fileName(`${"x".repeat(50)}-.${"y".repeat(98)}`)).toBe("y".repeat(98));
});

test("a blocked agent gets no images: the paths would go into its dialog", async () => {
  const { calls, folder, send } = setup();
  const res = await send("local/w1:p2", { text: "hi", images: [dataUrl(PNG)] });
  expect(res.status).toBe(409);
  expect(calls).toEqual([]);
  expect(readdirSync(folder)).toEqual([]);
});

test("a bad prompt is refused before anything reaches the agent", async () => {
  const { calls, folder, send } = setup();
  const png = dataUrl(PNG);
  for (const body of [
    { text: "" },
    { text: "   " },
    { text: 42 },
    {},
    "text",
    null,
    { text: "x".repeat(20_001) },
    { text: "x".repeat(20_001), images: [png] },
    { text: "ok\u001b[201~rm -rf ~\r" }, // ends the paste and sends keys
    { text: "bell\u0007", images: [png] },
    { text: "c1\u009b" },
    { text: "", images: [] },
    { text: "hi", images: png },
    { text: "hi", images: null },
    { text: "hi", images: Array(11).fill(png) },
    { text: "hi", images: [png, 42] },
    { text: "hi", files: [{ name: "a.pdf", url: "nope" }] },
    { text: "hi", files: [{ url: png }] },
    { text: "hi", files: png },
    { text: "", files: [] },
    {
      text: "hi",
      images: Array(6).fill(png),
      files: Array(5).fill({ name: "a", url: png }),
    },
  ]) {
    expect([body, (await send("local/w1:p1", body)).status]).toEqual([
      body,
      400,
    ]);
  }
  expect(calls).toEqual([]);
  expect(readdirSync(folder)).toEqual([]);
});

test("an image must be a data URL in base64 of a PNG, JPEG, GIF, or WebP, whatever type the URL names", () => {
  const extension = (url: string) => {
    const prompt = readPrompt({ text: "", images: [url] });
    return typeof prompt === "string"
      ? prompt
      : prompt.images[0]?.name.replace("image.", "");
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  const webp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1");
  expect(extension(dataUrl(PNG, "image/jpeg"))).toBe("png");
  expect(extension(dataUrl(jpeg, "application/octet-stream"))).toBe("jpg");
  expect(extension(dataUrl(Buffer.from("GIF87a....", "latin1")))).toBe("gif");
  expect(extension(dataUrl(webp, ""))).toBe("webp");

  const notImage = "image 1 must be a PNG, JPEG, GIF, or WebP image";
  expect(extension(dataUrl(Buffer.from("<svg></svg>")))).toBe(notImage);
  expect(extension(dataUrl(Buffer.from("RIFF\x10\x00\x00\x00WAVE")))).toBe(
    notImage,
  );
  expect(extension(dataUrl(Buffer.from("BM\x00\x00")))).toBe(notImage);
  const notDataUrl = "image 1 must be a data URL in base64";
  expect(extension(`data:image/png,${PNG.toString("latin1")}`)).toBe(
    notDataUrl,
  );
  expect(extension("https://example.com/a.png")).toBe(notDataUrl);
});

test("an image may have 16 MB, and the images 32 MB in all", () => {
  const MB = 1024 * 1024;
  const prompt = (...sizes: number[]) =>
    readPrompt({
      text: "",
      images: sizes.map((size) => dataUrl(pngOfSize(size))),
    });
  expect(typeof prompt(16 * MB)).toBe("object");
  expect(prompt(16 * MB + 1)).toBe("image 1 must be at most 16 MB");
  expect(typeof prompt(16 * MB, 16 * MB)).toBe("object");
  expect(prompt(16 * MB, 16 * MB, 8)).toBe(
    "the attachments must be at most 32 MB in all",
  );
});

test("the attachments are saved for Robert's user alone, each in a folder of its own, and those older than a day go", async () => {
  const folder = join(dir, "saved");
  // A folder that others could read gets closed.
  mkdirSync(folder, { mode: 0o755 });
  const old = join(folder, "old.png");
  const recent = join(folder, "recent.png");
  const oldFolder = join(folder, "0123456789abcdef");
  mkdirSync(oldFolder);
  const oldFile = join(oldFolder, "notes.txt");
  for (const file of [old, recent, oldFile]) writeFileSync(file, PNG);
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const path of [old, oldFile, oldFolder])
    utimesSync(path, twoDaysAgo, twoDaysAgo);
  // A large image takes several lines of base64.
  const large = pngOfSize(100_000);
  large.fill(0xab, 8);

  const paths = await saveAttachments(
    local,
    [
      { name: "image.png", bytes: large },
      { name: "Field_report.pdf", bytes: GIF },
    ],
    shellQuote(folder),
  );
  expect(paths).toHaveLength(2);
  expect(paths[1]).toMatch(/\/[0-9a-f]{16}\/Field_report\.pdf$/);
  expect(readFileSync(paths[0] as string)).toEqual(large);
  expect(readFileSync(paths[1] as string)).toEqual(GIF);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  for (const path of paths) {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
  }
  const own = paths.map((p) => p.slice(folder.length + 1).split("/")[0] ?? "");
  expect(readdirSync(folder).sort()).toEqual([...own, "recent.png"].sort());
});

test("a failed save or a Herdr error comes back with its message", async () => {
  // The image folder lies under a file, so mkdir fails.
  const file = join(dir, "a-file");
  writeFileSync(file, "");
  const image = { name: "image.png", bytes: PNG };
  await expect(
    saveAttachments(local, [image], shellQuote(join(file, "files"))),
  ).rejects.toThrow("saving the attachments on storm failed (2): mkdir:");

  const { client, send } = setup();
  client.promptAgent = async () => {
    throw new HerdrError("agent_blocked", "agent w1:p1 is blocked");
  };
  expect(await send("local/w1:p1", { text: "hi" })).toEqual({
    status: 502,
    json: { error: "agent_blocked: agent w1:p1 is blocked" },
  });
});
