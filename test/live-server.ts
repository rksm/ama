// The dashboard of test/keys-live.ts as a process of its own, so that the
// check can restart it, also on changed code. The check runs it from a copy
// of the repo's src/ and test/, with NODE_ENV=production, as the service
// runs. It stops on SIGTERM, as at a restart of the service.
//
// Usage: bun test/live-server.ts SESSION DIR PORT

import { startTestDashboard } from "./browser.ts";

const [session, dir, port] = process.argv.slice(2);
if (!session || !dir || !port) throw new Error("give SESSION DIR PORT");
const dashboard = await startTestDashboard(
  { target: { id: "local", label: "local", session, ssh: null }, dir },
  Number(port),
);
process.on("SIGTERM", async () => {
  await dashboard.stop();
  process.exit(0);
});
