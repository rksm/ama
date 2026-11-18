// A stand-in for `herdr remote-api-bridge` behind an SSH prefix, for the
// tests of the import: it answers session.snapshot with the snapshot in the
// file that its first argument names. The client's command comes after it.

const request = JSON.parse((await Bun.stdin.text()).split("\n")[0] ?? "{}");
const snapshot = await Bun.file(process.argv[2] ?? "").json();
console.log(
  JSON.stringify(
    request.method === "session.snapshot"
      ? { id: request.id, result: { type: "session_snapshot", snapshot } }
      : { id: request.id, error: { code: "unknown", message: request.method } },
  ),
);
