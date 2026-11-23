import { expect, test } from "bun:test";
import { testsNextTo } from "./gate.ts";

test("the gate runs the tests next to the changed files that exist", () => {
  const exists = (file: string) =>
    ["src/a/one.test.ts", "src/a/two.test.ts", "src/b/three.test.ts"].includes(
      file,
    );
  expect(
    testsNextTo(
      [
        "src/a/one.ts",
        "src/a/one.test.ts",
        "src/a/two.test.ts",
        "src/b/four.ts",
        "src/page/style.css",
        "BRIEF.org",
      ],
      exists,
    ),
  ).toEqual(["src/a/one.test.ts", "src/a/two.test.ts"]);
});
