// A stand-in for the runner's logic in holder.test.ts. It reads the holder's
// hello and writes it to <dir>/<name>-<n>.json, for its n-th start under that
// name. Then it starts the harness `sleep 600` when the holder holds none,
// says ready, also says done when the file <dir>/stop is there, and exits.
// With "broken", it exits with code 1 before it says ready, as a logic whose
// code broke, and with "once" each start but its first does.
//
// Run: bun holder-logic.ts <dir> <name> [once | broken]

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lines } from "../lines.ts";

const [dir = "", name = "", mode] = process.argv.slice(2);
const starts = readdirSync(dir).filter((f) => f.startsWith(`${name}-`));
const first = await lines(Bun.stdin.stream()).next();
const hello = JSON.parse(first.value as string);
writeFileSync(
  join(dir, `${name}-${starts.length + 1}.json`),
  String(first.value),
);
if (mode === "broken" || (mode === "once" && starts.length > 0)) {
  process.exit(1);
}
const out: object[] = [];
const send = (message: object) => out.push(message);
if (!hello.harness) {
  send({
    type: "spawn",
    spec: {
      argv: [Bun.which("sleep") ?? "sleep", "600"],
      cwd: dir,
      env: {},
      fixed: [],
    },
  });
}
send({ type: "ready" });
if (existsSync(join(dir, "stop"))) send({ type: "done" });
// Out before the exit, which a read of stdin would hold off.
await Bun.write(Bun.stdout, out.map((m) => `${JSON.stringify(m)}\n`).join(""));
process.exit(0);
