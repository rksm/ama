// A page for test/keys-agent-panel.ts: it makes agent panels of one fake
// agent through window.make and ends them through window.end. It counts the
// BroadcastChannels that listen and the ResizeObservers that observe, so the
// check sees what an ended panel leaves behind.

import {
  type AgentPanel,
  createAgentPanel,
} from "../../src/page/agent-panel.ts";
import { DEFAULT_COMPLETION } from "../../src/page/completion.ts";

/** The channels that listen for messages and are not closed. */
const listening = new Set<BroadcastChannel>();
window.BroadcastChannel = class extends BroadcastChannel {
  override addEventListener(
    ...args: Parameters<BroadcastChannel["addEventListener"]>
  ) {
    if (args[0] === "message") listening.add(this);
    super.addEventListener(...args);
  }
  override close() {
    listening.delete(this);
    super.close();
  }
};
/** The observers that observe and are not disconnected. */
const observing = new Set<ResizeObserver>();
window.ResizeObserver = class extends ResizeObserver {
  override observe(...args: Parameters<ResizeObserver["observe"]>) {
    observing.add(this);
    super.observe(...args);
  }
  override disconnect() {
    observing.delete(this);
    super.disconnect();
  }
};

const page = window as unknown as {
  panels: (AgentPanel & { ended: AbortController })[];
  /** By panel: whether RET sends, as the panel told its page (onImmediateSend). */
  retSends: boolean[];
  notices: string[];
  make: () => number;
  end: (i: number) => void;
  listening: () => number;
  observing: () => number;
};
page.panels = [];
page.retSends = [];
page.notices = [];
page.listening = () => listening.size;
page.observing = () => observing.size;

/** Makes a panel of the agent m/p, idle, and returns its index. */
page.make = () => {
  const ended = new AbortController();
  const i = page.panels.length;
  const panel = createAgentPanel({
    notice: (text) => page.notices.push(text),
    root: document.querySelector(".buffer") as HTMLElement,
    onImmediateSend: (on) => {
      page.retSends[i] = on;
    },
    height: { min: 3, max: 50 },
    completion: () => DEFAULT_COMPLETION,
    resume: () => false,
    signal: ended.signal,
  });
  document.querySelector(".buffer")?.append(panel.node);
  panel.open({ machine: "m", pane: "p" });
  panel.update("idle", null, "fake", { queue: [], rev: 0 });
  page.panels.push(Object.assign(panel, { ended }));
  return i;
};
page.end = (i) => page.panels[i]?.ended.abort();
