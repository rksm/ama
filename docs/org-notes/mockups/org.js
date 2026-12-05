// A small org parser and renderer for the mockups. The one idea: every piece
// of rendered text is a span that knows where its first character stands in
// the source (data-s), and holds that text character for character. So a
// cursor converts between the rendered document and the source exactly,
// without a search. Markup is only ever left out, never rewritten.
window.Org = (() => {
  const OPEN = ["TODO", "NEXT", "WAIT", "REVIEW"];
  const DONE = ["DONE", "CANCELED", "MAYBE"];
  const HEADING = new RegExp(`^(\\*+) +(?:(${[...OPEN, ...DONE].join("|")}) +)?(.*?)(?: +(:[\\w@#%:-]+:))? *$`);
  const ITEM = /^(\s*)([-+]|\d+[.)]) +(\[[ Xx-]\] +)?(.*)$/;
  const DRAWER = /^\s*:([A-Za-z_]+):\s*$/;
  // A link, or bold, italic, verbatim, code, and struck text.
  const INLINE =
    /\[\[([^\]\n]+)\](?:\[([^\]\n]+)\])?\]|(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])|(?<![\w/:])\/(?=\S)([^/\n]*?\S)\/(?![\w/])|(?<![\w=])=(?=\S)([^=\n]*?\S)=(?![\w=])|(?<![\w~])~(?=\S)([^~\n]*?\S)~(?![\w~])|(?<![\w+])\+(?=\S)([^+\n]*?\S)\+(?![\w+])/g;

  /** The blocks of an org text, each with its place in the source: [start, end). */
  function parse(src) {
    const lines = [];
    let at = 0;
    for (const text of src.split("\n")) {
      lines.push({ text, at });
      at += text.length + 1;
    }
    if (src.endsWith("\n")) lines.pop();
    const startOf = (j) => (j < lines.length ? lines[j].at : src.length);
    const startsBlock = (text) =>
      HEADING.test(text) || /^#\+/.test(text) || /^\s*\|/.test(text) || ITEM.test(text) || DRAWER.test(text) || /^-{5,}\s*$/.test(text);
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const { text, at } = lines[i];
      let m;
      if (text.trim() === "") {
        i++;
      } else if ((m = HEADING.exec(text))) {
        const todoIndex = m[2] ? text.indexOf(m[2], m[1].length) : -1;
        const titleIndex = text.indexOf(m[3], m[2] ? todoIndex + m[2].length : m[1].length);
        blocks.push({
          type: "heading",
          level: m[1].length,
          todo: m[2] ?? null,
          done: DONE.includes(m[2]),
          title: m[3],
          todoAt: at + todoIndex,
          titleAt: at + titleIndex,
          tags: m[4] ? m[4].split(":").filter(Boolean) : [],
          start: at,
          end: startOf(i + 1),
        });
        i++;
        if (i < lines.length && /^\s*(CLOSED|SCHEDULED|DEADLINE):/.test(lines[i].text)) {
          blocks.push({ type: "planning", line: lines[i], start: lines[i].at, end: startOf(i + 1) });
          i++;
        }
      } else if ((m = DRAWER.exec(text)) && m[1].toUpperCase() !== "END") {
        const props = {};
        let j = i + 1;
        while (j < lines.length && !/^\s*:END:\s*$/i.test(lines[j].text)) {
          const p = /^\s*:([^:\s]+):\s*(.*)$/.exec(lines[j].text);
          if (p) props[p[1].toUpperCase()] = p[2].trim();
          j++;
        }
        blocks.push({ type: "drawer", name: m[1].toUpperCase(), props, start: at, end: startOf(j + 1) });
        i = j + 1;
      } else if ((m = /^#\+begin_(\w+) ?(.*)$/i.exec(text))) {
        const closing = new RegExp(`^#\\+end_${m[1]}\\s*$`, "i");
        let j = i + 1;
        while (j < lines.length && !closing.test(lines[j].text)) j++;
        blocks.push({ type: "block", kind: m[1].toLowerCase(), arg: m[2].trim(), lines: lines.slice(i + 1, j), start: at, end: startOf(j + 1) });
        i = j + 1;
      } else if ((m = /^#\+(\w+):\s?(.*)$/.exec(text))) {
        blocks.push({ type: "keyword", key: m[1].toLowerCase(), value: m[2], valueAt: at + text.length - m[2].length, line: lines[i], start: at, end: startOf(i + 1) });
        i++;
      } else if (/^-{5,}\s*$/.test(text)) {
        blocks.push({ type: "hr", start: at, end: startOf(i + 1) });
        i++;
      } else if (/^\s*\|/.test(text)) {
        let j = i;
        while (j < lines.length && /^\s*\|/.test(lines[j].text)) j++;
        blocks.push({ type: "table", lines: lines.slice(i, j), start: at, end: startOf(j) });
        i = j;
      } else if (ITEM.test(text)) {
        let j = i;
        while (j < lines.length && lines[j].text.trim() !== "" && (ITEM.test(lines[j].text) || /^\s+\S/.test(lines[j].text))) j++;
        blocks.push({ type: "list", lines: lines.slice(i, j), start: at, end: startOf(j) });
        i = j;
      } else {
        let j = i + 1;
        while (j < lines.length && lines[j].text.trim() !== "" && !startsBlock(lines[j].text)) j++;
        blocks.push({ type: "paragraph", lines: lines.slice(i, j), start: at, end: startOf(j) });
        i = j;
      }
    }
    return { src, blocks, headings: outline(src, blocks) };
  }

  /** The headings as notes: each with its subtree's end, its drawer's properties, its tie, and its parents. */
  function outline(src, blocks) {
    const headings = [];
    const stack = [];
    blocks.forEach((b, k) => {
      if (b.type !== "heading") return;
      let next = blocks[k + 1];
      if (next?.type === "planning") next = blocks[k + 2];
      const props = next?.type === "drawer" && next.name === "PROPERTIES" ? next.props : {};
      while (stack.length && stack.at(-1).level >= b.level) stack.pop();
      const heading = {
        ...b,
        subtreeEnd: src.length,
        props,
        id: props.ID ?? null,
        tie: props.AMA_SOURCE ? { source: props.AMA_SOURCE, from: props.AMA_FROM ?? props.AMA_SOURCE, range: props.AMA_RANGE ?? null } : null,
        parents: stack.map((h) => h.title),
      };
      headings.push(heading);
      stack.push(heading);
    });
    // A heading's subtree ends at the next heading of its level or above.
    headings.forEach((h, k) => {
      h.subtreeEnd = src.length;
      for (let n = k + 1; n < headings.length; n++)
        if (headings[n].level <= h.level) {
          h.subtreeEnd = headings[n].start;
          break;
        }
    });
    return headings;
  }

  const el = (tag, cls, block) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (block) e.dataset.b = `${block.start},${block.end}`;
    return e;
  };
  /** A piece of rendered text that stands at `s` in the source. */
  const t = (text, s, cls) => {
    const e = el("span", cls ? `t ${cls}` : "t");
    e.dataset.s = s;
    e.textContent = text;
    return e;
  };
  /** A part that the cursor skips: it stands for markup, not for text. */
  const fixed = (tag, cls, text) => {
    const e = el(tag, cls);
    e.contentEditable = "false";
    e.textContent = text;
    return e;
  };

  /** The text of one line into `parent`, without its markup. `base` is where `text` starts in the source. */
  function inline(parent, text, base) {
    INLINE.lastIndex = 0;
    let last = 0;
    for (let m = INLINE.exec(text); m; m = INLINE.exec(text)) {
      if (m.index > last) parent.append(t(text.slice(last, m.index), base + last));
      if (m[1] !== undefined) {
        const a = el("a", "link");
        a.dataset.href = m[1];
        a.title = m[1];
        const labelAt = m[2] !== undefined ? m.index + 2 + m[1].length + 2 : m.index + 2;
        a.append(t(m[2] ?? m[1], base + labelAt));
        parent.append(a);
      } else {
        const [tag, content] =
          m[3] !== undefined ? ["b", m[3]] : m[4] !== undefined ? ["i", m[4]] : m[5] !== undefined ? ["code", m[5]] : m[6] !== undefined ? ["code", m[6]] : ["s", m[7]];
        const e = el(tag);
        e.append(t(content, base + m.index + 1));
        parent.append(e);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.append(t(text.slice(last), base + last));
  }

  /** Lines of prose into `parent`: a line break of the source shows as a space. */
  function prose(parent, lines) {
    lines.forEach((l, k) => {
      const indent = l.text.length - l.text.trimStart().length;
      inline(parent, l.text.slice(indent), l.at + indent);
      if (k < lines.length - 1) parent.append(t(" ", l.at + l.text.length));
    });
  }

  /** The rendered document. `folds` adds a fold mark to each heading. */
  function render(doc, { folds = false } = {}) {
    const root = el("div", "doc");
    for (const b of doc.blocks) {
      let e;
      if (b.type === "keyword" && b.key === "title") {
        e = el("h1", "title", b);
        inline(e, b.value, b.valueAt);
      } else if (b.type === "keyword") {
        e = el("div", "kw", b);
        e.append(t(b.line.text, b.line.at));
      } else if (b.type === "heading") {
        e = el("div", `h l${Math.min(b.level, 4)}${b.done ? " is-done" : ""}`, b);
        e.dataset.level = b.level;
        if (folds) e.append(fixed("span", "fold", "▾"));
        if (b.todo) e.append(t(b.todo, b.todoAt, `todo ${b.done ? "done" : "open"}`));
        const title = el("span", "title-text");
        inline(title, b.title, b.titleAt);
        e.append(title);
        if (b.tags.length) {
          const tags = el("span", "tags");
          tags.contentEditable = "false";
          for (const tag of b.tags) tags.append(Object.assign(el("span", "tag"), { textContent: tag }));
          e.append(tags);
        }
      } else if (b.type === "planning") {
        e = el("div", "planning", b);
        const indent = b.line.text.length - b.line.text.trimStart().length;
        e.append(t(b.line.text.slice(indent), b.line.at + indent));
      } else if (b.type === "drawer") {
        const tie = b.props.AMA_SOURCE;
        const label = tie
          ? `↗ ${b.props.AMA_FROM ?? tie}${b.props.AMA_RANGE ? " · marked text" : ""}`
          : `⋯ ${b.name === "PROPERTIES" ? "properties" : b.name.toLowerCase()}`;
        e = fixed("div", tie ? "tie" : "drawer", label);
        e.dataset.b = `${b.start},${b.end}`;
      } else if (b.type === "paragraph") {
        e = el("p", "", b);
        prose(e, b.lines);
      } else if (b.type === "list") {
        e = el("div", "list", b);
        for (const l of b.lines) {
          const m = ITEM.exec(l.text);
          const row = el("div", "li");
          if (m) {
            row.style.paddingLeft = `${m[1].length * 9}px`;
            row.append(fixed("span", "bullet", /\d/.test(m[2]) ? m[2] : "•"));
            if (m[3]) {
              const box = fixed("span", "box", "");
              box.dataset.at = l.at + l.text.indexOf("[");
              row.append(box);
              if (/x/i.test(m[3])) row.classList.add("checked");
            }
            const text = el("span", "item-text");
            inline(text, m[4], l.at + l.text.length - m[4].length);
            row.append(text);
          } else {
            const indent = l.text.length - l.text.trimStart().length;
            row.style.paddingLeft = `${indent * 9}px`;
            const text = el("span", "item-text");
            inline(text, l.text.slice(indent), l.at + indent);
            row.append(text);
          }
          e.append(row);
        }
      } else if (b.type === "table") {
        e = el("table", "", b);
        const rule = /^\s*\|[-+|]+\s*$/;
        let head = b.lines.some((l) => rule.test(l.text));
        for (const l of b.lines) {
          if (rule.test(l.text)) {
            head = false;
            continue;
          }
          const tr = el("tr");
          let p = l.text.indexOf("|") + 1;
          while (p < l.text.length) {
            let q = l.text.indexOf("|", p);
            if (q < 0) q = l.text.length;
            const raw = l.text.slice(p, q);
            if (q === l.text.length && raw.trim() === "") break;
            const cell = el(head ? "th" : "td");
            inline(cell, raw.trim(), l.at + p + raw.length - raw.trimStart().length);
            tr.append(cell);
            p = q + 1;
          }
          e.append(tr);
        }
      } else if (b.type === "block" && b.kind === "quote") {
        e = el("blockquote", "", b);
        const p = el("p");
        prose(p, b.lines);
        e.append(p);
      } else if (b.type === "block") {
        e = el("pre", "code", b);
        if (b.arg) e.append(fixed("span", "lang", b.arg.split(" ")[0]));
        for (const l of b.lines) {
          if (l.text) e.append(t(l.text, l.at));
          e.append(t("\n", l.at + l.text.length));
        }
      } else {
        e = el("hr", "", b);
      }
      root.append(e);
    }
    root._spans = [...root.querySelectorAll("span.t")].filter((s) => s.firstChild).sort((a, b) => a.dataset.s - b.dataset.s);
    return root;
  }

  const startOfSpan = (s) => Number(s.dataset.s);
  const endOfSpan = (s) => Number(s.dataset.s) + s.firstChild.length;

  /** The place in the source of a cursor in the rendered document `root`. */
  function srcFromCaret(root, node, offset) {
    const span = node.nodeType === Node.TEXT_NODE ? node.parentElement : null;
    if (span?.classList.contains("t")) return startOfSpan(span) + offset;
    // Between pieces of text: the end of the text before it in the same block, or else the start of the next text.
    const point = document.createRange();
    point.setStart(node, offset);
    point.collapse(true);
    const block = (node.nodeType === Node.TEXT_NODE ? node.parentElement : node).closest?.("[data-b]");
    let before = null;
    for (const s of root._spans) {
      if (point.comparePoint(s.firstChild, 0) > 0) return before && block?.contains(before) ? endOfSpan(before) : startOfSpan(s);
      before = s;
    }
    return before ? endOfSpan(before) : 0;
  }

  /** The cursor in the rendered document `root` for the place `pos` in the source: the nearest text when `pos` is in markup. */
  function caretFromSrc(root, pos) {
    const spans = root._spans;
    if (!spans.length) return { node: root, offset: 0 };
    let low = 0;
    let high = spans.length - 1;
    let k = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (startOfSpan(spans[mid]) <= pos) {
        k = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    const s = spans[k];
    if (pos < startOfSpan(s)) return { node: s.firstChild, offset: 0 };
    if (pos <= endOfSpan(s)) return { node: s.firstChild, offset: pos - startOfSpan(s) };
    const next = spans[k + 1];
    if (next && startOfSpan(next) - pos < pos - endOfSpan(s)) return { node: next.firstChild, offset: 0 };
    return { node: s.firstChild, offset: s.firstChild.length };
  }

  /** The notes folder: each file parsed, with its title and its project. */
  function load(files) {
    return files.map((f) => {
      const doc = parse(f.text);
      const keyword = (key) => doc.blocks.find((b) => b.type === "keyword" && b.key === key)?.value ?? null;
      return { ...f, doc, title: keyword("title") ?? f.path.split("/").pop(), project: keyword("ama_project"), headings: doc.headings };
    });
  }

  return { parse, render, srcFromCaret, caretFromSrc, load, inline };
})();
