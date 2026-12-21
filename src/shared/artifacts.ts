// An artifact: an HTML page, or a picture as one, that an agent shows inside
// its conversation with `ama show` (src/runner/artifacts.ts, BRIEF.org,
// "Artifacts"). The command saves the page in the agent's folder on its
// machine and prints a marker line, which the transcript keeps in the
// command's output. The conversation page finds the marker there and shows
// the page in a sandboxed frame, at the place of the command.
//
// The page, the server, and the runner share this file, so it uses no Bun,
// Node, or DOM APIs.

/** An artifact that a marker names: the agent whose folder holds it, its ID, and its title. */
export interface ArtifactRef {
  agent: string;
  id: string;
  title: string;
}

/** An artifact's ID: the start of the SHA-256 of its page, so one page has one ID. */
export const ARTIFACT_ID = /^[0-9a-f]{16}$/;

/** The marker that ama show prints as its last line, one per artifact. */
const MARKER =
  /^ama-artifact: ([a-z0-9][a-z0-9-]{0,31})\/([0-9a-f]{16})(?: (.*))?$/gm;

export function markerLine(ref: ArtifactRef): string {
  return `ama-artifact: ${ref.agent}/${ref.id} ${ref.title}`;
}

/** The artifacts that a command's output names, in their order. */
export function artifactsIn(output: string): ArtifactRef[] {
  return [...output.matchAll(MARKER)].map((m) => ({
    agent: m[1] ?? "",
    id: m[2] ?? "",
    title: m[3]?.trim() ?? "",
  }));
}

/**
 * Where the server serves an artifact of an agent on the machine
 * (src/server/artifacts.ts). Until 2026-11-26, the server could serve a page
 * cut at its first 8 kB or more, which browsers keep as immutable. The
 * server ignores the query, which gives the whole page a URL of its own.
 */
export function artifactUrl(machine: string, ref: ArtifactRef): string {
  return `/api/artifacts/${[machine, ref.agent, ref.id].map(encodeURIComponent).join("/")}?v=2`;
}

/**
 * What an artifact's frame tells the conversation page: the height of its
 * page, so that the frame fits it, and an ESC that the page did not take, so
 * that the keys go back to the conversation.
 */
export type FrameMessage =
  | { amaArtifact: "height"; height: number }
  | { amaArtifact: "escape" }
  | { amaArtifact: "copy"; text: string };

/**
 * What the server adds at the end of each artifact's page. The script posts
 * FrameMessages to the conversation page, and the base element opens links
 * in a new tab: the conversation's frame may not show another site.
 */
export const FRAME_SCRIPT = `<base target="_blank">
<script>
(() => {
  const html = document.documentElement;
  const post = () =>
    parent.postMessage(
      {
        amaArtifact: "height",
        height: Math.ceil(
          Math.max(html.getBoundingClientRect().height, document.body?.scrollHeight ?? 0),
        ),
      },
      "*",
    );
  const sizes = new ResizeObserver(post);
  sizes.observe(html);
  if (document.body) sizes.observe(document.body);
  addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      parent.postMessage({ amaArtifact: "escape" }, "*");
      return;
    }
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key.toLowerCase() === "w" || event.code === "KeyW")
    ) {
      const el = document.activeElement;
      if (
        (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
        el.selectionStart !== null &&
        el.selectionEnd !== null &&
        el.selectionStart !== el.selectionEnd
      ) {
        const text = el.value.slice(el.selectionStart, el.selectionEnd);
        event.preventDefault();
        el.setSelectionRange(el.selectionEnd, el.selectionEnd);
        parent.postMessage({ amaArtifact: "copy", text }, "*");
        return;
      }
      const sel = getSelection();
      const text = sel && !sel.isCollapsed ? String(sel) : "";
      if (sel && text) {
        event.preventDefault();
        if (sel.focusNode) sel.collapse(sel.focusNode, sel.focusOffset);
        else sel.removeAllRanges();
        parent.postMessage({ amaArtifact: "copy", text }, "*");
      }
    }
  });
})();
</script>
`;
