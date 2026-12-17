// The team belongs to a window while that window visits the lead and its
// workers. Switching conversations remounts the view. Keep only the address
// and reading position here and read live membership from the page store.
import type { AgentView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentParts } from "../view/agent-links.ts";
import type { TeamEdit, TeamMember } from "../view/team.ts";
import { findMachine, visibleTeam } from "../view/view.ts";
import { agentAddress, agentHref } from "./agent-links.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { startAvy } from "./avy-ui.ts";
import { type Place, readPlace } from "./buffers.ts";
import { conversationSide } from "./conversation-side.ts";
import { go, openAllNotes, openAllPins, windowOf } from "./frame.ts";
import {
  copyToClipboard,
  echo,
  placeOf,
  type Run,
  registerKeys,
} from "./keyboard.ts";
import { type Move, type PrefixArg, WORKERS } from "./keys.ts";
import { openPalette } from "./palette.ts";
import { createPoint } from "./point.ts";
import { savedKeys } from "./start.ts";
import { store } from "./store.ts";
import { type WorkerView, workerId, workerRows } from "./worker-rows.ts";

interface Kept extends WorkerView {
  lead: string;
  visiting?: string;
  keys: boolean;
  place?: Place;
}

const shown = new Map<string, Kept>();

function readKept(saved: unknown): Kept | undefined {
  if (!saved || typeof saved !== "object") return;
  const { lead, visiting, keys, filter, folded, expanded, place } =
    saved as Partial<Kept>;
  if (typeof lead !== "string" || workerId(lead) !== lead) return;
  const strings = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((s): s is string => typeof s === "string")
      : [];
  return {
    lead,
    visiting: typeof visiting === "string" ? visiting : undefined,
    keys: keys === true,
    filter: typeof filter === "string" ? filter : "",
    folded: strings(folded),
    expanded: strings(expanded),
    place: readPlace(place),
  };
}

const MARKUP = `
<header class="page-head">
  <nav class="mode-line" aria-label="Workers">
    <strong class="segment">Workers <span class="count"></span></strong>
    <button type="button" class="segment clip" data-command="back-to-lead" title="Return to the lead"></button>
    <span class="spacer"></span>
    <button type="button" class="segment" data-command="add-worker">Add <kbd data-key="add-worker"></kbd></button>
    <button type="button" class="segment" data-command="quit-workers"><span></span><kbd data-key="quit-workers"></kbd></button>
  </nav>
  <div class="filter"><kbd data-key="filter-workers"></kbd><input type="search" aria-label="Filter workers" placeholder="Filter by name, topic or work"></div>
</header>
<div class="roster"></div>
<footer class="hints">
  <span><kbd data-key="next-row"></kbd> <kbd data-key="previous-row"></kbd> rows</span>
  <span><kbd data-key="toggle-fold"></kbd> fold</span>
  <span><kbd data-key="toggle-fold-all"></kbd> cycle levels</span>
  <span><kbd data-key="preview-worker"></kbd> preview</span>
  <span><kbd data-key="visit-worker"></kbd> open</span>
  <span><kbd data-key="windmove-left"></kbd> conversation</span>
  <button type="button" class="tool" data-command="help">Keys <kbd data-key="help"></kbd></button>
</footer>`;

export function workersPart(
  page: HTMLElement,
  main: HTMLElement,
  signal: AbortSignal,
  options: { current: string; saved: unknown; logOpen: boolean },
) {
  const { current } = options;
  const id = windowOf(main);
  const kept = readKept(options.saved) ?? (id && shown.get(id));
  let part: ReturnType<typeof mount> | undefined;
  if (
    !options.logOpen &&
    kept &&
    (current === kept.lead || current === kept.visiting)
  )
    part = mount(kept);
  else if (id) shown.delete(id);

  function close() {
    if (!part) return;
    if (id) shown.delete(id);
    part.stop();
    part = undefined;
  }

  function mount(state: Kept) {
    if (id) shown.set(id, state);
    const lead = agentParts(state.lead);
    const visiting = current !== state.lead;
    const closing = new AbortController();
    const until = AbortSignal.any([signal, closing.signal]);
    const { root, setKeys, onePart, resize } = conversationSide(
      page,
      main,
      "workers",
      until,
      state,
    );
    root.innerHTML = MARKUP;
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Workers");
    const find = (selector: string) =>
      root.querySelector(selector) as HTMLElement;
    const rows = find(".roster");
    const head = find("header");
    const hints = find("footer");
    const input = find("input") as HTMLInputElement;
    input.value = state.filter;
    const say = (text: string) => echo(text, false, until);
    let members: TeamMember[] = [];
    const key = () => keys.selectedItem()?.key;
    const selected = () => members.find((m) => m.id === key());

    // A worker can close or resume between the last render and the visit.
    let visitNumber = 0;
    async function visit(preview: boolean, block?: string) {
      const member = selected();
      if (!member) return fold();
      const request = ++visitNumber;
      const at = point
        .node()
        ?.parentElement?.closest<HTMLElement>("[data-block]");
      const source =
        block ??
        at?.dataset.block ??
        (member.request ? undefined : member.followUp?.block);
      try {
        const address = await agentAddress(
          member.id + (source ? `#${source}` : ""),
          true,
        );
        if (until.aborted || request !== visitNumber || key() !== member.id)
          return;
        state.visiting = member.id;
        keep();
        setKeys(preview && !onePart());
        go(main, address);
      } catch (error) {
        if (!until.aborted) say(errorMessage(error));
      }
    }

    function back() {
      visitNumber++;
      if (!visiting) return setKeys(false);
      state.visiting = undefined;
      keep();
      setKeys(!onePart());
      go(main, agentHref(state.lead));
    }

    // A filtered view can open topics without changing their normal folds.
    const topicKey = (key: string) =>
      state.filter.trim() ? `filter ${key}` : key;

    // Start with headings from a mixed or initial view. Only a second
    // press after showing the rows opens every worker's details.
    let rowsOnly = false;
    function cycleLevels() {
      const shown = keys.shownItems();
      const topics = shown
        .filter((row) => row.header)
        .map((row) => topicKey(row.key));
      if (!topics.length) return;
      const workers = shown.filter((row) => !row.header).map((row) => row.key);
      const selected = keys.selectedItem();
      const collapse = workers.length > 0 && !rowsOnly;
      state.folded = state.folded.filter((key) => !topics.includes(key));
      if (collapse) state.folded.push(...topics);
      state.expanded = rowsOnly ? workers : [];
      rowsOnly = !workers.length;
      render();
      keys.select(collapse ? selected?.group : selected?.key, true);
      point.follow();
    }

    function fold() {
      rowsOnly = false;
      const item = keys.selectedItem();
      if (!item) return;
      const list = item.header ? state.folded : state.expanded;
      const name = item.header ? topicKey(item.key) : item.key;
      const index = list.indexOf(name);
      if (index >= 0) list.splice(index, 1);
      else list.push(name);
      render();
      keys.select(item.key, true);
      point.follow();
    }

    async function edit(change: TeamEdit) {
      try {
        await postJson(agentUrl(lead.machine, lead.id, "team"), change, until);
      } catch (error) {
        if (!until.aborted)
          say(`Could not update workers. ${errorMessage(error)}`);
      }
    }

    function add() {
      openPalette([], "Add worker by machine:id or ama:machine:id", {
        signal: until,
        forTyped: (typed) => {
          const id = workerId(typed);
          if (id)
            return {
              label: `Add ${id}`,
              run: () => void edit({ action: "add", id }),
            };
        },
      });
    }

    function topic(rename: boolean) {
      const worker = selected();
      const item = key();
      const from =
        worker?.topic ?? (item?.startsWith("topic ") ? item.slice(6) : "");
      if (rename && !from) return say("Select a named topic");
      if (!rename && !worker) return say("Select a worker to move");
      const topics = rename
        ? []
        : [...new Set(members.map((m) => m.topic).filter(Boolean))].sort();
      const entry = (topic: string) => ({
        label: topic,
        run: () => {
          if (rename) void edit({ action: "rename", from, topic });
          else if (worker) void edit({ action: "move", id: worker.id, topic });
        },
      });
      openPalette(
        topics.map(entry),
        rename ? "Rename topic" : "Choose or type a topic",
        {
          signal: until,
          value: rename ? from : undefined,
          forTyped: (typed) => {
            const name = typed.trim();
            if (name && name !== from && !topics.includes(name))
              return entry(name);
          },
        },
      );
    }

    const move = (how: Move, arg?: PrefixArg) => {
      keys.moveSelection(how, arg);
      point.follow();
    };

    const run: Run<typeof WORKERS> = {
      "next-row": (arg) => move("next-row", arg),
      "previous-row": (arg) => move("previous-row", arg),
      "first-row": () => move("first-row"),
      "last-row": () => move("last-row"),
      "widen-workers": () => {
        if (!onePart()) resize(-0.05);
      },
      "narrow-workers": () => {
        if (!onePart()) resize(0.05);
      },
      "next-topic": (arg) => move("next-group", arg),
      "previous-topic": (arg) => move("previous-group", arg),
      "group-header": () => move("group-header"),
      "page-down": (arg) => move("page-down", arg),
      "page-up": (arg) => move("page-up", arg),
      recenter: () => {
        if (!point.recenter()) keys.recenter();
      },
      "toggle-fold": fold,
      "toggle-fold-all": cycleLevels,
      "filter-workers": () => {
        input.focus();
        input.select();
      },
      "preview-worker": () => void visit(true),
      "visit-worker": () => void visit(false),
      "back-to-lead": back,
      "show-workers": close,
      "quit-workers": () => (visiting ? back() : close()),
      "add-worker": add,
      "move-worker": () => topic(false),
      "rename-topic": () => topic(true),
      "unlink-worker": () => {
        const worker = selected();
        if (worker?.linked) void edit({ action: "remove", id: worker.id });
        else say("Select a linked agent");
      },
      "dismiss-report": () => {
        const worker = selected();
        if (worker?.followUp)
          void edit({
            action: "dismiss",
            id: worker.id,
            block: worker.followUp.block,
          });
        else say("Select a worker with a follow-up");
      },
      "avy-goto-char-timer": () => startAvy("timer", [point.text()]),
      "avy-goto-char-2-above": () => startAvy("above", [point.text()]),
      "avy-goto-char-2-below": () => startAvy("below", [point.text()]),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };
    const hasKeys = () => state.keys;
    const items = ".roster > [data-key]";
    const point = createPoint({
      view: root,
      blocks: items,
      has: hasKeys,
      block: () => rows.querySelector(".selected"),
      select: (key) => keys.select(key),
      moveBlock: (direction) =>
        keys.moveSelection(
          direction === "forward" ? "next-row" : "previous-row",
        ),
      selectEdge: (edge) => keys.moveSelection(`${edge}-row`),
      part: () => "workers",
      below: () => {},
      area: () => {
        const box = root.getBoundingClientRect();
        return {
          top: box.top + head.offsetHeight,
          bottom: box.bottom - hints.offsetHeight,
          scroller: root,
        };
      },
      hold: (action, follow = true) => {
        action();
        if (follow) point.follow();
      },
      saved: state.place?.text,
      copy: (text) => void copyToClipboard(text).then(() => say("Copied")),
      echo: say,
      signal: until,
    });
    const keys = registerKeys(
      root,
      {
        table: WORKERS,
        run,
        items,
        point,
        hasKeys,
        texts: () => [point.text()],
        place: state.place,
        placeState: () => ({ text: point.save() }),
        stepPart: (direction) => {
          if (direction !== "left") return false;
          setKeys(false);
          return true;
        },
      },
      until,
    );
    function keep() {
      state.place = placeOf(root);
    }
    function bind() {
      keys.bindKeys(savedKeys("workers"), savedKeys("palette"));
      find('[data-command="quit-workers"] span').textContent = visiting
        ? "Lead"
        : "Close";
      keys.showCommandKeys();
    }

    let last = "";
    let lastAgent: AgentView | undefined;
    function render(fromStore = false) {
      const now = Date.now();
      const target = findMachine(
        [...store.targets.values()].map((t) => t.info),
        lead.machine,
      );
      const agent = target && store.targets.get(target.id)?.agents.get(lead.id);
      if (fromStore && agent && lastAgent === agent) return;
      lastAgent = agent;
      members = agent ? (visibleTeam(agent, now) ?? []) : [];
      find('[data-command="back-to-lead"]').textContent =
        agent?.record.name || lead.id;
      const { html, count } = workerRows(members, state, current, now);
      find(".count").textContent = state.filter
        ? `${count}/${members.length}`
        : String(count);
      const empty = !store.loaded
        ? "Loading workers…"
        : !agent
          ? "Lead unavailable"
          : state.filter
            ? "No matching workers"
            : "No workers yet. Use Add to link an agent.";
      const next = html || `<p class="empty">${empty}</p>`;
      if (last === next) return;
      const saved = point.save();
      const row = rows.querySelector(".selected");
      const y = row?.getBoundingClientRect().top;
      last = next;
      rows.innerHTML = next;
      keys.updateSelection();
      if (!key()) keys.select(keys.shownItems()[0]?.key);
      keys.showCommandKeys();
      if (y !== undefined && row?.getAttribute("data-key") === key()) {
        const moved = rows.querySelector(".selected");
        if (moved) root.scrollTop += moved.getBoundingClientRect().top - y;
      }
      if (saved) point.restoreTo(saved);
      point.restore(!!agent);
    }
    const size = () => {
      root.style.setProperty("--head-height", `${head.offsetHeight}px`);
      root.style.setProperty("--hint-height", `${hints.offsetHeight}px`);
    };
    const observer = new ResizeObserver(size);
    observer.observe(head);
    observer.observe(hints);
    const timer = setInterval(render, 60_000);
    until.addEventListener("abort", () => {
      observer.disconnect();
      clearInterval(timer);
    });
    input.addEventListener("focus", () => setKeys(true));
    input.addEventListener("input", () => {
      rowsOnly = false;
      state.folded = state.folded.filter((key) => !key.startsWith("filter "));
      state.filter = input.value;
      render();
      const first = rows.querySelector<HTMLElement>(".member");
      if (first) keys.select(first.dataset.key, true);
    });
    rows.addEventListener(
      "click",
      (event) => {
        const row = (event.target as Element).closest<HTMLElement>(
          "[data-key]",
        );
        if (row) keys.select(row.dataset.key);
      },
      true,
    );
    rows.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const row = target.closest<HTMLElement>("[data-key]");
      if (!row) return;
      const button = target.closest("button");
      if (button?.dataset.command) return;
      if (
        button ||
        (row.hasAttribute("data-header") &&
          document.getSelection()?.isCollapsed)
      ) {
        button?.blur();
        if (button?.dataset.report) void visit(false, button.dataset.report);
        else fold();
      }
    });
    rows.addEventListener("dblclick", (event) => {
      const target = event.target as HTMLElement;
      if (!target.closest("button") && target.closest(".member"))
        void visit(false);
    });
    bind();
    size();
    setKeys(state.keys);
    render();
    return {
      state,
      back,
      enter: () => setKeys(true),
      stop: () => closing.abort(),
      snapshot() {
        keep();
        return state;
      },
      changed(config: boolean) {
        if (config) bind();
        render(true);
      },
    };
  }
  return {
    hasKeys: () => !!part?.state.keys,
    showing: () => !!part,
    enter() {
      if (!part) return false;
      part.enter();
      return true;
    },
    open() {
      if (part) return part.enter();
      part = mount({
        lead: current,
        keys: true,
        folded: ["quiet"],
        expanded: [],
        filter: "",
      });
    },
    back() {
      if (!part || part.state.lead === current) return false;
      part.back();
      return true;
    },
    close,
    snapshot: () => part?.snapshot(),
    changed: (config: boolean) => part?.changed(config),
  };
}
