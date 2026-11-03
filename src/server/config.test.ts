import { expect, test } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Config,
  DEFAULT_CONFIG,
  parseConfig,
  watchConfig,
} from "./config.ts";

test("config.yaml sets max-width in pixels, or none for the full window", () => {
  expect(parseConfig("max-width: 1800\n")).toEqual({ maxWidth: 1800 });
  expect(parseConfig("max-width: none\n")).toEqual({ maxWidth: null });
  // A missing key keeps its default, and a file of comments sets nothing.
  expect(parseConfig("# nothing yet\n")).toEqual(DEFAULT_CONFIG);
  expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
});

test("a bad value, an unknown key, or a broken file is refused with each problem", () => {
  expect(() => parseConfig("max-width: 0")).toThrow("max-width must be");
  expect(() => parseConfig("max-width: wide")).toThrow('not "wide"');
  expect(() => parseConfig("max-width: 12.5")).toThrow("max-width must be");
  expect(() => parseConfig("max_width: 1600\nmax-width: -1")).toThrow(
    /unknown key "max_width"; max-width must be/,
  );
  expect(() => parseConfig("- 1600")).toThrow("must hold keys");
  expect(() => parseConfig("max-width: [1")).toThrow();
});

test("the watch applies each change, keeps the last good config on errors, and takes a missing file as the defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  const file = join(dir, "config.yaml");
  const seen: [Config, string | null][] = [];
  const last = () => seen.at(-1);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
  };
  await Bun.write(file, "max-width: 1800\n");
  const stop = watchConfig(
    file,
    (config, error) => seen.push([config, error]),
    20,
  );
  try {
    // The first read happens at once.
    expect(last()).toEqual([{ maxWidth: 1800 }, null]);

    // Editors save by writing a new file and renaming it over the old one.
    await Bun.write(`${file}.tmp`, "max-width: none\n");
    await rename(`${file}.tmp`, file);
    await until(() => last()?.[0].maxWidth === null);
    expect(last()).toEqual([{ maxWidth: null }, null]);

    await Bun.write(file, "max-width: wide\n");
    await until(() => last()?.[1] !== null);
    expect(last()?.[0]).toEqual({ maxWidth: null });
    expect(last()?.[1]).toStartWith(`${file}: max-width must be`);

    await rm(file);
    await until(() => last()?.[1] === null);
    expect(last()).toEqual([DEFAULT_CONFIG, null]);
  } finally {
    stop();
    await rm(dir, { recursive: true, force: true });
  }
});
