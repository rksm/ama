// agent-start-meta and agent-start-scratch, window commands of every page
// (keys.ts, WINDOWS), which the frame runs.
// Both ask for the machine first, when the dashboard follows more than one.
// The server starts a meta agent on that machine in a worktree of its
// checkout of config.yaml's meta-repo (BRIEF.org, "Meta agents",
// src/server/meta.ts), and a scratch agent in a new folder under its
// scratch-dir with the profile that Robert picks (BRIEF.org, "Scratch
// agents", src/server/scratch.ts), and answers once the store lists it. The
// window then shows its conversation.

import type { Config } from "../server/config.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentId, randomId } from "../shared/ids.ts";
import { isMetaProfile, META_PROFILE } from "../shared/meta.ts";
import { postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";
import { store } from "./store.ts";

/**
 * agent-start-meta: starts a meta agent after palettes of the machine (when
 * there is more than one) and the meta profile (when config.yaml has more
 * than one). Needs config.yaml's meta-repo. `root` is the root of the page
 * whose window shows the new agent, and after `signal` aborted, the window
 * stays where it went.
 */
export function startMetaAgent(root: HTMLElement, signal?: AbortSignal): void {
  const config = store.config;
  if (!config) return;
  if (!config.metaRepo) {
    echo("A meta agent needs meta-repo in config.yaml");
    return;
  }
  const metas = metaProfileNames(config);
  pickMachine("Start a meta agent on the machine", signal, (machine) => {
    const startMeta = (profile: string) =>
      void startAgent(root, signal, "a meta agent", "/api/meta-agents", {
        id: agentId("", { meta: true }),
        workspaceId: randomId(),
        profile,
        ...(machine ? { machine } : {}),
      });
    if (metas.length <= 1) {
      startMeta(metas[0] ?? META_PROFILE);
      return;
    }
    openPalette(
      metas.map((profile) => ({
        label: profile,
        aside: config.profiles[profile]?.harness,
        run: () => startMeta(profile),
      })),
      "Start a meta agent with the profile",
      { signal },
    );
  });
}

/**
 * agent-start-scratch: starts a scratch agent after palettes of the machine
 * (when there is more than one) and the profile. `root` and `signal` as for
 * startMetaAgent.
 */
export function startScratchAgent(
  root: HTMLElement,
  signal?: AbortSignal,
): void {
  const config = store.config;
  if (!config) return;
  pickMachine("Start a scratch agent on the machine", signal, (machine) =>
    openPalette(
      profileNames(config).map((profile) => ({
        label: profile,
        run: () =>
          void startAgent(
            root,
            signal,
            "a scratch agent",
            "/api/scratch-agents",
            {
              id: agentId("scratch"),
              workspaceId: randomId(),
              profile,
              ...(machine ? { machine } : {}),
            },
          ),
      })),
      "Start a scratch agent with the profile",
      { signal },
    ),
  );
}

/**
 * Runs `then` with the machine that Robert picks in a palette, in the
 * dashboard's order (this machine first), or with none when the dashboard
 * follows only this machine.
 */
function pickMachine(
  title: string,
  signal: AbortSignal | undefined,
  then: (machine?: string) => void,
): void {
  const machines = [...store.targets.values()].map((t) => t.info);
  if (machines.length <= 1) {
    then();
    return;
  }
  openPalette(
    machines.map((m) => ({
      label: m.label,
      aside: m.status === "online" ? undefined : m.status,
      run: () => then(m.id),
    })),
    title,
    { signal },
  );
}

/** The meta profiles of config.yaml, `meta` first, then the others in config order. */
function metaProfileNames({ profiles }: Config): string[] {
  return Object.keys(profiles)
    .filter(isMetaProfile)
    .sort((a, b) => Number(b === META_PROFILE) - Number(a === META_PROFILE));
}

/** The profiles of config.yaml, default-agent first, as the Start dialog orders its buttons. */
function profileNames({ profiles, defaultAgent }: Config): string[] {
  return Object.keys(profiles).sort(
    (a, b) => Number(b === defaultAgent) - Number(a === defaultAgent),
  );
}

async function startAgent(
  root: HTMLElement,
  signal: AbortSignal | undefined,
  kind: string,
  url: string,
  body: object,
): Promise<void> {
  echo(`Starting ${kind}…`, true, signal);
  try {
    const { conversation } = await postJson<{ conversation: string | null }>(
      url,
      body,
    );
    echo(
      conversation ? "" : `Started ${kind}. The overview lists it soon.`,
      false,
      signal,
    );
    // The hash tells the page that the agent is new, so its prompt box takes
    // the focus (conversation.ts).
    if (conversation && !signal?.aborted) go(root, `${conversation}#started`);
  } catch (err) {
    echo(`Starting ${kind} failed: ${errorMessage(err)}`, true, signal);
  }
}
