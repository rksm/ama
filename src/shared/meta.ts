// Meta profile names, shared by the pages, the server, and the runner.

/** The profile that "Start meta agent" starts a meta agent with by default. */
export const META_PROFILE = "meta";

/**
 * Whether a profile makes its agent a meta agent: `meta`, or `meta-<x>`,
 * such as `meta-codex`. A harness switch stays on its side (D18): a meta
 * agent moves only onto another meta profile, and any other agent onto
 * none.
 */
export function isMetaProfile(name: string): boolean {
  return name === META_PROFILE || name.startsWith(`${META_PROFILE}-`);
}
