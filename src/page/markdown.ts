// Markdown for the conversation page: markdown-it with highlight.js, set up
// once. A transcript holds text from web pages and tool output that an
// attacker can shape, so the output must not run script or load anything:
// raw HTML stays text, links take only http, https, and mailto, and the
// agent links of agent-links.ts, and a Markdown image becomes a link to its
// URL instead of an <img>. highlight.js escapes the code it colors.

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import nix from "highlight.js/lib/languages/nix";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import MarkdownIt from "markdown-it";
import type { Link } from "../ai/summary.ts";
import {
  agentHref,
  agentName,
  logHref,
  logOfLink,
  noteHref,
  noteOfLink,
} from "./agent-links.ts";
import { iconButton } from "./html.ts";

for (const [name, language] of Object.entries({
  bash,
  css,
  diff,
  go,
  javascript,
  json,
  nix,
  python,
  rust,
  shell,
  sql,
  typescript,
  xml,
  yaml,
})) {
  hljs.registerLanguage(name, language);
}

/** `code` as HTML, escaped and colored as `language`, one of those above. */
export const highlight = (code: string, language: string): string =>
  hljs.highlight(code, { language, ignoreIllegals: true }).value;

/** The links to other sites, which open in a tab of their own. */
const isWebLink = (url: string) => /^(https?|mailto):/i.test(url);
/** The only links the page makes: web links, agent links, note links, and log links. */
const isLink = (url: string) =>
  isWebLink(url) ||
  agentName(url) !== null ||
  noteOfLink(url) !== null ||
  logOfLink(url) !== null;

function setUp(breaks: boolean) {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks,
    // An empty string tells markdown-it to escape the code itself.
    highlight: (code, lang) =>
      hljs.getLanguage(lang) ? highlight(code, lang) : "",
  });
  // markdown-it shows a link that validateLink refuses as raw Markdown. So
  // the parser takes every link, and the renderers below link only web
  // addresses. Others, such as the local file paths that Codex writes, show
  // their text with the address as its title.
  md.validateLink = () => true;
  // Links from Emacs that CommonMark does not take: Org links, as
  // [[file:~/a.org::*Heading][Text]] or [[target]], and Markdown links whose
  // address holds spaces, as [Text](~/a.org::*A heading), which it takes only
  // as (<…>). They become links as the parser's own.
  md.inline.ruler.before("link", "org_link", (state, silent) => {
    const match = /^\[\[([^\]\n]+)\](?:\[([^\]\n]+)\])?\]/.exec(
      state.src.slice(state.pos, state.posMax),
    );
    if (!match) return false;
    const [whole, target = "", text] = match;
    if (!silent) {
      state.push("link_open", "a", 1).attrs = [
        // file: is Org's own default for a path.
        ["href", md.normalizeLink(target.replace(/^file:/, ""))],
      ];
      state.push("text", "", 0).content = text ?? target;
      state.push("link_close", "a", -1);
    }
    state.pos += whole.length;
    return true;
  });
  md.inline.ruler.after("link", "spaced_link", (state, silent) => {
    if (state.src[state.pos] !== "[") return false;
    const labelEnd = md.helpers.parseLinkLabel(state, state.pos, true);
    if (labelEnd < 0 || state.src[labelEnd + 1] !== "(") return false;
    // The address runs on one line to the ")" that closes its "(".
    let end = labelEnd + 2;
    let depth = 0;
    for (; end < state.posMax; end++) {
      const char = state.src[end];
      if (char === "\n") return false;
      if (char === "(") depth++;
      if (char === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    const address = state.src.slice(labelEnd + 2, end).trim();
    if (end >= state.posMax || !address) return false;
    if (!silent) {
      const max = state.posMax;
      state.pos += 1;
      state.posMax = labelEnd;
      state.push("link_open", "a", 1).attrs = [
        ["href", md.normalizeLink(address)],
      ];
      state.linkLevel++;
      state.md.inline.tokenize(state);
      state.linkLevel--;
      state.push("link_close", "a", -1);
      state.posMax = max;
    }
    state.pos = end + 1;
    return true;
  });
  const { escapeHtml } = md.utils;
  const titleOf = (url: string) =>
    `title="${escapeHtml(md.normalizeLinkText(url))}"`;
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = String(token?.attrGet("href") ?? "");
    const machine = (env as { machine?: string } | undefined)?.machine;
    const agent = agentName(href, machine);
    if (agent !== null) {
      // No target: the frame shows the agent's page in the link's window.
      token?.attrSet("href", agentHref(agent));
      token?.attrSet("data-agent", agent);
      token?.attrSet("title", agent);
      return self.renderToken(tokens, idx, options);
    }
    // A note link shows the note on the notes page, in the link's window.
    const note = noteOfLink(href);
    if (note !== null) {
      token?.attrSet("href", noteHref(note));
      token?.attrSet("data-note", note);
      token?.attrSet("title", `Note ${note}`);
      return self.renderToken(tokens, idx, options);
    }
    // A log link opens the standalone log buffer in the link's window.
    const log = logOfLink(href);
    if (log !== null) {
      token?.attrSet("href", logHref(log));
      token?.attrSet("data-ama-log", href);
      token?.attrSet("title", href);
      return self.renderToken(tokens, idx, options);
    }
    if (!isWebLink(href)) return `<span ${titleOf(href)}>`;
    token?.attrSet("target", "_blank");
    token?.attrSet("rel", "noopener noreferrer");
    return self.renderToken(tokens, idx, options);
  };
  md.renderer.rules.link_close = (tokens, idx, options, _env, self) => {
    // Links do not nest, so the nearest link_open before this one opened it.
    const open = tokens.slice(0, idx).findLast((t) => t.type === "link_open");
    return open?.attrGet("data-agent") ||
      open?.attrGet("data-note") ||
      open?.attrGet("data-ama-log") ||
      isWebLink(String(open?.attrGet("href") ?? ""))
      ? self.renderToken(tokens, idx, options)
      : "</span>";
  };
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = String(token?.attrGet("src") ?? "");
    const alt = self.renderInlineAsText(token?.children ?? [], options, env);
    const text = escapeHtml(`Image: ${alt || md.normalizeLinkText(src)}`);
    if (!isWebLink(src)) return `<span ${titleOf(src)}>${text}</span>`;
    return `<a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  };
  // Each block names the line of the text where it starts, so the block
  // editor opens with the line that the reader sees in place (conversation.ts).
  md.core.ruler.push("source_lines", (state) => {
    for (const token of state.tokens)
      if (token.map && token.nesting !== -1)
        token.attrSet("data-line", String(token.map[0]));
  });
  // Each code block gets a button that copies its code (conversation.ts).
  for (const rule of ["fence", "code_block"]) {
    const render = md.renderer.rules[rule];
    md.renderer.rules[rule] = (...args) =>
      `<div class="code-block">${iconButton("copy", "Copy the code", "data-copy-code")}${render?.(...args) ?? ""}</div>`;
  }
  return md;
}

const replies = setUp(false);
// A prompt is typed text: each line break is meant.
const prompts = setUp(true);

/** HTML for an agent's reply, resolving bare `ama:<id>` links against `machine`. */
export function reply(text: string, machine?: string): string {
  return replies.render(text, { machine });
}

/** HTML for a prompt, resolving bare `ama:<id>` links against `machine`. */
export function prompt(text: string, machine?: string): string {
  return prompts.render(text, { machine });
}

/**
 * The links of a prompt or a reply, in order: each with its text, such as
 * "PR #12" for [PR #12](…), or the address itself for a bare one. It keeps
 * every scheme, as the parser does, so a caller picks the web links.
 */
export function links(text: string): Link[] {
  const found: Link[] = [];
  for (const block of replies.parse(text, {})) {
    let open: Link | null = null;
    for (const token of block.children ?? []) {
      if (token.type === "link_open") {
        open = { label: "", url: String(token.attrGet("href") ?? "") };
      } else if (token.type === "link_close" && open) {
        found.push({ label: open.label.trim() || open.url, url: open.url });
        open = null;
      } else if (open) {
        open.label += token.content;
      }
    }
  }
  return found;
}

/**
 * The paths that a prompt or a reply may name, in order, for o: the address
 * of each link that is not a web link, such as Codex's links to local files,
 * and each code span and each word of the text that may be a path: without
 * spaces, no URL but a file URL, and with a "/" or a dot before a letter, as
 * in WIP.org. Most name no file: the server keeps those that name one on the
 * agent's machine (src/conversation/files.ts), and drops a file URL's file://.
 */
export function paths(text: string): string[] {
  const found: string[] = [];
  const mayBePath = (word: string) => {
    const path = word.replace(/^file:\/\//, "");
    return !/\s|:\/\//.test(path) && /\/|\.[A-Za-z]/.test(path);
  };
  for (const block of replies.parse(text, {})) {
    let inLink = false;
    for (const token of block.children ?? []) {
      if (token.type === "link_open") {
        inLink = true;
        const href = String(token.attrGet("href") ?? "");
        if (!isLink(href)) found.push(replies.normalizeLinkText(href));
      } else if (token.type === "link_close") {
        inLink = false;
      } else if (inLink) {
        // A link's text labels its address. A file's address counts
        // above, and a web link names no file here.
      } else if (token.type === "code_inline") {
        if (mayBePath(token.content)) found.push(token.content);
      } else if (token.type === "text") {
        for (const word of token.content.split(/\s+/)) {
          // Without the marks around it, such as "(see /tmp/a.md)."
          const path = word.replace(/^[([{<"'*_]+|[)\]}>"'*_.,;:!?]+$/g, "");
          if (mayBePath(path)) found.push(path);
        }
      }
    }
  }
  return found;
}

/** HTML for one line of text, such as a summary line with `code` or a line of a note, resolving bare `ama:<id>` links against `machine`. */
export function inline(text: string, machine?: string): string {
  return replies.renderInline(text, { machine });
}

/** A part of a prompt or a reply that "w b" offers to copy alone. */
export interface Section {
  /** Such as "Code block · bash", "Quote", or "Table". */
  label: string;
  text: string;
}

/**
 * The code blocks, quotes, and tables of a prompt or a reply, in order. A
 * code block gives its code without the fences, a quote its text without
 * the ">" marks, and a table its Markdown. A quote holds its inner quotes,
 * but a code block in a quote counts on its own too.
 */
export function sections(text: string): Section[] {
  const lines = text.split("\n");
  const source = (map: [number, number] | null) =>
    map ? lines.slice(map[0], map[1]).join("\n").trimEnd() : "";
  const found: Section[] = [];
  let quotes = 0;
  for (const token of replies.parse(text, {})) {
    if (token.type === "fence") {
      const lang = token.info.trim().split(/\s+/)[0];
      found.push({
        label: lang ? `Code block · ${lang}` : "Code block",
        // Without the line end that closes the block, as the copy button does.
        text: token.content.replace(/\n$/, ""),
      });
    } else if (token.type === "blockquote_open") {
      if (quotes++ === 0)
        found.push({
          label: "Quote",
          text: source(token.map).replace(/^[ \t]*> ?/gm, ""),
        });
    } else if (token.type === "blockquote_close") {
      quotes--;
    } else if (token.type === "table_open" && quotes === 0) {
      found.push({
        label: "Table",
        text: alignTables(source(token.map).replace(/^[ \t]+/gm, "")),
      });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Aligned tables
//
// A copy pads the cells of a Markdown table to the width of their column,
// so the table reads as a grid also as plain text, in Slack or an editor.

/** A column's alignment, as a table's delimiter row sets it. */
type Align = "left" | "center" | "right" | "";

/**
 * `text` with each Markdown table in it aligned. A table in a quote or in a
 * list keeps the start of its first line, such as "> " or the indent, on
 * each of its lines.
 */
export function alignTables(text: string): string {
  const lines = text.split("\n");
  const tables: { map: [number, number]; rows: string[][]; aligns: Align[] }[] =
    [];
  /** The table whose tokens come now, until its table_close. */
  let table: (typeof tables)[number] | undefined;
  for (const token of replies.parse(text, {})) {
    if (token.type === "table_open" && token.map) {
      table = { map: token.map, rows: [], aligns: [] };
      tables.push(table);
    } else if (token.type === "table_close") table = undefined;
    else if (!table) continue;
    else if (token.type === "tr_open") table.rows.push([]);
    else if (token.type === "th_open")
      table.aligns.push(
        (/text-align:(\w+)/.exec(String(token.attrGet("style") ?? ""))?.[1] ??
          "") as Align,
      );
    // markdown-it drops the backslash of an escaped "|" in a cell.
    else if (token.type === "inline")
      table.rows.at(-1)?.push(token.content.replace(/\|/g, "\\|"));
  }
  // From the last table back, so the earlier tables' lines stay in place.
  for (const { map, rows, aligns } of tables.reverse()) {
    const start = /^[ \t>]*/.exec(lines[map[0]] ?? "")?.[0] ?? "";
    const grid = tableText(rows, aligns).map((line) => start + line);
    lines.splice(map[0], map[1] - map[0], ...grid);
  }
  return lines.join("\n");
}

/**
 * The lines of a table whose first row is its head, each cell padded to its
 * column's width. A row with fewer cells gets empty ones.
 * lessismore: a width counts code points, so wide characters such as CJK or
 * emoji shift their row. Revisit when such tables get copied.
 */
function tableText(rows: string[][], aligns: Align[]): string[] {
  const columns = Math.max(aligns.length, ...rows.map((row) => row.length));
  const width = (cell: string) => [...cell].length;
  const widths = Array.from({ length: columns }, (_, i) =>
    Math.max(3, ...rows.map((row) => width(row[i] ?? ""))),
  );
  const pad = (cell: string, i: number) => {
    const space = (widths[i] ?? 0) - width(cell);
    const before =
      aligns[i] === "right"
        ? space
        : aligns[i] === "center"
          ? Math.floor(space / 2)
          : 0;
    return " ".repeat(before) + cell + " ".repeat(space - before);
  };
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const delimiter = widths.map((w, i) => {
    const align = aligns[i];
    const left = align === "left" || align === "center" ? ":" : "";
    const right = align === "right" || align === "center" ? ":" : "";
    return left + "-".repeat(w - left.length - right.length) + right;
  });
  const [head = "", ...body] = rows.map((row) =>
    line(widths.map((_, i) => pad(row[i] ?? "", i))),
  );
  return [head, line(delimiter), ...body];
}

// ---------------------------------------------------------------------------
// Copies as Markdown
//
// A copy of text that Robert selected in a prompt or a reply gives its
// Markdown: the selected part of the HTML above goes back to Markdown. The
// renderer makes few kinds of elements, so the way back is short. It gives
// Markdown of the same meaning, not the same characters: an item of a list
// starts with "-" whatever it started with in the text.
// lessismore: text keeps no backslash escapes, so a "\*" of the text comes
// back as "*". Revisit when such a copy reads wrong in use.

const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;

/**
 * The Markdown of the selected text when the selection lies in the rendered
 * text of one prompt or reply, or else null, for the browser's own text. A
 * selection in one text node, in a code block, or in an inline code holds
 * no Markdown, so it gives null too: a copy of a part of a code block is
 * its code.
 */
export function selectedMarkdown(selection: Selection | null): string | null {
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const root =
    elementOf(range.startContainer)?.closest(".markdown") ??
    elementOf(range.endContainer)?.closest(".markdown");
  if (!root) return null;
  // A triple-click on a block's last paragraph selects up to the start of the
  // next block's text, past its head, which a selection leaves out. Text of
  // another block keeps the browser's copy.
  const part = range.cloneRange();
  if (!root.contains(range.startContainer)) part.setStart(root, 0);
  if (!root.contains(range.endContainer))
    part.setEnd(root, root.childNodes.length);
  const bare = (text: string) => text.replace(/\s+/g, "");
  if (bare(String(part)) !== bare(String(selection))) return null;
  if (elementOf(part.commonAncestorContainer)?.closest("pre, code"))
    return null;
  const selected = part.cloneContents();
  if (!selected.querySelector("*")) return null;
  // The selected items and cells need their list or table around them.
  let content: Node = selected;
  for (
    let at = elementOf(part.commonAncestorContainer);
    at?.matches("ul, ol, table, thead, tbody, tr");
    at = at.parentElement
  ) {
    const shell = at.cloneNode(false);
    shell.appendChild(content);
    content = shell;
  }
  const all = document.createDocumentFragment();
  all.append(content);
  return blocksOf(all).join("\n\n");
}

/** The Markdown of a node's children, one string per block: a run of inline nodes between blocks makes a paragraph. */
function blocksOf(node: Node): string[] {
  const found: string[] = [];
  let run = "";
  const endRun = () => {
    if (run.trim()) found.push(run.trim());
    run = "";
  };
  for (const child of node.childNodes) {
    const block = child instanceof Element ? blockOf(child) : null;
    if (block === null) run += inlineOf(child);
    else {
      endRun();
      if (block) found.push(block);
    }
  }
  endRun();
  return found;
}

/** The Markdown of a block element, "" when it holds no selected text, or null for an inline element. */
function blockOf(element: Element): string | null {
  const heading = /^h([1-6])$/.exec(element.localName);
  if (heading) {
    const text = inlinesOf(element).trim();
    return text && `${"#".repeat(Number(heading[1]))} ${text}`;
  }
  switch (element.localName) {
    case "p":
      return inlinesOf(element).trim();
    case "hr":
      return "---";
    case "pre": {
      const code = (element.textContent ?? "").replace(/\n$/, "");
      const language =
        /\blanguage-(\S+)/.exec(
          element.querySelector("code")?.className ?? "",
        )?.[1] ?? "";
      const fence = backticks(code, 3);
      return code && `${fence}${language}\n${code}\n${fence}`;
    }
    case "blockquote": {
      const text = blocksOf(element).join("\n\n");
      return text ? text.replace(/^/gm, "> ").replace(/^> $/gm, ">") : "";
    }
    case "ul":
    case "ol":
      return listOf(element);
    case "table":
      return tableOf(element);
    // The frame of a code block, with its copy button.
    case "div":
      return blocksOf(element).join("\n\n");
  }
  return null;
}

/**
 * A list's items, each with its marker and its further lines indented to its
 * text. The items of a loose list, which markdown-it puts in paragraphs,
 * have blank lines between them.
 */
function listOf(list: Element): string {
  let number = Number(list.getAttribute("start") ?? 1);
  const gap = list.querySelector(":scope > li > p") ? "\n\n" : "\n";
  const items: string[] = [];
  for (const item of list.children) {
    if (item.localName !== "li") continue;
    const marker = list.localName === "ol" ? `${number++}. ` : "- ";
    const text = blocksOf(item).join(gap);
    if (text)
      items.push(
        marker + text.replace(/\n(?=.)/g, `\n${" ".repeat(marker.length)}`),
      );
  }
  return items.join(gap);
}

/** A table's rows, the first one as its head, with the alignment of its columns. */
function tableOf(table: Element): string {
  const rows = [...table.querySelectorAll("tr")].map((row) => [
    ...row.children,
  ]);
  const cells = rows.map((row) =>
    row.map((cell) =>
      inlinesOf(cell).trim().replace(/\n/g, " ").replace(/\|/g, "\\|"),
    ),
  );
  const aligns = (rows[0] ?? []).map((cell) =>
    cell instanceof HTMLElement ? (cell.style.textAlign as Align) : "",
  );
  return rows.length ? tableText(cells, aligns).join("\n") : "";
}

const inlinesOf = (node: Node) => [...node.childNodes].map(inlineOf).join("");

/** The Markdown of inline text: marks around their text, links with their addresses. */
function inlineOf(node: Node): string {
  if (node instanceof Text) return node.data;
  if (!(node instanceof Element)) return "";
  const text = inlinesOf(node);
  switch (node.localName) {
    case "strong":
      return around(text, "**");
    case "em":
      return around(text, "*");
    case "s":
      return around(text, "~~");
    case "code": {
      const code = node.textContent ?? "";
      const ticks = backticks(code, 1);
      const pad = /^`|`$/.test(code) ? " " : "";
      return code && `${ticks}${pad}${code}${pad}${ticks}`;
    }
    case "a": {
      // The link's address as the text had it, before link_open made it a page's.
      const agent = node.getAttribute("data-agent");
      const note = node.getAttribute("data-note");
      const url =
        node.getAttribute("data-ama-log") ??
        (agent !== null
          ? `ama:${agent}`
          : note !== null
            ? `ama:note:${note}`
            : (node.getAttribute("href") ?? ""));
      return linkOf(text, url);
    }
    // A link to no web address, as link_open makes it.
    case "span":
      return node.getAttribute("title") !== null && !node.className
        ? linkOf(text, node.getAttribute("title") ?? "")
        : text;
    // markdown-it puts a line end after each <br>, which the text keeps.
    case "br":
    case "button":
      return "";
  }
  return text;
}

const linkOf = (text: string, url: string) =>
  !text || text === url ? text : `[${text}](${url})`;

/** Text between marks, with its spaces outside them, since "** a**" is no strong text. */
function around(text: string, mark: string): string {
  const [, before = "", inner = "", after = ""] =
    /^(\s*)(.*?)(\s*)$/s.exec(text) ?? [];
  return inner ? `${before}${mark}${inner}${mark}${after}` : text;
}

/** The backticks that fence `code`: at least `least`, and more than its longest run of them. */
function backticks(code: string, least: number): string {
  let longest = 0;
  for (const run of code.match(/`+/g) ?? [])
    longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(least, longest + 1));
}
