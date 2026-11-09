// The Herdr sessions the dashboard follows: this machine plus every enabled
// saved machine from `herdr machine list`.

import { mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { errorMessage, type Target } from "./client.ts";

/** Session names go into a command line, so allow only plain names. */
export function checkSessionName(name: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name))
    throw new Error(`invalid Herdr session name: ${JSON.stringify(name)}`);
  return name;
}

export function localTarget(session?: string): Target {
  return {
    id: "local",
    label: hostname(),
    session: session === undefined ? undefined : checkSessionName(session),
    ssh: null,
  };
}

interface SavedMachine {
  id: string;
  label: string;
  target: string;
  session: string;
  enabled: boolean;
}

export async function savedMachineTargets(): Promise<Target[]> {
  const proc = Bun.spawn(["herdr", "machine", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`herdr machine list failed: ${err.trim()}`);
  const machines = JSON.parse(out) as SavedMachine[];
  return machines
    .filter((m) => m.enabled)
    .flatMap((m) => {
      try {
        const session = checkSessionName(m.session);
        return [
          { id: m.id, label: m.label, session, ssh: sshPrefix(m.target) },
        ];
      } catch (err) {
        console.error(
          `skipping saved machine ${m.label}: ${errorMessage(err)}`,
        );
        return [];
      }
    });
}

/**
 * The SSH command prefix for a saved machine. The Herdr client and the AI
 * module both run their remote commands through it.
 *
 * BatchMode keeps SSH from ever prompting. Connection sharing lets every
 * request reuse one login. The keepalive ends a subscription when the
 * machine goes away, so the dashboard notices and reconnects.
 */
export function sshPrefix(sshTarget: string): string[] {
  // A target that starts with "-" would turn into an SSH option.
  if (!sshTarget || sshTarget.startsWith("-"))
    throw new Error(`invalid SSH target: ${JSON.stringify(sshTarget)}`);
  return [
    "ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPath=${controlDir()}/%C`,
    "-o",
    "ControlPersist=600",
    sshTarget,
  ];
}

/** A saved machine's SSH target, which sshPrefix puts last. Null for this machine. */
export function sshTarget(target: Target): string | null {
  return target.ssh?.at(-1) ?? null;
}

/**
 * Our own directory for SSH control sockets, so the dashboard never shares a
 * master with Robert's SSH setup.
 *
 * macOS allows socket paths of at most 104 bytes, and SSH first binds the
 * socket under a name 17 bytes longer than ControlPath. macOS has no
 * XDG_RUNTIME_DIR, and its $TMPDIR is too long for that, so the sockets go
 * into ~/.ssh there.
 */
function controlDir(): string {
  const dir = process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "herdr-dashboard-ssh")
    : join(homedir(), ".ssh", "herdr-dashboard");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
