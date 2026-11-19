import { afterAll, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PageStreams } from "../server/page-streams.ts";
import { readLog } from "./apply.ts";
import { evalCommand, serveEval, serverSocket } from "./eval.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ama-eval-")));
const env = {
  AMA_STATE_DIR: join(root, "state"),
  AMA_RUNTIME_DIR: join(root, "run"),
};
const service = { unit: "none.service", url: "http://127.0.0.1:4799" };
const live = { hits: 41, pages: new PageStreams() };
const stop = await serveEval(serverSocket(env, "4799"), live, env);
const file = join(root, "probe.ts");

afterAll(() => {
  stop();
  rmSync(root, { recursive: true, force: true });
});

/** Runs ama live eval on the file, and returns its exit code and output. */
async function evaluate(source: string, component = "server") {
  await writeFile(file, source);
  const lines: string[] = [];
  const errors = spyOn(console, "error").mockImplementation((line) => {
    lines.push(line);
  });
  try {
    const code = await evalCommand(component, file, service, env, (line) =>
      lines.push(line),
    );
    return { code, text: lines.join("\n") };
  } finally {
    errors.mockRestore();
  }
}

test("a module gets the live object, and a changed module runs as it is now", async () => {
  expect(statSync(dirname(serverSocket(env, "4799"))).mode & 0o777).toBe(0o700);
  const first = await evaluate(
    "export default (live) => ({ hits: ++live.hits });\n",
  );
  expect(first).toEqual({ code: 0, text: '{\n  "hits": 42\n}' });
  const second = await evaluate(
    "export default async (live) => [live.hits, 'changed'];\n",
  );
  expect(JSON.parse(second.text)).toEqual([42, "changed"]);
  expect(live.hits).toBe(42);
});

test("a changed module behind a symlink runs as it is now", async () => {
  // Bun keeps a module by its real path.
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "link"));
  const linked = join(root, "link", "probe.ts");
  const run = async (source: string) => {
    await writeFile(linked, source);
    return evalCommand("server", linked, service, env, () => {});
  };
  await run("export default () => 'before';\n");
  await run("export default () => 'after';\n");
  expect((await readLog(env)).at(-1)).toMatchObject({
    file: linked,
    detail: '"after"',
  });
});

test("an error in the module comes back as the answer, and the server takes the next one", async () => {
  const thrown = await evaluate(
    "export default () => { throw new Error('broken on purpose'); };\n",
  );
  expect(thrown.code).toBe(1);
  expect(thrown.text).toContain("broken on purpose");
  expect(thrown.text).toContain(file);
  expect((await evaluate("export default 1;\n")).text).toContain(
    "has no default export that is a function",
  );
  expect((await evaluate("export default (\n")).code).toBe(1);
  const cycle = await evaluate(
    "export default () => { const a = {}; a.a = a; return a; };\n",
  );
  expect(cycle.text).toContain("JSON");
  expect(await evaluate("export default () => {};\n")).toEqual({
    code: 0,
    text: "null",
  });
});

test("the log keeps each evaluation with its file, its text, and its result", async () => {
  const source = "export default () => 'logged';\n";
  await evaluate(source);
  const entry = (await readLog(env)).at(-1);
  expect(entry).toMatchObject({
    kind: "eval",
    component: "server",
    file,
    source,
    result: "ok",
    detail: '"logged"',
  });
  await evaluate("export default () => { throw new Error('logged too'); };\n");
  expect((await readLog(env)).at(-1)).toMatchObject({ result: "error" });
});

test("eval names an unknown component and a page that is not open, and says when no server listens", async () => {
  const module = "export default () => 1;\n";
  expect((await evaluate(module, "runner")).text).toContain(
    "no component runner",
  );
  expect((await evaluate(module, "page/gone")).text).toContain(
    "no open page gone",
  );
  expect((await readLog(env)).at(-1)).toMatchObject({
    component: "page/gone",
    result: "error",
  });
  // A page's module imports only types, also without "import type".
  const typed = "import { T } from './t.ts';\nexport default (l: T) => l;\n";
  expect((await evaluate(typed, "page/gone")).text).toContain(
    "no open page gone",
  );
  const valued = "import { x } from './x.ts';\nexport default () => x;\n";
  expect((await evaluate(valued, "page/gone")).text).toContain(
    "this one imports ./x.ts",
  );
  await expect(
    evalCommand(
      "server",
      file,
      { ...service, url: "http://127.0.0.1:4798" },
      env,
      () => {},
    ),
  ).rejects.toThrow("the server takes no evaluation at");
});
