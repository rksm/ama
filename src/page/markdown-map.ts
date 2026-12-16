// Bidirectional map between rendered Markdown DOM (.markdown, markdown.ts) and
// its source text, so cursor positions and line heights cross rendered <-> edit
// transitions cleanly, just as org.ts does for Org documents (D19).
//
// The core (alignMarkdown, sourceAt, caretIn) uses no DOM APIs so bun test
// covers it directly. mapMarkdown walks a rendered .markdown root, feeds its
// text nodes into alignMarkdown using each block's data-line hint, and returns
// a SourceMap (edit-place.ts).

/** One DOM text node as alignMarkdown sees it, without DOM types. */
export interface TextSegment {
  text: string;
  /** Nearest [data-line] ancestor's start line, or 0. */
  startLine: number;
  /** Inside a fenced code block (code[data-line]): content starts on startLine + 1. */
  fence: boolean;
  /** Inside <pre>: empty lines carry a caret place and newlines are content. */
  pre: boolean;
  /** Distinct leaf block identity (monotonically increasing per block/cell). */
  block: number;
  /** Lower-case tag of the leaf block (p, h1..h6, li, td, th, code, pre, ...). */
  blockTag: string;
  /** Distinct link/image element identity (> 0 inside a link/image, 0 outside). */
  link: number;
}

/** One aligned run between a slice of a DOM text node and a slice of source text. */
export interface MappedPiece {
  /** Index into the text-node list. */
  node: number;
  /** Character range [nodeStart, nodeEnd) in that text node. */
  nodeStart: number;
  nodeEnd: number;
  /** Character range [srcStart, srcEnd) in the Markdown source. */
  srcStart: number;
  srcEnd: number;
}

/** Where each line of `text` starts (0-based line numbers, matching markdown-it's token.map). */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    starts.push(i + 1);
  return starts;
}

/** Advances past leading blockquote markers and spaces at the start of a line. */
function skipQuotePrefix(source: string, at: number, limit: number): number {
  let s = at;
  while (s < limit) {
    let p = s;
    while (p < limit && (source[p] === " " || source[p] === "\t")) p++;
    if (p < limit && source[p] === ">") {
      p++;
      if (p < limit && (source[p] === " " || source[p] === "\t")) p++;
      s = p;
    } else break;
  }
  return s;
}

/** Advances past a heading's `# ` or a list item's bullet/number at a block's start. */
function skipBlockPrefix(
  source: string,
  at: number,
  limit: number,
  tag: string,
): number {
  const s = skipQuotePrefix(source, at, limit);
  const rest = source.slice(s, limit);
  if (/^h[1-6]$/.test(tag)) {
    const m = /^[ \t]*#{1,6}[ \t]+/.exec(rest);
    if (m) return s + m[0].length;
  } else if (tag === "li") {
    const m = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.exec(rest);
    if (m) return s + m[0].length;
  } else if (tag === "th" || tag === "td") {
    const m = /^[ \t]*\|[ \t]*/.exec(rest);
    if (m) return s + m[0].length;
  }
  return s;
}

/** Advances past closing Markdown or Org link syntax (`](url)`, `][ref]`, `]]`, `)`). */
function skipLinkClose(source: string, at: number, limit: number): number {
  let s = at;
  // Closing inline emphasis/code delimiters right inside `[**label**](url)`.
  while (s < limit && "*_`~".includes(source[s] ?? "")) s++;
  if (s >= limit) return at;
  if (source[s] === "]" && source[s + 1] === "(") {
    // Balanced parentheses on the same line, matching markdown.ts's spaced_link.
    let end = s + 2;
    let depth = 0;
    while (end < limit && source[end] !== "\n") {
      const ch = source[end];
      if (ch === "\\") {
        end += 2;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) return end + 1;
        depth--;
      }
      end++;
    }
    return at;
  }
  if (source[s] === "]" && source[s + 1] === "[") {
    const close = source.indexOf("]", s + 2);
    if (
      close >= 0 &&
      close < limit &&
      !source.slice(s + 2, close).includes("\n")
    )
      return close + 1;
  }
  if (source[s] === "]" && source[s + 1] === "]") return s + 2;
  if (source[s] === "]") return s + 1;
  // Empty-alt image `![](url)` matched its URL inside `(...)`.
  if (source[s] === ")") return s + 1;
  return at;
}

/**
 * Advances past opening link or image syntax (`[[target][`, `[[`, `![`, `[`)
 * before matching a link's or image's label text. Returns the new source cursor
 * and the offset in `text` to start matching from (7 when skipping synthetic
 * `"Image: "` prefix).
 */
function enterLink(
  source: string,
  at: number,
  limit: number,
  text: string,
): { cursor: number; textStart: number } {
  const lineEnd = source.indexOf("\n", at);
  const end = lineEnd < 0 ? limit : Math.min(lineEnd, limit);
  // Skip inline opening marks (e.g. `**[link](url)**`) right before the link syntax.
  let s = at;
  while (s < end && " \t*_~".includes(source[s] ?? "")) s++;

  // Image: `![alt](url)` renders as `Image: alt` (or `Image: url` when alt is empty).
  if (
    text.startsWith("Image: ") &&
    source[s] === "!" &&
    source[s + 1] === "["
  ) {
    const afterBang = s + 2;
    if (source[afterBang] === "]" && source[afterBang + 1] === "(")
      return { cursor: afterBang + 2, textStart: 7 };
    return { cursor: afterBang, textStart: 7 };
  }

  // Org link: `[[target][label]]` or `[[target]]`.
  if (source[s] === "[" && source[s + 1] === "[") {
    const close = source.indexOf("]]", s + 2);
    if (close >= 0 && close < end) {
      const sep = source.indexOf("][", s + 2);
      if (sep >= 0 && sep < close) return { cursor: sep + 2, textStart: 0 };
      return { cursor: s + 2, textStart: 0 };
    }
  }

  // Markdown link: `[label](url)` or `[label][ref]`.
  if (source[s] === "[") return { cursor: s + 1, textStart: 0 };

  // Autolink: `<https://example.com>`.
  if (source[s] === "<") return { cursor: s + 1, textStart: 0 };

  return { cursor: at, textStart: 0 };
}

/**
 * Matches one single-line rendered string `part` against `source[cursor..limit)`
 * when exact `indexOf` failed (backslash escapes, HTML entities, inline-code
 * whitespace collapsing). Appends pieces and returns the new source cursor.
 */
function alignSlow(
  pieces: MappedPiece[],
  source: string,
  cursor: number,
  limit: number,
  node: number,
  part: string,
  partNodeStart: number,
): number {
  let i = 0;
  let s = cursor;

  const push = (nStart: number, nEnd: number, sStart: number, sEnd: number) => {
    const prev = pieces.at(-1);
    if (
      prev &&
      prev.node === node &&
      prev.nodeEnd === nStart &&
      prev.srcEnd === sStart &&
      prev.nodeEnd - prev.nodeStart === prev.srcEnd - prev.srcStart &&
      nEnd - nStart === sEnd - sStart
    ) {
      prev.nodeEnd = nEnd;
      prev.srcEnd = sEnd;
    } else {
      pieces.push({
        node,
        nodeStart: nStart,
        nodeEnd: nEnd,
        srcStart: sStart,
        srcEnd: sEnd,
      });
    }
  };

  // Skip leading inline markup before the first matching character of `part`.
  const first = part[0];
  if (first !== undefined) {
    let probe = s;
    while (probe < limit) {
      if (source[probe] === first) break;
      if (source[probe] === "\\" && source[probe + 1] === first) break;
      if (
        source[probe] === "&" &&
        /^&(?:#\d+|#x[\da-f]+|[a-z]\w*);/i.test(source.slice(probe, probe + 32))
      )
        break;
      probe++;
    }
    if (probe < limit) s = probe;
  }

  while (i < part.length && s < limit) {
    const ch = part[i] as string;
    // HTML entity: `&amp;` -> `&`, `&mdash;` -> `—`, `&#123;` -> `{`.
    // Checked before literal match because `&amp;` also starts with `&`.
    if (source[s] === "&") {
      const m = /^&(?:#\d+|#x[\da-f]+|[a-z]\w*);/i.exec(
        source.slice(s, Math.min(s + 32, limit)),
      );
      if (m && !part.startsWith(m[0], i)) {
        // An entity decodes to 1 (or 2 for astral) UTF-16 code units.
        const step =
          ch >= "\uD800" && ch <= "\uDBFF" && i + 1 < part.length ? 2 : 1;
        push(partNodeStart + i, partNodeStart + i + step, s, s + m[0].length);
        i += step;
        s += m[0].length;
        continue;
      }
    }
    // Backslash escape: `\*` -> `*`, `\|` -> `|`, `\\` -> `\`.
    // Checked before literal match so `\\` does not consume a single `\`.
    if (
      source[s] === "\\" &&
      s + 1 < limit &&
      source[s + 1] === ch &&
      (ch !== "\\" || !part.startsWith("\\\\", i))
    ) {
      push(partNodeStart + i, partNodeStart + i + 1, s, s + 2);
      i++;
      s += 2;
      continue;
    }
    if (source[s] === ch) {
      push(partNodeStart + i, partNodeStart + i + 1, s, s + 1);
      i++;
      s++;
      continue;
    }
    // Whitespace collapsed to a space (e.g. newline/indent inside inline code).
    if (ch === " " && /\s/.test(source[s] ?? "")) {
      const start = s;
      while (s < limit && /\s/.test(source[s] ?? "")) {
        if (source[s] === "\n") s = skipQuotePrefix(source, s + 1, limit);
        else s++;
      }
      push(partNodeStart + i, partNodeStart + i + 1, start, s);
      i++;
      continue;
    }
    // Resync: look ahead for a short anchor from `part[i..]` inside `[s, limit)`.
    const anchor = part.slice(i, Math.min(part.length, i + 4));
    const found = anchor ? source.indexOf(anchor, s) : -1;
    if (found >= 0 && found < limit) {
      s = found;
      continue;
    }
    // Could not match `part[i]` directly; advance `i` and keep trying.
    i++;
  }
  return s;
}

/**
 * Aligns a sequence of rendered Markdown text nodes against `source`, producing
 * ordered `MappedPiece` runs. Pure and DOM-free so unit tests run directly.
 */
export function alignMarkdown(
  source: string,
  segments: readonly TextSegment[],
): MappedPiece[] {
  const starts = lineStarts(source);
  const lineAt = (line: number) => starts[line] ?? source.length;
  const pieces: MappedPiece[] = [];

  let cursor = 0;
  let prevBlock = -1;
  let prevLink = 0;

  let blockNew = false;

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx] as TextSegment;

    // Leaving a link/image: advance past its closing `](url)`, `][ref]`, or `]]`.
    if (prevLink !== 0 && seg.link !== prevLink) {
      cursor = skipLinkClose(source, cursor, source.length);
    }

    // Upper bound for this segment's block: the start of the next block with a
    // strictly later startLine (or end of source). This keeps a failed match in
    // one block from scanning into a later block.
    let nextLine = starts.length;
    for (let j = segIdx + 1; j < segments.length; j++) {
      const later = segments[j] as TextSegment;
      const eff = later.fence ? later.startLine + 1 : later.startLine;
      const curEff = seg.fence ? seg.startLine + 1 : seg.startLine;
      if (eff > curEff) {
        nextLine = later.startLine;
        break;
      }
    }
    const blockEnd = lineAt(nextLine);

    blockNew = seg.block !== prevBlock;
    if (blockNew) {
      const blockStart = lineAt(seg.fence ? seg.startLine + 1 : seg.startLine);
      if (blockStart > cursor) cursor = blockStart;
      cursor = skipBlockPrefix(source, cursor, blockEnd, seg.blockTag);
      prevBlock = seg.block;
    }

    let textStart = 0;
    if (seg.link !== 0 && seg.link !== prevLink) {
      const entered = enterLink(source, cursor, blockEnd, seg.text);
      cursor = entered.cursor;
      textStart = entered.textStart;
    }
    prevLink = seg.link;

    const text = seg.text;
    const parts = text.split("\n");
    let nodeOffset = 0;

    for (let p = 0; p < parts.length; p++) {
      const rawPart = parts[p] as string;
      const skip = p === 0 ? textStart : 0;
      const part = skip > 0 ? rawPart.slice(skip) : rawPart;
      const partNodeStart = nodeOffset + skip;

      if (p > 0) {
        // Crossed a newline inside this text node (softbreak, <br>\n, or <pre> line).
        const nl = source.indexOf("\n", cursor);
        if (nl >= 0 && nl < blockEnd) {
          cursor = nl + 1;
          if (!seg.pre || seg.fence) {
            // Skip blockquote prefixes on continuation lines (including fenced code in quotes).
            cursor = skipQuotePrefix(source, cursor, blockEnd);
          }
        }
      }

      if (part.length === 0) {
        // Preserve empty lines inside <pre> so a caret on an empty code line maps both ways.
        if (seg.pre && p < parts.length - 1 && (p > 0 || blockNew)) {
          pieces.push({
            node: segIdx,
            nodeStart: partNodeStart,
            nodeEnd: partNodeStart,
            srcStart: cursor,
            srcEnd: cursor,
          });
        }
      } else {
        const found = source.indexOf(part, cursor);
        if (found >= 0 && found + part.length <= blockEnd) {
          pieces.push({
            node: segIdx,
            nodeStart: partNodeStart,
            nodeEnd: partNodeStart + part.length,
            srcStart: found,
            srcEnd: found + part.length,
          });
          cursor = found + part.length;
        } else {
          cursor = alignSlow(
            pieces,
            source,
            cursor,
            blockEnd,
            segIdx,
            part,
            partNodeStart,
          );
        }
      }

      nodeOffset += rawPart.length + 1;
    }
  }

  return pieces;
}

/**
 * Source character offset for a caret `(nodeIndex, offset)` inside one mapped
 * text node. Falls back to the nearest piece in that node when `offset` sits
 * before/after a trimmed part (such as offset 0 before the `\n` after `<br>`).
 */
export function sourceAt(
  pieces: readonly MappedPiece[],
  nodeIndex: number,
  offset: number,
): number | null {
  let firstInNode: MappedPiece | null = null;
  let lastBefore: MappedPiece | null = null;
  for (const piece of pieces) {
    if (piece.node < nodeIndex) continue;
    if (piece.node > nodeIndex) break;
    if (!firstInNode) firstInNode = piece;
    if (offset >= piece.nodeStart && offset <= piece.nodeEnd) {
      const nodeLen = piece.nodeEnd - piece.nodeStart;
      const srcLen = piece.srcEnd - piece.srcStart;
      if (nodeLen === srcLen)
        return piece.srcStart + (offset - piece.nodeStart);
      return offset === piece.nodeEnd ? piece.srcEnd : piece.srcStart;
    }
    if (piece.nodeEnd < offset) lastBefore = piece;
    else if (piece.nodeStart > offset) {
      // Between two pieces in the same node, or before the node's first piece.
      return lastBefore ? lastBefore.srcEnd : piece.srcStart;
    }
  }
  return lastBefore
    ? lastBefore.srcEnd
    : firstInNode
      ? firstInNode.srcStart
      : null;
}

/**
 * Rendered caret `{ node, offset }` for a source character offset `pos`.
 * Matches org.ts's caretAt rule: inside a piece maps directly; in markup picks
 * the next piece on the same line first, otherwise the nearer piece's edge.
 */
export function caretIn(
  source: string,
  pieces: readonly MappedPiece[],
  pos: number,
): { node: number; offset: number } | null {
  if (!pieces.length) return null;
  // Last piece whose srcStart <= pos.
  let low = 0;
  let high = pieces.length - 1;
  let k = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((pieces[mid] as MappedPiece).srcStart <= pos) {
      k = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (k < 0) {
    const first = pieces[0] as MappedPiece;
    return { node: first.node, offset: first.nodeStart };
  }
  const piece = pieces[k] as MappedPiece;
  if (pos <= piece.srcEnd) {
    const nodeLen = piece.nodeEnd - piece.nodeStart;
    const srcLen = piece.srcEnd - piece.srcStart;
    if (nodeLen === srcLen)
      return {
        node: piece.node,
        offset: piece.nodeStart + (pos - piece.srcStart),
      };
    return {
      node: piece.node,
      offset: pos === piece.srcEnd ? piece.nodeEnd : piece.nodeStart,
    };
  }
  const next = pieces[k + 1];
  const onLine = (from: number, to: number) =>
    !source.slice(from, to).includes("\n");
  if (
    next &&
    (onLine(pos, next.srcStart) ||
      (!onLine(piece.srcEnd, pos) && next.srcStart - pos < pos - piece.srcEnd))
  ) {
    return { node: next.node, offset: next.nodeStart };
  }
  return { node: piece.node, offset: piece.nodeEnd };
}

/** Bidirectional map between a rendered DOM tree and its source text. */
export interface SourceMap {
  readonly text: string;
  readonly root: HTMLElement;
  /** The source character offset of a DOM cursor `(node, offset)` inside `root`. */
  sourceOf(node: Node, offset: number): number;
  /** The rendered DOM caret for a source character offset `pos`, or null if empty. */
  caretOf(pos: number): { node: Text; offset: number } | null;
}

/** Container elements whose direct whitespace-only text nodes are HTML formatting, not content. */
const CONTAINERS = new Set([
  "UL",
  "OL",
  "BLOCKQUOTE",
  "TABLE",
  "THEAD",
  "TBODY",
  "TR",
  "DIV",
]);

/** Leaf block tags that own their own inline text. */
const LEAF_BLOCKS =
  "p, h1, h2, h3, h4, h5, h6, li, th, td, pre, code[data-line]";

/** Builds a bidirectional SourceMap over a rendered `.markdown` element and its source text. */
export function mapMarkdown(root: HTMLElement, source: string): SourceMap {
  const texts: Text[] = [];
  const textIndex = new Map<Text, number>();
  const segments: TextSegment[] = [];
  const blockIds = new Map<Element, number>();
  const linkIds = new Map<Element, number>();
  let nextBlockId = 1;
  let nextLinkId = 1;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    const parent = node.parentElement;
    // A button's text, and text that a page adds with no source, such as
    // an agent's message's head (conversation.ts's messagesNode), map nowhere.
    if (!parent || parent.closest("button, [data-no-source]")) continue;
    const pre = !!parent.closest("pre");
    if (
      !pre &&
      !node.data.trim() &&
      (parent === root || CONTAINERS.has(parent.tagName))
    )
      continue;

    const lineEl = parent.closest<HTMLElement>("[data-line]");
    const startLine = lineEl ? Number(lineEl.dataset.line) : 0;
    const fence = lineEl?.tagName === "CODE";
    const leafEl = parent.closest<HTMLElement>(LEAF_BLOCKS) ?? lineEl ?? root;
    let block = blockIds.get(leafEl);
    if (block === undefined) {
      block = nextBlockId++;
      blockIds.set(leafEl, block);
    }
    const linkEl = parent.closest<HTMLElement>("a, span[title]");
    let link = 0;
    if (linkEl && root.contains(linkEl)) {
      link = linkIds.get(linkEl) ?? 0;
      if (link === 0) {
        link = nextLinkId++;
        linkIds.set(linkEl, link);
      }
    }

    textIndex.set(node, texts.length);
    texts.push(node);
    segments.push({
      text: node.data,
      startLine,
      fence,
      pre,
      block,
      blockTag: leafEl.tagName.toLowerCase(),
      link,
    });
  }

  const pieces = alignMarkdown(source, segments);

  return {
    text: source,
    root,
    sourceOf(node, offset) {
      if (node instanceof Text) {
        const idx = textIndex.get(node);
        if (idx !== undefined) {
          const hit = sourceAt(pieces, idx, offset);
          if (hit !== null) return hit;
        }
      }
      if (!pieces.length) return 0;
      const point = document.createRange();
      point.setStart(node, offset);
      let low = 0;
      let high = pieces.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        const p = pieces[mid] as MappedPiece;
        if (point.comparePoint(texts[p.node] as Text, p.nodeStart) < 0)
          low = mid + 1;
        else high = mid;
      }
      const before = pieces[low - 1];
      const after = pieces[low];
      const el = node instanceof HTMLElement ? node : node.parentElement;
      const leaf = el?.closest(LEAF_BLOCKS);
      if (before && leaf?.contains(texts[before.node] as Text))
        return before.srcEnd;
      if (after) return after.srcStart;
      return before ? before.srcEnd : 0;
    },
    caretOf(pos) {
      const hit = caretIn(source, pieces, pos);
      return hit ? { node: texts[hit.node] as Text, offset: hit.offset } : null;
    },
  };
}
