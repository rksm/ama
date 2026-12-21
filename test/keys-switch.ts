// Browser check of a harness switch on the conversation page. Run it with
// `just keys ./test/keys-switch.ts`.
//
// One fake agent runs on the fake profile fake-a and continues a Claude
// Code transcript (src/runner/fixtures/switch.ts). config.yaml has a second
// fake profile, fake-b. The model switch lists the other profiles, their
// models, and the efforts, and opens the confirmation. fake-a's compaction
// lasts until a file exists (test/fake-slow-compact.ts), so the check sees
// a switch that waits for it, and cancels that. The check's stand-in of the
// agent's program answers every profile with the same models
// (startTestDashboard). A plan over 90% of the window comes from a stand-in
// of the page's fetch, since a fake model's window is large. Last, the
// agent switches to fake-b, and the page starts over on the chain. A second
// fake agent, new and without a transcript, holds nothing yet, so it
// switches without the confirmation. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeFake, claudeTranscript } from "../src/runner/fixtures/switch.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

/** The file that ends fake-a's compaction. */
const COMPACTED = join(session.dir, "compacted");
/** fake-a: a fake whose conversations are Claude Code transcripts, with a slow compaction. */
const fakeA = () => {
  const { args } = claudeFake(session.dir, "fake-a");
  return {
    harness: "fake",
    name: "fake-a",
    command: process.execPath,
    args: [join(import.meta.dir, "fake-slow-compact.ts"), COMPACTED, ...args],
    env: {},
  };
};

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let page = "";

beforeAll(async () => {
  session.start();
  const conversation = crypto.randomUUID();
  await claudeTranscript(session.dir, "fake-a", conversation);
  const workspace = await session.workspace("switch", "switch", "/tmp");
  const profile = fakeA();
  await Bun.write(
    join(session.dir, "config.yaml"),
    `profiles:
  fake-a:
    harness: fake
    command: ${JSON.stringify(profile.command)}
    args: ${JSON.stringify(profile.args)}
  fake-b:
    harness: fake
    command: ${JSON.stringify(process.execPath)}
    args: ${JSON.stringify(claudeFake(session.dir, "fake-b").args)}
  broken:
    harness: fake
    command: no-such-program-${process.pid}
    args: []
`,
  );
  await session.ama(
    [
      "agent",
      "start",
      "--id",
      "mover",
      "--name",
      "mover",
      "--profile",
      "-",
      "--folder",
      "/tmp",
      "--workspace",
      workspace,
      "--continue",
      conversation,
    ],
    JSON.stringify(profile),
  );
  await session.ama(
    [
      "agent",
      "start",
      "--id",
      "fresh",
      "--name",
      "fresh",
      "--profile",
      "-",
      "--folder",
      "/tmp",
      "--workspace",
      workspace,
    ],
    JSON.stringify(profile),
  );
  dashboard = await startTestDashboard(session);
  page = new URL("agents/local/mover", dashboard.url).href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The palette's entries, each as the text of its label, without its keys. */
const entries = () =>
  js<string[]>(
    `[...document.querySelectorAll("#palette-list li[role=option] .label")].map((l) => l.firstChild.textContent)`,
  );
/** Waits until the open palette asks `prompt`, as each list's note. */
const asks = (prompt: string) =>
  until(
    `document.getElementById("palette").open && document.querySelector("#palette input").placeholder === ${JSON.stringify(prompt)}`,
  );
/** Waits until the palette lists `label`, and picks it by typing its first word. */
async function pick(label: string) {
  await waitFor(async () => (await entries()).includes(label), label);
  await type(label.split(" ")[0] ?? "");
  await press("RET");
}
const dialogOpen = () =>
  js<boolean>(`document.getElementById("switch-dialog").open`);
const dialogText = (id: string) =>
  js<string>(`document.getElementById(${JSON.stringify(id)}).textContent`);
const shown = (id: string) =>
  js<boolean>(`!document.getElementById(${JSON.stringify(id)}).hidden`);

/** Loads the page and leaves the prompt box, which has the focus at first. */
async function open() {
  await load(page);
  await until(
    `document.querySelector("#entries")?.textContent.includes("Teal.")`,
  );
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
}

/** m, the profile, its model opus, and the effort high: the confirmation opens. */
async function confirmation(profile = "fake-b") {
  await pickSwitch(profile);
  await waitFor(dialogOpen, "the confirmation");
}

/** m, the profile, its model opus, and the effort high. */
async function pickSwitch(profile: string) {
  // Each list comes after an ask, so the check waits for its note first.
  await press("m");
  await asks("Switch fake to a model");
  await pick(`${profile} (the fake harness)`);
  await asks(
    `Move the conversation to ${profile} (the fake harness): pick a model`,
  );
  await pick("opus (claude-opus-5-5)");
  await asks("Effort for opus");
  // The efforts start on the model's default.
  expect(await entries()).toEqual(["low", "high · default"]);
  await press("RET");
}

/** A stand-in for the page's GET harness, whose plan holds `change`. */
const planWith = (change: object) =>
  js(`(() => {
    const real = window.fetch;
    window.fetch = async (url, init) => {
      const res = await real(url, init);
      if (!String(url).includes("/harness?")) return res;
      const plan = { ...(await res.json()), ...${JSON.stringify(change)} };
      return new Response(JSON.stringify(plan), { headers: { "Content-Type": "application/json" } });
    };
    return true;
  })()`);

test("m lists the program's models and then the other profiles, a profile its models and their efforts, and the confirmation has Cancel's focus, and n, ESC, and C-g cancel", async () => {
  await open();
  await press("m");
  await asks("Switch fake to a model");
  expect(await entries()).toEqual([
    "opus (claude-opus-5-5)",
    "haiku (claude-haiku-5-5)",
    "claude (Claude Code)",
    "codex (Codex)",
    "pi (Pi)",
    "fake-b (the fake harness)",
    "broken (the fake harness)",
  ]);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list .heading")].map((h) => h.textContent)`,
    ),
  ).toEqual(["Move the conversation to another profile"]);
  await press("C-g");

  // The model segment's menu lists the same, with the section's heading.
  await js(`document.getElementById("model").click()`);
  await until(`document.querySelector(".menu:popover-open .menu-section")`);
  expect(
    await js<string[]>(
      `[...document.querySelector(".menu:popover-open").children].map((c) => c.classList.contains("menu-section") ? "# " + c.textContent : c.querySelector(".label")?.textContent ?? c.textContent)`,
    ),
  ).toEqual([
    "Switch fake to a model",
    "opus (claude-opus-5-5)",
    "haiku (claude-haiku-5-5)",
    "# Move the conversation to another profile",
    "claude (Claude Code)",
    "codex (Codex)",
    "pi (Pi)",
    "fake-b (the fake harness)",
    "broken (the fake harness)",
  ]);
  // A profile is no toggle.
  expect(
    await js<string | null>(
      `[...document.querySelectorAll(".menu-item")].find((b) => b.textContent.includes("fake-b")).getAttribute("role")`,
    ),
  ).toBe("menuitem");
  await press("ESC");

  await confirmation();
  expect(await js<string>(`document.activeElement.value`)).toBe("cancel");
  expect(await dialogText("switch-title")).toBe(
    "Switch this agent to fake-b (the fake harness)?",
  );
  expect(await dialogText("switch-moves")).toEndWith(
    "→ the fake harness · claude-opus-5-5, high",
  );
  expect(await dialogText("switch-profile")).toBe("Profile fake-b.");
  expect(await dialogText("switch-gets")).toMatch(
    /^claude-opus-5-5 gets the conversation since the last compaction: 1 prompt, 1 reply, 0 tool calls, and 0 images, about [\d,]+ tokens\.$/,
  );
  expect(await shown("switch-large")).toBe(false);
  expect(await shown("switch-choice")).toBe(false);
  for (const key of ["n", "ESC", "C-g"]) {
    if (!(await dialogOpen())) await confirmation();
    await press(key);
    await waitFor(async () => !(await dialogOpen()), `${key} cancels`);
  }
  // Nothing switched.
  const record = JSON.parse(
    await session.ama(["agent", "call", "mover"], '{"type":"get"}'),
  ).record;
  expect(record.profile.name).toBe("fake-a");
});

test("C-c m in the prompt box lists the models, where m types", async () => {
  await load(page);
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("m");
  expect(await js<string>(`document.activeElement.value`)).toBe("m");
  await press("C-c m");
  await asks("Switch fake to a model");
  await press("C-g");
  // The prompt box gets the focus back; its "m" would stay as a draft.
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("Backspace");
});

test("over 90% of the window, the confirmation offers Compact first, picked, and Switch anyway, or only the latter when the harness cannot compact", async () => {
  await open();
  await planWith({
    window: 1000,
    estimate: 950,
    tooLarge: true,
    permissionMode: "full-access",
  });
  await confirmation();
  // The fake has no modes, so this mode comes from the stand-in.
  expect(await dialogText("switch-profile")).toBe(
    "Profile fake-b, permission mode full-access.",
  );
  expect(await dialogText("switch-gets")).toEndWith(
    "about 950 tokens of 1,000.",
  );
  expect(await shown("switch-large")).toBe(true);
  expect(await dialogText("switch-large")).toStartWith(
    "That is 95% of claude-opus-5-5's window.",
  );
  expect(await shown("switch-choice")).toBe(true);
  expect(
    await js<boolean>(
      `document.querySelector("#switch-dialog input[value=compact]").checked`,
    ),
  ).toBe(true);
  expect(await shown("switch-no-compact")).toBe(false);
  await press("n");

  await open();
  await planWith({
    window: 1000,
    estimate: 950,
    tooLarge: true,
    canCompact: false,
  });
  await confirmation();
  expect(await shown("switch-choice")).toBe(false);
  expect(await shown("switch-no-compact")).toBe(true);
  await press("n");
});

test("Compact first waits for the compaction, the status says so, its menu cancels the wait, and while the turn runs the profiles give way to a line that says to stop it", async () => {
  await open();
  await planWith({ window: 1000, estimate: 950, tooLarge: true });
  await confirmation();
  await press("y");
  await until(
    `document.getElementById("status").textContent.includes("compacting for fake-b")`,
  );
  // m names the wait in place of the profiles.
  await press("m");
  await waitFor(
    async () =>
      (await entries()).includes(
        "Cancel the switch to fake-b, which waits for the compaction",
      ),
    "the wait in the list",
  );
  await press("C-g");
  // The status menu ends the wait.
  await js(`document.getElementById("status").click()`);
  await until(
    `[...document.querySelectorAll(".menu-item .label")].some((l) => l.textContent === "Cancel the switch to fake-b")`,
  );
  await js(
    `[...document.querySelectorAll(".menu-item")].find((b) => b.querySelector(".label").textContent === "Cancel the switch to fake-b").click()`,
  );
  await until(
    `!document.getElementById("status").textContent.includes("compacting")`,
  );
  // The compaction's turn still runs: no switch now.
  await press("m");
  await waitFor(
    async () =>
      (await entries()).includes(
        "The agent works, or prompts wait in its queue: stop it first",
      ),
    "the refusal",
  );
  expect(
    await js<string>(
      `[...document.querySelectorAll("#palette-list li[role=option]")].at(-1).querySelector("kbd").textContent`,
    ),
  ).toBe("C-c C-k");
  await press("C-g");
  writeFileSync(COMPACTED, "");
  await waitFor(
    async () =>
      JSON.parse(
        await session.ama(["agent", "call", "mover"], '{"type":"get"}'),
      ).record.activity === "idle",
    "the compaction's end",
  );
});

test("a switch that fails after its compaction says why until Robert dismisses it in the status menu", async () => {
  // The compaction ends at once now that its file exists, and the start of
  // the profile broken fails: the agent stays on fake-a.
  await open();
  await planWith({ window: 1000, estimate: 950, tooLarge: true });
  await confirmation("broken");
  await press("y");
  await until(
    `document.getElementById("status").textContent.includes("switch to broken failed")`,
  );
  await until(
    `document.getElementById("notice").textContent.startsWith("The switch to broken failed after the compaction: ")`,
  );
  await js(`document.getElementById("status").click()`);
  await until(
    `[...document.querySelectorAll(".menu-item .label")].some((l) => l.firstChild.textContent === "Dismiss the failed switch to broken")`,
  );
  await js(
    `[...document.querySelectorAll(".menu-item")].find((b) => b.querySelector(".label").firstChild.textContent === "Dismiss the failed switch to broken").click()`,
  );
  await until(
    `!document.getElementById("status").textContent.includes("failed") && document.getElementById("notice").textContent === ""`,
  );
});

test("y switches the agent, and the page starts over on the chain with a notice that names the switch", async () => {
  await open();
  await confirmation();
  await press("y");
  await until(
    `document.getElementById("notice").textContent === "Switched to Claude Code · opus. The page shows the whole conversation."`,
  );
  // The first stint and the switch's divider.
  await until(
    `[...document.querySelectorAll("#entries > .divider")].some((d) => d.textContent.includes("Switched from"))`,
  );
  await until(
    `document.querySelector("#entries")?.textContent.includes("Teal.")`,
  );
  const record = JSON.parse(
    await session.ama(["agent", "call", "mover"], '{"type":"get"}'),
  ).record;
  expect([record.profile.name, record.model, record.effort]).toEqual([
    "fake-b",
    "opus",
    "high",
  ]);
});

test("an agent that holds nothing yet switches without the confirmation, and a failed switch says why after its old harness started new", async () => {
  // The sessions of the live stream's pages, recorded before the page's own
  // script runs. Chrome runs such a script only while the Page domain is on.
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: `
        window.sessions = [];
        window.EventSource = class extends EventSource {
          constructor(url, options) {
            super(url, options);
            this.addEventListener("message", (e) => {
              try {
                const message = JSON.parse(e.data);
                if (message.type === "page") sessions.push(message.session);
              } catch {}
            });
          }
        };`,
    },
  );
  try {
    await load(new URL("agents/local/fresh", dashboard?.url).href);
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  const fresh = async () =>
    JSON.parse(await session.ama(["agent", "call", "fresh"], '{"type":"get"}'))
      .record;
  const first = (await fresh()).conversation.value;
  await pickSwitch("broken");
  const failed = `document.getElementById("notice").textContent.startsWith("Switching to broken (the fake harness) failed: ")`;
  await until(failed);
  // The old harness started new, and its new session reaches the page.
  await waitFor(
    async () => (await fresh()).conversation.value !== first,
    "the new session",
  );
  const next = (await fresh()).conversation.value;
  await waitFor(
    async () => (await js<string[]>(`window.sessions`)).includes(next),
    "the new session on the page",
  );
  expect(await js<boolean>(failed)).toBe(true);

  // Each dialog that opens, by its ID.
  await js(`(() => {
    const real = HTMLDialogElement.prototype.showModal;
    window.shownDialogs = [];
    HTMLDialogElement.prototype.showModal = function () {
      window.shownDialogs.push(this.id);
      return real.call(this);
    };
    return true;
  })()`);
  // The new session is empty, so its prompt box took the keys.
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  await pickSwitch("fake-b");
  await until(
    `document.getElementById("notice").textContent === "A new session started. The page shows it from here on."`,
  );
  expect(await js<string[]>(`window.shownDialogs`)).not.toContain(
    "switch-dialog",
  );
  const record = JSON.parse(
    await session.ama(["agent", "call", "fresh"], '{"type":"get"}'),
  ).record;
  expect([record.profile.name, record.model, record.effort]).toEqual([
    "fake-b",
    "opus",
    "high",
  ]);
  expect(record.conversation).not.toHaveProperty("marker");
  expect(record.conversation).not.toHaveProperty("earlier");
});
