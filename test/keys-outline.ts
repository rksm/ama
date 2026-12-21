// Keyboard check of the overview's outline in headless Chrome: branches
// under the agent that they were forked from, a worker under the agent
// that started it (src/view/outline.ts, BRIEF.org, "Branches on the
// overview"). `just keys` runs it with the other key checks.
//
// The family is real, as in keys-log.ts: a fake agent on a Claude Code
// transcript that the check writes, and branches that the fork route
// starts at its blocks.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { OlderPage } from "../src/server/conversation.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("outline");
const CLAUDE_DIR = join(session.dir, "claude");
const PROJECT = join(CLAUDE_DIR, "projects", "-tmp");
const TRANSCRIPT = { agent: "claude", configDir: CLAUDE_DIR };

setDefaultTimeout(CHECK_MS);

/** The family's turns: their prompts and their minutes before now. */
const R1 = ["Calls drop for good when the relay restarts. Find out why.", 60];
const R2 = ["What does B need on the relay's side?", 53];
const R3 = ["Start with A. Keep the patch small.", 47];
const B3 = ["Build B instead of A: the going-away frame.", 46];
const H3 = ["Try the resume token in a header.", 20];
type Turn = typeof R1;

/** A Claude Code transcript of the turns, each a prompt and a reply a minute later. */
function transcript(sessionId: string, turns: Turn[]): string {
  let parent: string | null = null;
  const line = (minutes: number, record: object) => {
    const uuid = crypto.randomUUID();
    const text = `${JSON.stringify({
      ...record,
      uuid,
      parentUuid: parent,
      sessionId,
      cwd: "/tmp",
      timestamp: new Date(Date.now() - minutes * 60_000).toISOString(),
    })}\n`;
    parent = uuid;
    return text;
  };
  return turns
    .map(
      ([prompt, minutes]) =>
        line(Number(minutes), {
          type: "user",
          message: { role: "user", content: String(prompt) },
        }) +
        line(Number(minutes) - 1, {
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: `Done: ${prompt}` }],
            stop_reason: "end_turn",
            usage: { input_tokens: 20_000, output_tokens: 500 },
          },
        }),
    )
    .join("");
}

let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
let base = "";
/** The branch of the root after its turn 2. */
let b = "";
/** The branch of `b` at turn 2, which `b` shares with the root. */
let header = "";

const post = (path: string, body: object) =>
  fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base.slice(0, -1) },
    body: JSON.stringify(body),
  });

async function agentView(id: string) {
  const res = await fetch(new URL("api/agents", base));
  const view = (await res.json()) as AgentsJson;
  return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === id);
}

/** Forks `source` after the turn of `turn`, names the branch, and writes its transcript of `turns`. Returns its ID. */
async function branch(
  source: string,
  name: string,
  turn: Turn,
  turns: Turn[],
): Promise<string> {
  const res = await fetch(
    new URL(`api/agents/local/${source}/conversation`, base),
  );
  const { entries } = (await res.json()) as OlderPage;
  const reply = entries.find(
    (e) => e.kind === "reply" && "text" in e && e.text === `Done: ${turn[0]}`,
  );
  if (!reply) throw new Error(`no reply to "${turn[0]}" in ${source}`);
  const forked = await post(`api/agents/local/${source}/fork`, {
    name,
    id: crypto.randomUUID(),
    at: reply.at,
  });
  if (!forked.ok) throw new Error(`fork: ${await forked.text()}`);
  const { agentId } = (await forked.json()) as { agentId: string };
  await waitFor(
    async () => !!(await agentView(agentId))?.session?.value,
    "the branch's conversation",
  );
  const own = (await agentView(agentId))?.session?.value ?? "";
  await Bun.write(join(PROJECT, `${own}.jsonl`), transcript(own, turns));
  return agentId;
}

const ROWS = `[...document.querySelectorAll(".buffer.overview #rows tr.agent")]`;
/** Each agent row: its agent's ID, its depth in the outline, and "slim" for a row that the filters hide. */
const rows = () =>
  js<string[]>(
    `${ROWS}.map((tr) => [tr.dataset.key.split("/")[1], tr.style.getPropertyValue("--depth").trim() || "0", ...(tr.classList.contains("slim") ? ["slim"] : [])].join(" "))`,
  );
const row = (id: string) =>
  `document.querySelector('.buffer.overview tr.agent[data-key="agent local/${id}"]')`;
const select = async (id: string) => {
  await js(`${row(id)}.querySelector("td.when").click()`);
  await until(`${row(id)}.classList.contains("selected")`);
};
const echo = () =>
  js<string>(`document.querySelector("#echo")?.textContent ?? ""`);

async function overview(query = ""): Promise<void> {
  await load(new URL(query, base).href);
  await until(`${ROWS}.length > 0`);
}

beforeAll(async () => {
  session.start();
  mkdirSync(PROJECT, { recursive: true });
  const conversation = crypto.randomUUID();
  await Bun.write(
    join(PROJECT, `${conversation}.jsonl`),
    transcript(conversation, [R1, R2, R3]),
  );
  const workspace = await session.workspace("relay", "relay", "/tmp");
  await session.agent("relay", workspace, {
    name: "relay reconnect",
    folder: "/tmp",
    continue: conversation,
    transcript: TRANSCRIPT,
  });
  await session.agent("docs", workspace, {
    name: "relay docs",
    folder: "/tmp",
  });
  // A fork runs the agent's profile as config.yaml names it.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `profiles:\n  fake: ${fakeConfigProfile(TRANSCRIPT)}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(
    async () => (await agentView("relay"))?.session?.agent === "claude",
    "the root's session",
  );
  await post("api/settings", { showSubAgents: true });
  b = await branch("relay", "reconnect B", R2, [R1, R2, B3]);
  header = await branch(b, "token in header", R2, [R1, R2, H3]);
  await session.agent("review", workspace, {
    name: "review B diff",
    folder: "/tmp",
    parent: b,
  });
  await session.reportAgent(header, "claude", "working");
  await waitFor(
    async () => (await agentView(header))?.status === "working",
    "the working branch",
  );
  await startChrome(join(session.dir, "chrome"), base);
}, 120_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

test("a branch nests under the agent that it was forked from, and a worker under its starter, before the branches", async () => {
  await overview("?sort=age-desc");
  expect(await rows()).toEqual([
    "relay 0",
    `${b} 1`,
    "review 2",
    `${header} 2`,
    "docs 0",
  ]);
  // The branch names the turn that it left at, and the line's agent where
  // the log draws it from another one than its parent.
  const lineage = (id: string) =>
    js<string>(`${row(id)}.querySelector(".lineage").textContent`);
  expect(await lineage(b)).toBe("⑂ turn 2");
  expect(await lineage(header)).toBe("⑂ turn 2 of relay reconnect");
  expect(
    await js<number>(`${row(header)}.querySelectorAll(".guides i").length`),
  ).toBeGreaterThan(0);
});

test("→ and ← move down and up the tree, ^ selects the parent, and M-N and M-P step through the family's branches", async () => {
  await overview("?sort=age-desc");
  await select("relay");
  await press("<right>");
  expect(await selected()).toEqual([`agent local/${b}`]);
  await press("<right>");
  expect(await selected()).toEqual(["agent local/review"]);
  await press("^");
  expect(await selected()).toEqual([`agent local/${b}`]);
  // The worker is no branch.
  await press("M-N");
  expect(await selected()).toEqual([`agent local/${header}`]);
  await press("M-N");
  expect(await echo()).toBe("The family's last branch");
  await press("M-P");
  await press("M-P");
  expect(await selected()).toEqual(["agent local/relay"]);
  await press("^");
  expect(await echo()).toBe("Not a branch or a worker");
  await select(header);
  await press("<left>");
  await press("<left>");
  expect(await selected()).toEqual(["agent local/relay"]);
});

test("TAB folds the rows under an agent into a summary, a click on it unfolds them, and TAB on a plain row does nothing", async () => {
  await overview("?sort=age-desc");
  // The line of the rows under a row starts in that row, while they show.
  const stem = (id: string) =>
    js<number>(
      `${row(id)}.querySelector(".stem")?.getBoundingClientRect().height ?? 0`,
    );
  expect(await stem("relay")).toBeGreaterThan(0);
  expect(await stem(b)).toBeGreaterThan(0);
  expect(await stem(header)).toBe(0);
  await select(b);
  await press("TAB");
  expect(await rows()).toEqual(["relay 0", `${b} 1`, "docs 0"]);
  expect(await stem(b)).toBe(0);
  expect(await selected()).toEqual([`agent local/${b}`]);
  const summary = `${row(b)}.querySelector("td.pane .fold-sum")`;
  expect(await js<string>(`${summary}.textContent.trim()`)).toBe("⑂ 2 ▸");
  expect(
    await js<string[]>(
      `[...${summary}.querySelectorAll(".square")].map((s) => s.className)`,
    ),
  ).toEqual(["square s-unsummarized", "square s-working"]);
  // The view saves the fold with the folded groups.
  expect(
    await js<string[]>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view")).collapsed`,
    ),
  ).toEqual([`agent local/${b}`]);
  await js(`${summary}.click()`);
  await until(`${ROWS}.length === 5`);
  await select(b);
  await press("TAB");
  await until(`${ROWS}.length === 3`);
  await press("<right>");
  await until(`${ROWS}.length === 5`);
  // A row without rows under it has nothing to fold: its group stays open.
  await select("docs");
  await press("TAB");
  await select(header);
  await press("TAB");
  expect(await rows()).toHaveLength(5);
  expect(await selected()).toEqual([`agent local/${header}`]);
  // On the group's header, TAB folds the group.
  await press("u");
  await press("TAB");
  await until(`${ROWS}.length === 0`);
  await press("TAB");
  await until(`${ROWS}.length === 5`);
});

test("S-TAB on an agent folds the families of its group and unfolds them again, and on a header folds the groups", async () => {
  await overview("?sort=age-desc");
  // From a row deep in a family: its root folds and takes the selection.
  await select(header);
  await press("S-TAB");
  expect(await rows()).toEqual(["relay 0", "docs 0"]);
  expect(await selected()).toEqual(["agent local/relay"]);
  // From a row without a family, the group's families unfold, down to their last row.
  await select("docs");
  await press("S-TAB");
  expect(await rows()).toHaveLength(5);
  // A fold below the roots counts as not all folded: the roots fold.
  await select(b);
  await press("TAB");
  expect(await rows()).toHaveLength(3);
  await press("S-TAB");
  expect(await rows()).toEqual(["relay 0", "docs 0"]);
  await press("S-TAB");
  expect(await rows()).toHaveLength(5);
  // On the header, S-TAB folds all groups, and unfolds them.
  await press("u");
  await press("S-TAB");
  await until(`${ROWS}.length === 0`);
  await press("S-TAB");
  await until(`${ROWS}.length === 5`);
  // Flat rows, as in the grouping by status, have no family to fold.
  await overview("?sort=age-desc&group=status");
  await select("relay");
  await press("S-TAB");
  expect(await rows()).toHaveLength(5);
});

test("a parent that the filters hide stays as a slim row, so the tree keeps its shape", async () => {
  await overview("?status=working");
  expect(await rows()).toEqual(["relay 0 slim", `${b} 1 slim`, `${header} 2`]);
  expect(
    await js<string>(`${row(b)}.querySelector("td.note").textContent`),
  ).toBe("hidden by the filters");
  // A slim row is its agent's row: the keys reach it.
  await select(header);
  await press("^");
  expect(await selected()).toEqual([`agent local/${b}`]);
});

test("in compact view, branch rows indent and their stems and guides align with the status dots", async () => {
  type Geom = {
    dot: { left: number; cx: number; cy: number; bottom: number };
    stem: { left: number; cx: number; top: number } | null;
    own: { cls: string; left: number; right: number; bottom: number } | null;
  };
  const geom = (id: string) =>
    js<Geom>(`(() => {
      const tr = ${row(id)};
      const dot = tr.querySelector(".dot").getBoundingClientRect();
      const stem = tr.querySelector(".stem")?.getBoundingClientRect();
      const own = tr.querySelector(".guides i:last-child");
      const rect = own?.getBoundingClientRect();
      return {
        dot: { left: dot.left, cx: (dot.left + dot.right) / 2, cy: (dot.top + dot.bottom) / 2, bottom: dot.bottom },
        stem: stem ? { left: stem.left, cx: (stem.left + stem.right) / 2, top: stem.top } : null,
        own: rect ? { cls: own.className, left: rect.left, right: rect.right, bottom: rect.bottom } : null,
      };
    })()`);

  try {
    await overview("?sort=age-desc");
    await press("t");
    await press("c");
    await until(
      `document.querySelector(".buffer.overview").classList.contains("compact")`,
    );

    for (const width of [1280, 800]) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const r = await geom("relay");
      const m = await geom(b);
      const w = await geom("review");
      const h = await geom(header);

      // Each level indents its dot by a full step.
      expect(m.dot.left - r.dot.left).toBeGreaterThanOrEqual(14);
      expect(w.dot.left - m.dot.left).toBeGreaterThanOrEqual(14);
      expect(Math.abs(h.dot.left - w.dot.left)).toBeLessThan(1);

      // Each parent's stem leaves under the center of its dot, and lines up with its children's guides.
      if (!r.stem || !m.stem || !m.own || !w.own || !h.own) {
        throw new Error("expected compact outline stems and guides");
      }
      expect(r.stem.top).toBeGreaterThan(r.dot.bottom);
      expect(Math.abs(r.stem.cx - r.dot.cx)).toBeLessThan(1);
      expect(Math.abs(m.stem.cx - m.dot.cx)).toBeLessThan(1);
      expect(Math.abs(m.own.left - r.stem.left)).toBeLessThan(0.5);
      expect(Math.abs(w.own.left - m.stem.left)).toBeLessThan(0.5);
      expect(Math.abs(h.own.left - m.stem.left)).toBeLessThan(0.5);

      // The horizontal arm stops before the child's dot and elbows meet the dot's middle.
      expect(m.own.right).toBeLessThan(m.dot.left);
      expect(h.own.right).toBeLessThan(h.dot.left);
      expect(Math.abs(m.own.bottom - m.dot.cy)).toBeLessThan(1.5);
      expect(Math.abs(h.own.bottom - h.dot.cy)).toBeLessThan(1.5);
    }

    // A slim ancestor in compact view keeps its elbow centered on its status dot.
    await overview("?status=working");
    if (
      !(await js<boolean>(
        `document.querySelector(".buffer.overview").classList.contains("compact")`,
      ))
    ) {
      await press("t");
      await press("c");
      await until(
        `document.querySelector(".buffer.overview").classList.contains("compact")`,
      );
    }
    const slimB = await geom(b);
    if (!slimB.own) throw new Error("expected guide on slim compact row");
    expect(Math.abs(slimB.own.bottom - slimB.dot.cy)).toBeLessThan(1.5);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
    await overview("?sort=age-desc");
    if (
      await js<boolean>(
        `document.querySelector(".buffer.overview").classList.contains("compact")`,
      )
    ) {
      await press("t");
      await press("c");
      await until(
        `!document.querySelector(".buffer.overview").classList.contains("compact")`,
      );
    }
  }
});

test("grouped by status, the rows stand flat, and a branch names its line of parents", async () => {
  await overview("?group=status");
  expect((await rows()).every((line) => line.endsWith(" 0"))).toBe(true);
  expect(
    await js<string>(`${row(header)}.querySelector(".lineage").textContent`),
  ).toBe("⑂ turn 2 of relay reconnect › reconnect B");
  expect(
    await js<string>(`${row("review")}.querySelector(".lineage").textContent`),
  ).toBe("↳ relay reconnect › reconnect B");
  expect(
    await js<number>(
      `document.querySelectorAll(".buffer.overview .guides").length`,
    ),
  ).toBe(0);
});

test("with t B off, the rows stand flat in the sort's order, the selected row's family shows a bar, and M-N steps through its branches", async () => {
  await overview();
  await press("t");
  await press("B");
  await until(`${ROWS}.every((tr) => !tr.style.getPropertyValue("--depth"))`);
  // The rows stand where the sort puts them, as the server's view has them.
  const res = await fetch(new URL("api/agents", base));
  const { groups } = (await res.json()) as AgentsJson;
  const order = groups.flatMap((g) => g.agents).map((a) => a.agentId);
  expect((await rows()).map((line) => line.split(" ")[0])).toEqual(order);
  expect(
    await js<string>(`${row(header)}.querySelector(".lineage").textContent`),
  ).toBe("⑂ turn 2 of relay reconnect › reconnect B");
  // In the table, the line is longer than its 36ch, so it breaks before
  // the "›" and keeps the agent's column narrow.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    const tops = await js<number[]>(
      `[...${row(header)}.querySelectorAll(".lineage .part")].map((p) => p.getBoundingClientRect().top)`,
    );
    expect(tops).toHaveLength(2);
    expect(tops[1]).toBeGreaterThan(tops[0] ?? 0);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
  const kin = () =>
    js<string[]>(
      `${ROWS}.filter((tr) => tr.classList.contains("kin")).map((tr) => tr.dataset.key.split("/")[1])`,
    );
  // The family's branches in the rows' order; the worker is no branch.
  const family = order.filter((id) => ["relay", b, header].includes(id));
  await select(family[0] ?? "");
  expect((await kin()).toSorted()).toEqual(
    ["relay", b, header, "review"].toSorted(),
  );
  await press("M-N");
  expect(await selected()).toEqual([`agent local/${family[1]}`]);
  await press("M-N");
  expect(await selected()).toEqual([`agent local/${family[2]}`]);
  await press("M-N");
  expect(await echo()).toBe("The family's last row");
  await select("docs");
  expect(await kin()).toEqual([]);
  // t B again keeps the family together.
  await press("t");
  await press("B");
  await until(`${ROWS}.some((tr) => tr.style.getPropertyValue("--depth"))`);
});

test("C-x g shows the selected agent's conversation with the log of its branches on its left", async () => {
  await overview();
  await select(header);
  await press("C-x g");
  await until(`!!document.querySelector(".part.log .log-row")`);
  await until(`!!document.querySelector(".part.conversation")`);
  expect(
    await js<string>(
      `document.querySelector(".part.log .ref.current")?.textContent ?? ""`,
    ),
  ).toContain("token in header");
});

test("a merge marks its source's row and its target's row", async () => {
  const merged = await post("api/agents/local/relay/merge", {
    source: b,
    way: "message",
    text: "B works: the going-away frame is in.",
  });
  expect(merged.ok).toBe(true);
  await overview("?sort=age-desc");
  const lines = (id: string) =>
    js<string[]>(
      `[...${row(id)}.querySelectorAll(".lineage")].map((line) => line.textContent)`,
    );
  await until(`!!${row(b)}.querySelector("td.pane .merged-tag")`);
  expect(await lines(b)).toEqual(["⑂ turn 2", "⇢ relay reconnect just now"]);
  expect(await lines("relay")).toEqual(["⇠ merged reconnect B just now"]);
});

test("a closed parent stays as a dim row over its open branches, RET shows its closed conversation, and a row counts its closed branches", async () => {
  await session.ama(["agent", "close", b]);
  await overview("?sort=age-desc");
  await until(`${row(b)}?.classList.contains("slim")`);
  // The closed branch keeps its place under the root, with its open rows under it.
  const drawn = await rows();
  const from = drawn.indexOf("relay 0");
  expect(drawn.slice(from, from + 4)).toEqual([
    "relay 0",
    `${b} 1 slim`,
    "review 2",
    `${header} 2`,
  ]);
  expect(
    await js<string>(`${row(b)}.querySelector(".badge").textContent`),
  ).toBe("Closed");
  expect(
    await js<string>(`${row(b)}.querySelector("td.note").textContent`),
  ).toBe("closed just now");
  // A closed row takes no action on an agent, and no menu.
  expect(await js<boolean>(`!${row(b)}.querySelector("button.more")`)).toBe(
    true,
  );
  await select(b);
  await press("S");
  await press("u");
  expect(await echo()).toBe("This agent is closed");
  // ^ on a branch of the closed parent selects it, and RET shows what it did.
  await select(header);
  await press("^");
  expect(await selected()).toEqual([`agent local/${b}`]);
  await press("RET");
  await until(`location.pathname.startsWith("/closed/")`);
  expect(await js<string>("location.pathname")).toBe(`/closed/local/${b}`);

  // A closed branch without open rows under it shows as a count on its parent.
  await session.ama(["agent", "close", header]);
  await overview("?sort=age-desc");
  await until(`!!${row(b)}.querySelector(".closed-count")`);
  expect(
    await js<string>(`${row(b)}.querySelector(".closed-count").textContent`),
  ).toBe("+1 closed");
  expect((await rows()).includes(`${header} 2`)).toBe(false);
});
