// A fake harness whose compaction lasts until a file exists, for the check
// of a harness switch that waits for its compaction (test/keys-switch.ts).
// It runs the fake harness with the arguments after the file, and turns each
// prompt "/compact" into the fake's step "hold <file>":
//
//   bun fake-slow-compact.ts <file> <fake-harness.ts> [its arguments]

const [file, ...fake] = Bun.argv.slice(2);
const child = Bun.spawn([process.execPath, ...fake], {
  stdin: "pipe",
  stdout: "inherit",
  stderr: "inherit",
});
for await (const line of console) {
  child.stdin.write(
    `${line.replace('"text":"/compact"', `"text":${JSON.stringify(`hold ${file}`)}`)}\n`,
  );
  child.stdin.flush();
}
child.stdin.end();
process.exit(await child.exited);
