// "Start meta agent" and "Start scratch agent" in the palette of every page.
// The server starts a meta agent on this machine in a worktree of
// config.yaml's meta-repo (BRIEF.org, "Meta agents", src/server/meta.ts), and a
// scratch agent on the picked machine (or this machine when there is only one)
// in a new folder under its scratch-dir with the profile that Robert picks
// (BRIEF.org, "Scratch agents", src/server/scratch.ts), and answers once the
// store lists it. The window then shows its conversation.

import type { Config } from "../server/config.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentId, randomId } from "../shared/ids.ts";
import { isMetaProfile, META_PROFILE } from "../shared/meta.ts";
import { postJson } from "./agent-panel.ts";
import { go } from "./frame.ts";
import { echo } from "./keyboard.ts";
import { openPalette, type PaletteEntry } from "./palette.ts";
import { store } from "./store.ts";

/**
 * The palette's entries: "Start meta agent" while config.yaml names a
 * meta-repo, and "Start scratch agent". A failure shows in `notice`, the
 * calling page's. After the view's `signal` aborted, the window stays where
 * it went.
 */
export function agentStartEntries(
  root: HTMLElement,
  notice: (text: string) => void,
  signal: AbortSignal,
): PaletteEntry[] {
  const config = store.config;
  if (!config) return [];
  const start = (kind: string, url: string, body: object) =>
    void startAgent(root, notice, signal, kind, url, body);
  const startMeta = (profile: string) =>
    start("a meta agent", "/api/meta-agents", {
      id: agentId("", { meta: true }),
      workspaceId: randomId(),
      profile,
    });
  const metas = metaProfileNames(config);
  const meta: PaletteEntry = {
    label: "agent-start-meta",
    doc: "Start meta agent",
    section: "Agents",
    run: () => {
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
    },
  };
  const pickScratchProfile = (machine?: string) =>
    openPalette(
      profileNames(config).map((profile) => ({
        label: profile,
        run: () =>
          start("a scratch agent", "/api/scratch-agents", {
            id: agentId("scratch"),
            workspaceId: randomId(),
            profile,
            ...(machine ? { machine } : {}),
          }),
      })),
      "Start a scratch agent with the profile",
      { signal },
    );
  const scratch: PaletteEntry = {
    label: "agent-start-scratch",
    doc: "Start scratch agent",
    section: "Agents",
    run: () => {
      const machines = [...store.targets.values()].map((t) => t.info);
      if (machines.length <= 1) {
        pickScratchProfile();
        return;
      }
      openPalette(
        machines.map((m) => ({
          label: m.label,
          aside: m.status === "online" ? undefined : m.status,
          run: () => pickScratchProfile(m.id),
        })),
        "Start a scratch agent on the machine",
        { signal },
      );
    },
  };
  return config.metaRepo ? [meta, scratch] : [scratch];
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
  notice: (text: string) => void,
  signal: AbortSignal,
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
    if (conversation && !signal.aborted) go(root, `${conversation}#started`);
  } catch (err) {
    echo("", false, signal);
    notice(`Starting ${kind} failed: ${errorMessage(err)}`);
  }
}
