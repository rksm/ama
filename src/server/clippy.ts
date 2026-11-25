// Clippy, the one agent that answers Robert about the app and acts in it
// for him, from a box over the frame's windows (CLIPPY.org). Its routes:
//
// - POST /api/clippy {}: starts Clippy on this machine, or answers with the
//   Clippy that runs. Answers {workspace, agentId, conversation}, as a fork
//   does, or the reason of a failed start.
// - POST /api/clippy/promote {}: makes Clippy an ordinary agent. The agent
//   runs on as it is, and the next start makes a new Clippy.
//
// The store keeps which agent is Clippy (Store.clippy), and the summaries
// file keeps it across restarts. Clippy runs while the store lists that
// agent. One start runs at a time, and it answers once the store lists the
// new agent, so a second start finds it: there is only ever one Clippy.
//
// Clippy runs in the workspace "clippy" and in the folder clippy/ of the
// dashboard's state folder. Each start writes its instructions there, the
// app's skill clippy, as AGENTS.md, which Codex and Pi read, and as
// CLAUDE.md, which points Claude Code to it. So they match the code that
// runs, and a harness that keeps memory by folder, as Claude Code does,
// remembers across Clippies.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SKILLS } from "../runner/skills.ts";
import { agentId } from "../shared/ids.ts";
import { conversationAddress } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import { started } from "./resume.ts";
import { startAgent } from "./start.ts";
import type { Store } from "./state.ts";

/** Clippy's workspace, by its ID, which is also its name. */
export const CLIPPY_WORKSPACE = "clippy";

/** The routes of Clippy, for one dashboard. */
export function clippyRoutes(options: {
  store: Store;
  targets: Target[];
  machines: Map<string, MachineClient>;
  save: () => void;
  /** Clippy's folder, clippy/ in the dashboard's state folder. */
  folder: string;
}) {
  const { store, targets, machines, save, folder } = options;
  /** The start that runs, which a second start waits for. */
  let starting: Promise<{ status: number; body: unknown }> | null = null;

  /** This machine, where Clippy runs. */
  const here = () => targets.find((t) => t.ssh === null);

  /** Clippy's agent while the store lists it. */
  function running() {
    const clippy = store.clippy();
    const agent = clippy && store.agent(clippy.target, clippy.agent);
    const target = agent && targets.find((t) => t.id === clippy.target);
    return agent && target ? { agent, target } : null;
  }

  async function startClippy(): Promise<{ status: number; body: unknown }> {
    const open = running();
    if (open) {
      const { target, agent } = open;
      return {
        status: 200,
        body: {
          workspace: agent.record.workspaceId,
          agentId: agent.record.id,
          conversation: conversationAddress(target.label, agent.record.id),
        },
      };
    }
    const target = here();
    const machine = target && machines.get(target.id);
    if (!target || !machine) {
      return { status: 502, body: { error: "this machine is not followed" } };
    }
    const { clippyProfile, profiles } = store.getConfig();
    const profile = profiles[clippyProfile];
    if (!profile) {
      return {
        status: 400,
        body: { error: `config.yaml names no profile ${clippyProfile}` },
      };
    }
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "AGENTS.md"), SKILLS.clippy ?? "");
    await writeFile(join(folder, "CLAUDE.md"), "@AGENTS.md\n");
    const id = agentId("Clippy");
    // The mark goes on before the start: the watch can list the agent before
    // the start answers, and the overview must never show it.
    store.setClippy({ target: target.id, agent: id });
    save();
    const listed = store
      .state()
      .targets.find((t) => t.id === target.id)
      ?.workspaces.some((w) => w.id === CLIPPY_WORKSPACE);
    const response = await startAgent(machine, store, {
      id,
      name: clippyProfile,
      profile,
      cwd: folder,
      workspace: CLIPPY_WORKSPACE,
      agentName: "Clippy",
      ...(!listed && { create: { name: CLIPPY_WORKSPACE, folder } }),
    });
    const answer = response.ok
      ? await started(store, target, CLIPPY_WORKSPACE, id)
      : response;
    return { status: answer.status, body: await answer.json() };
  }

  return {
    /** POST /api/clippy. The caller has checked the request. */
    async start(
      req: Request,
      server: { timeout(req: Request, seconds: number): void },
    ): Promise<Response> {
      // The start and the runner's first state can take longer than Bun's
      // 10 s limit for a request without traffic.
      server.timeout(req, 0);
      starting ??= startClippy().finally(() => {
        starting = null;
      });
      const { status, body } = await starting;
      return Response.json(body, { status });
    },

    /** POST /api/clippy/promote. The caller has checked the request. */
    promote(): Response {
      const open = running();
      if (!open) return errorResponse(409, "Clippy does not run");
      store.setClippy(null);
      save();
      const { target, agent } = open;
      return Response.json({
        workspace: agent.record.workspaceId,
        agentId: agent.record.id,
        conversation: conversationAddress(target.label, agent.record.id),
      });
    },
  };
}
