// The harnesses at the versions that flake.lock pins (the input llm-agents),
// for the live checks, which run them through Robert's wrappers of them.
import { chmod, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname;

/** The path of the package that flake.lock pins for a harness. */
export async function pinned(pkg: string): Promise<string> {
  const build = Bun.spawn(
    [
      "nix",
      "build",
      "--no-link",
      "--print-out-paths",
      "--inputs-from",
      REPO,
      `llm-agents#${pkg}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (code !== 0) throw new Error(`nix build llm-agents#${pkg}: ${err}`);
  return out.trim();
}

/**
 * The command that runs the pinned binary as Robert runs the installed one:
 * a copy of his wrapper with the pinned binary in its exec line, or the
 * pinned binary itself where the installed command is no such wrapper.
 */
export async function command(
  pkg: string,
  bin: string,
  dir: string,
): Promise<string> {
  const binary = join(await pinned(pkg), "bin", bin);
  const installed = Bun.which(bin);
  if (!installed) return binary;
  const script = await readFile(await realpath(installed), "utf8").catch(
    () => "",
  );
  const exec = /^(exec (?:-a "\$0" )?)"\/nix\/store\/[^"]+"/m;
  if (!script.startsWith("#!") || !exec.test(script)) return binary;
  const wrapper = join(dir, bin);
  await writeFile(wrapper, script.replace(exec, `$1"${binary}"`));
  await chmod(wrapper, 0o755);
  return wrapper;
}
