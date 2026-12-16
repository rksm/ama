// The HTTP server: the pages, the full state, the page's view as JSON, the
// SSE stream of changes, the agent actions and conversations, the statuses
// set by hand, the refreshes, and the closed agents.

import { join } from "node:path";
import type { Server } from "bun";
import { writeReply } from "../ai/reply.ts";
import {
  chainPage,
  machineFollow,
  machineLine,
  machinePage,
} from "../conversation/chain.ts";
import { readPromptHistory } from "../conversation/history.ts";
import { readModel } from "../conversation/model.ts";
import * as transcripts from "../conversation/read.ts";
import { listSubagents } from "../conversation/subagents.ts";
import { runningCode } from "../live/code.ts";
import { NOTES_FILE, notesJson } from "../notes/machine.ts";
import framePage from "../page/frame.html";
import { dashboardStateDir, type Env } from "../runner/paths.ts";
import type { Workspace } from "../runner/record.ts";
import { LAUNCHD } from "../runner/units.ts";
import { APP_ROUTES } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import type { MachineMetricSample } from "../shared/status.ts";
import type { AgentMeta } from "../view/meta.ts";
import {
  type PinEntryJson,
  type PinsJson,
  pinTime,
  readPinChange,
} from "../view/pins.ts";
import {
  type Filters,
  findMachine,
  labelError,
  MANUAL_STATUSES,
  parseFilters,
  unknownNames,
  viewJson,
} from "../view/view.ts";
import { agentAddress, locateAgent } from "./actions.ts";
import { trackActivity } from "./activity.ts";
import { AppLogic } from "./app.ts";
import { serveArtifact } from "./artifacts.ts";
import { startAutoSummaries } from "./auto.ts";
import { answerBranches, type FamilyTurns } from "./branches.ts";
import {
  checkAction,
  checkHost,
  errorResponse,
  type Tailnet,
} from "./checks.ts";
import { Cleaner, type CleanupClient } from "./cleanup.ts";
import { clippyRoutes } from "./clippy.ts";
import {
  ClosedList,
  closedFile,
  handleClosedRequest,
  listClosed,
  loadClosed,
  refreshClosed,
  resumeClosed,
} from "./closed.ts";
import { handleEditConfig, type MachineConfig, watchConfig } from "./config.ts";
import {
  CONVERSATION_ACTIONS,
  type ConversationReader,
  handleConversationRequest,
  handleSubagentRequest,
} from "./conversation.ts";
import {
  addCopilotLog,
  askSuggestions,
  type CopilotAsker,
  restart,
  stopCopilot,
  suggest,
} from "./copilot.ts";
import { handleEditRequest } from "./edit.ts";
import {
  checkFiles,
  listFiles,
  listFolders,
  openBlock,
  openFile,
} from "./files.ts";
import { shareFollows } from "./follows.ts";
import { Switcher } from "./harness.ts";
import iconSvg from "./icon.svg" with { type: "text" };
import { openLink } from "./links.ts";
import { installConsoleCapture, StatusLogs } from "./log-buffer.ts";
import { type MachineClient, machineTargets, type Target } from "./machine.ts";
import {
  loadMachineMetrics,
  MachineMetricsHistory,
  machineMetricsFile,
} from "./machine-metrics.ts";
import { type McpBackend, McpManager } from "./mcp.ts";
import { startMetaAgent } from "./meta.ts";
import { answerApproverModels, answerModels } from "./models.ts";
import { notesFolder, OrgNotes, openNotesFile, orgRoute } from "./org.ts";
import { PageStreams } from "./page-streams.ts";
import { loadPrices, Prices, pricesFile } from "./prices.ts";
import { answerCommands, askProgram, type ProgramAsker } from "./programs.ts";
import { type AskProxy, Quota, QuotaPusher } from "./quota.ts";
import { QuotaEventLog, quotaPolicyEventsFile } from "./quota-events.ts";
import {
  loadQuotaHistory,
  QuotaHistory,
  quotaHistoryFile,
} from "./quota-history.ts";
import {
  loadQuotaPolicy,
  QuotaPolicyManager,
  quotaPolicyFile,
} from "./quota-policy.ts";
import { type ReadCalls, readSpends } from "./quota-seed.ts";
import {
  ProxySessions,
  type WatchUsage,
  watchUsage,
} from "./quota-sessions.ts";
import { resumeAllRoute } from "./reboot.ts";
import { followMachine } from "./records.ts";
import {
  Refresher,
  type RefreshRequest,
  realClient,
  SummariesOff,
  UnknownTarget,
} from "./refresh.ts";
import { type ReplyWriter, recommendReply } from "./reply.ts";
import { runnerRoute } from "./requests.ts";
import {
  machineRoutines,
  type RoutineFeedEvent,
  Routines,
  type RoutinesBackend,
} from "./routines.ts";
import { writeRuntimeFile } from "./runtime-file.ts";
import { loadSaved, savedFile, saver } from "./saved.ts";
import { startScratchAgent } from "./scratch.ts";
import { answerSearch, exportSearch, type SearchSessions } from "./search.ts";
import {
  answerSessions,
  listSessions,
  type SessionLister,
} from "./sessions.ts";
import { answerSkills } from "./skill-files.ts";
import {
  handleEditSnippets,
  handleNewSnippet,
  snippetsDir,
  watchSnippets,
} from "./snippets.ts";
import { startRoute } from "./start.ts";
import {
  type Change,
  lineKey,
  type ManualStatus,
  type Settings,
  type State,
  Store,
  summaryKey,
} from "./state.ts";
import { loadStats, Stats, statsFile } from "./stats.ts";
import {
  type LiveUndo,
  loadStatusIssues,
  type ProbeLocal,
  type RestartDashboard,
  StatusService,
  type SyncMachine,
  statusIssuesFile,
} from "./status.ts";
import { otherWords } from "./words.ts";
import { workspaceRoute } from "./workspaces.ts";

export interface DashboardOptions {
  targets: Target[];
  port: number;
  concurrency: number;
  stateDir: string;
  /** config.yaml, which the server reloads when it changes. */
  configFile: string;
  /** How often the server looks for a change of config.yaml and the snippets: every second, unless a check sets it shorter. */
  pollMs?: number;
  /** Accept requests that `tailscale serve` forwards from this tailnet user. */
  tailnet?: Tailnet;
  /** The command that opens a prompt for C-c ', as $EDITOR (see edit.ts). Without it, C-c ' fails. */
  editor?: string;
  /**
   * The desktop's opener for config.yaml's open-links: desktop,
   * file-opener: desktop, and conversation.block-viewer: desktop, such as
   * ["xdg-open"], which takes the URL or the file as its last argument (see
   * links.ts and files.ts). Tests pass a stand-in, so no browser opens. Without it, such
   * links, files, and blocks fail.
   */
  opener?: string[];
  /**
   * The desktop's default browser, for o's "Open in the browser": a command
   * that takes a URL or a file as its last argument (see links.ts and
   * files.ts). Tests pass a stand-in, so no browser opens. Without it, that
   * action fails.
   */
  browser?: string[];
  /** Asks an agent's program for its models and commands. Tests pass a stand-in, so no agent program runs. */
  askProgram?: ProgramAsker;
  /** Writes a recommended reply with Claude. Tests pass a stand-in, so no Claude runs. */
  writeReply?: ReplyWriter;
  /** Lists the sessions that /resume takes. Tests pass a stand-in, so no Codex runs. */
  listSessions?: SessionLister;
  /** Asks Copilot for the prompt box's suggestions. Tests pass a stand-in, so no Copilot runs. */
  askCopilot?: CopilotAsker;
  /** Reads an agent and asks Codex whether its cleanup is done. Tests pass a stand-in, so no Codex runs. */
  cleanup?: CleanupClient;
  /** Gets the public price list for the stats page's cost (prices.ts). Tests pass a stand-in, so no check reaches the network. */
  fetchPrices?: () => Promise<unknown>;
  /** Asks CLIProxyAPI for the quota (quota.ts). Tests pass a stand-in, so no check reaches the proxy. */
  askQuota?: AskProxy;
  /** Subscribes to CLIProxyAPI's usage stream, for the sessions of each account (quota-sessions.ts). Tests pass a stand-in, so no check reaches the proxy. */
  watchUsage?: WatchUsage;
  /** Reads a machine's model calls for the seed of the quota's history (quota-seed.ts). Tests pass a stand-in, so no check reads Robert's transcripts. */
  readCalls?: ReadCalls;
  /** Searches the sessions' transcripts on the machines for GET /api/search (search.ts). Tests pass a stand-in, so no check scans Robert's transcripts. */
  searchSessions?: SearchSessions;
  /** Reads the machines' routines and runs their actions (routines.ts): machineRoutines by default. Tests pass fixtureRoutinesBackend (fixtures/routines.ts), the made-up routines. */
  routines?: RoutinesBackend;
  /** Runs `ama mcp`, its sign-ins, and their SSH tunnels on the machines (mcp.ts): realMcpBackend. Tests pass a stand-in (fixtures/mcp.ts), so no check reads or writes Robert's config files or signs in. */
  mcp: McpBackend;
  /** Optional shared status log buffers; created per dashboard instance when omitted. */
  statusLogs?: StatusLogs;
  /** Captures console.log/warn/error into `statusLogs.server` (true for `ama serve`, false by default in tests). */
  captureConsole?: boolean;
  /** Stand-in for local OS metrics probing in tests. */
  probeLocal?: ProbeLocal;
  /** OS metrics poll interval while /api/status/events has subscribers. */
  probeIntervalMs?: number;
  /** Stand-in for restarting local or remote dashboard services in tests. */
  restartDashboard?: RestartDashboard;
  /** Stand-in for `POST /api/status/live/undo` in tests. */
  liveUndo?: LiveUndo;
  /** Stand-in for `POST /api/status/machines/:machine/sync` in tests. */
  syncMachine?: SyncMachine;
  /** Optional environment override for status/log helpers (defaults to process.env). */
  env?: Env;
}

export async function startDashboard(options: DashboardOptions) {
  const statusLogs = options.statusLogs ?? new StatusLogs();
  const restoreConsole = options.captureConsole
    ? installConsoleCapture(statusLogs.server, "server", LAUNCHD)
    : () => {};
  const removeCopilotLog = addCopilotLog(statusLogs.subsystems.copilot);
  try {
    return await startDashboardWithLogs(
      options,
      statusLogs,
      restoreConsole,
      removeCopilotLog,
    );
  } catch (err) {
    restoreConsole();
    removeCopilotLog();
    throw err;
  }
}

async function startDashboardWithLogs(
  options: DashboardOptions,
  statusLogs: StatusLogs,
  restoreConsole: () => void,
  removeCopilotLog: () => void,
) {
  const { targets, port, concurrency } = options;
  const file = savedFile(options.stateDir);
  const closedPath = closedFile(options.stateDir);
  const closedSaver = saver(closedPath, () => closed.saved());
  const closed = new ClosedList(await loadClosed(closedPath), closedSaver.save);
  const saved = await loadSaved(file);
  const store = new Store(targets, saved, closed);
  const pricesPath = pricesFile(options.stateDir);
  const pricesSaver = saver(pricesPath, () => prices.saved());
  const prices = new Prices(
    await loadPrices(pricesPath),
    pricesSaver.save,
    options.fetchPrices,
  );
  const statsPath = statsFile(options.stateDir);
  const statsSaver = saver(statsPath, () => stats.saved());
  const stats = new Stats(
    await loadStats(statsPath),
    statsSaver.save,
    store,
    closed,
    targets,
    prices,
  );
  const { save, flushed } = saver(file, () => ({
    ...store.saved(),
    cleanups: cleaner.saved(),
  }));
  /** config.yaml's machines as the server follows them, as JSON, or null before the first read. */
  let followed: string | null = null;
  const org = new OrgNotes((change) => store.orgChanged(change));
  const followOrg = () =>
    org.follow(
      notesFolder(store.getConfig().notesDir, options.stateDir),
      store.getConfig().notes.todoWords,
    );
  // Each machine learns the notes folder at each connect, and again when
  // config.yaml names another one or other TODO words (src/notes/machine.ts).
  // The writes to one machine run in turn, each with the config of its turn.
  const notesWrites = new Map<string, Promise<void>>();
  const pushNotes = (target: Target) => {
    const write = (notesWrites.get(target.id) ?? Promise.resolve())
      .then(() => {
        const { notesDir, notes } = store.getConfig();
        const dir = notesFolder(notesDir, options.stateDir);
        const line = notesJson(dir, target.label, notes.todoWords);
        return writeRuntimeFile(target, NOTES_FILE, line);
      })
      .catch((err) =>
        console.warn(
          `ama: writing ${NOTES_FILE} on ${target.label} failed: ${errorMessage(err)}`,
        ),
      );
    notesWrites.set(target.id, write);
  };
  /** The notes folder and its words as the machines know them, or null before the first read. */
  let notesNamed: string | null = null;
  const stopConfig = watchConfig(
    options.configFile,
    (config, error) => {
      store.setConfig(config, error);
      void followOrg();
      const named = JSON.stringify([config.notesDir, config.notes.todoWords]);
      // The first read only notes them: each machine learns them at its connect.
      if (notesNamed !== null && named !== notesNamed)
        for (const target of onlineTargets()) pushNotes(target);
      notesNamed = named;
      const list = JSON.stringify(config.machines);
      // The first read only notes the list: the targets came with the options.
      if (followed !== null && list !== followed) {
        changeMachines(JSON.parse(followed), config.machines);
      }
      followed = list;
    },
    options.pollMs,
  );
  const stopSnippets = watchSnippets(
    snippetsDir(options.configFile),
    (snippets) => store.setSnippets(snippets),
    options.pollMs,
  );
  await followOrg();
  // watchConfig has read the file by now. A later change to on-at-start waits
  // for the next start, and a switch that Robert set stays as he left it.
  store.setSettings({
    autoSummaries:
      saved.autoSummaries ?? store.getConfig().autoSummaries.onAtStart,
    staleDaysOverride: saved.staleDaysOverride ?? null,
  });
  /** The machines whose feed derives the facts that the tracker reads otherwise. */
  const fed = new Set<string>();
  // Listens before the first snapshot, so it sees every agent arrive.
  const stopTracking = trackActivity(store, targets, fed);
  const machines = new Map<string, MachineClient>();
  const refresher = new Refresher(store, targets, {
    client: realClient,
    concurrency,
    save,
    machines,
    log: statusLogs.subsystems.auto,
  });
  // Listens before the first snapshot too, so it knows each agent's status.
  const stopAuto = startAutoSummaries(
    store,
    refresher,
    statusLogs.subsystems.auto,
  );
  let routines: Routines | null = null;
  let statusService: StatusService | null = null;
  const earlyRoutineEvents: [Target, RoutineFeedEvent][] = [];
  const earlyMetrics: [string, MachineMetricSample][] = [];
  const onRoutineFeed = (target: Target) =>
    options.routines
      ? undefined
      : (event: RoutineFeedEvent) => {
          if (routines) routines.feedEvent(target, event);
          else earlyRoutineEvents.push([target, event]);
        };
  const onMetricsFeed = (target: Target) => (sample: MachineMetricSample) => {
    if (statusService) statusService.recordMetric(target.id, sample, "feed");
    else earlyMetrics.push([target.id, sample]);
  };
  // The agent routes send their requests to the runners through these (requests.ts).
  const follow = (target: Target) =>
    followMachine(
      target,
      store,
      closed,
      { retryMs: 1_000, log: statusLogs.watch(target.id) },
      fed,
      onRoutineFeed(target),
      onMetricsFeed(target),
      save,
    );
  for (const target of targets) machines.set(target.id, follow(target));
  /**
   * Follows a change of config.yaml's machines without a restart: a machine
   * that went or changed its SSH target or session stops, and a new or
   * changed one starts. targets and machines change in place, since every
   * part of the server holds these two.
   */
  function changeMachines(before: MachineConfig[], after: MachineConfig[]) {
    const key = (m: MachineConfig) =>
      JSON.stringify([m.label, m.ssh, m.session, m.live]);
    const kept = new Set(
      after.filter((m) => before.some((b) => key(b) === key(m))).map(key),
    );
    const gone = before.filter((m) => !kept.has(key(m))).map((m) => m.label);
    let added: Target[];
    try {
      added = machineTargets(after.filter((m) => !kept.has(key(m))));
    } catch (err) {
      console.error(`config.yaml's machines: ${errorMessage(err)}`);
      return;
    }
    for (const id of gone) {
      machines.get(id)?.stop();
      machines.delete(id);
      const i = targets.findIndex((t) => t.id === id);
      if (i !== -1) targets.splice(i, 1);
    }
    targets.push(...added);
    store.changeTargets(gone, added);
    for (const target of added) machines.set(target.id, follow(target));
    console.log(
      `ama: follows ${targets.map((t) => t.label).join(", ")} after a change of config.yaml`,
    );
  }
  const cleaner = new Cleaner(store, options.cleanup, machines, save);
  cleaner.restore(saved.cleanups ?? [], targets);
  const switcher = new Switcher(store, machines);
  const mcp = new McpManager(
    store,
    targets,
    machines,
    options.mcp,
    undefined,
    statusLogs.subsystems.mcp,
  );
  const pages = new PageStreams({ logs: statusLogs });
  const app = new AppLogic();
  const quotaHistoryPath = quotaHistoryFile(options.stateDir);
  const quotaHistorySaver = saver(quotaHistoryPath, () => quotaHistory.saved());
  const quotaHistory = new QuotaHistory(
    await loadQuotaHistory(quotaHistoryPath),
    quotaHistorySaver.save,
    // A machine that still connects gets a read; one known offline does not.
    () =>
      readSpends(
        stats,
        targets,
        options.readCalls,
        new Set(
          store
            .state()
            .targets.filter((t) => t.status === "offline")
            .map((t) => t.id),
        ),
      ),
  );
  const quotaPolicyPath = quotaPolicyFile(options.stateDir);
  const quotaPolicySaver = saver(quotaPolicyPath, () => quotaPolicy.saved());
  const quotaEvents = await QuotaEventLog.load(
    quotaPolicyEventsFile(options.stateDir),
  );
  const quotaPolicy = new QuotaPolicyManager(
    await loadQuotaPolicy(quotaPolicyPath),
    quotaPolicySaver.save,
    quotaEvents,
  );
  const quotaPusher = new QuotaPusher();
  const onlineTargets = () => {
    const online = new Set(
      store
        .state()
        .targets.filter((t) => t.status === "online")
        .map((t) => t.id),
    );
    return targets.filter((t) => t.ssh === null || online.has(t.id));
  };
  const wasOnline = new Set<string>();
  const stopQuotaSync = store.listen((change) => {
    if (change.type !== "target") return;
    if (change.target.status === "online") {
      if (!wasOnline.has(change.target.id)) {
        wasOnline.add(change.target.id);
        const target = targets.find((t) => t.id === change.target.id);
        if (target) {
          quotaPusher.sync(target);
          pushNotes(target);
        }
      }
    } else {
      wasOnline.delete(change.target.id);
    }
  });
  const quota = new Quota(
    () => store.getConfig().quota,
    targets,
    (json, error) => {
      const rates = quotaHistory.rates();
      const ownPrices = store.getConfig().stats.prices;
      const snapshotPrices = prices.forSnapshot();
      const priced = {
        ...(Object.keys(ownPrices).length > 0 && { ownPrices }),
        ...(Object.keys(snapshotPrices).length > 0 && {
          prices: snapshotPrices,
        }),
      };
      store.setQuota(json, error, priced);
      quotaPusher.update(
        {
          quota: json,
          error,
          ...(Object.keys(rates).length > 0 && { rates }),
          ...priced,
        },
        onlineTargets(),
      );
    },
    options.askQuota,
    quotaHistory,
    quotaPolicy,
    new ProxySessions(
      options.watchUsage ?? watchUsage,
      (session) => store.agentOfSession(session),
      statusLogs.subsystems.quota,
    ),
    statusLogs.subsystems.quota,
  );
  // Isolate AMA_STATE_DIR only when a caller overrides --state-dir and
  // AMA_STATE_DIR is unset, so test/dev servers never read Robert's real
  // code/log.jsonl while test harnesses that explicitly set AMA_STATE_DIR
  // (such as test/fake-session.ts + test/browser.ts) keep their runner root.
  const statusEnv: Env =
    options.env ??
    (!process.env.AMA_STATE_DIR &&
    options.stateDir !== dashboardStateDir(process.env)
      ? { ...process.env, AMA_STATE_DIR: options.stateDir }
      : process.env);
  const statusIssuesPath = statusIssuesFile(options.stateDir);
  const savedStatusIssues = await loadStatusIssues(statusIssuesPath);
  const statusIssuesSaver = saver(statusIssuesPath, () => status.savedIssues());
  const machineMetricsPath = machineMetricsFile(options.stateDir);
  const savedMachineMetrics = await loadMachineMetrics(machineMetricsPath);
  const machineMetricsSaver = saver(machineMetricsPath, () =>
    machineMetrics.saved(),
  );
  const machineMetrics = new MachineMetricsHistory(
    savedMachineMetrics,
    machineMetricsSaver.save,
  );
  const status = new StatusService({
    store,
    closed,
    targets,
    machines,
    logs: statusLogs,
    pages,
    refresher,
    quota,
    quotaEvents,
    mcp,
    editor: options.editor,
    env: statusEnv,
    probeLocal: options.probeLocal,
    probeIntervalMs: options.probeIntervalMs,
    restartDashboard: options.restartDashboard,
    liveUndo: options.liveUndo,
    syncMachine: options.syncMachine,
    savedIssues: savedStatusIssues,
    saveIssues: statusIssuesSaver.save,
    metricsHistory: machineMetrics,
  });
  statusService = status;
  for (const [targetId, sample] of earlyMetrics.splice(0)) {
    status.recordMetric(targetId, sample, "feed");
  }
  routines = new Routines(
    store,
    targets,
    options.routines ?? machineRoutines(machines),
    // A frame page, not the desktop app's own stream.
    () => pages.list().open.some((page) => page.page !== "app"),
    !options.routines,
  );
  for (const [target, event] of earlyRoutineEvents.splice(0)) {
    routines.feedEvent(target, event);
  }
  await machinesKnown(store, READY_MS);
  quota.start(() => pages.list().open.length > 0 || store.hasWorkingAgent());
  const server = serve({
    port,
    tailnet: options.tailnet,
    store,
    refresher,
    targets,
    machines,
    cleaner,
    switcher,
    conversations: {
      ...transcripts,
      // The page reads the whole chain of a conversation that switched
      // harnesses, on the agent's machine.
      newestPage: (agent, ssh, signal) => machinePage(agent, ssh, null, signal),
      olderPage: (agent, ssh, before, signal) =>
        machinePage(agent, ssh, before, signal),
      lineEntries: machineLine,
      // One follower per agent for all its pages, on the agent's machine.
      follow: shareFollows((agent, ssh, from, onEntries, chain, check) =>
        machineFollow(agent, ssh, from, onEntries, chain, undefined, check),
      ),
      readModel,
      listSubagents,
      readPromptHistory,
    },
    save,
    closed,
    stats,
    quota,
    routines,
    org,
    editor: options.editor,
    configFile: options.configFile,
    snippetsDir: snippetsDir(options.configFile),
    opener: options.opener,
    browser: options.browser,
    askProgram: options.askProgram,
    writeReply: options.writeReply,
    listSessions: options.listSessions,
    askCopilot: options.askCopilot,
    searchSessions: options.searchSessions,
    pages,
    app,
    clippyFolder: join(options.stateDir, "clippy"),
    mcp,
    status,
  });
  // Build the desktop app's logic in the background so startup stays fast
  // (BRIEF.org L5, "The backend's side").
  pages.readApp(app.code());
  // In dev mode, Bun builds a page again after each edit, in the same
  // process, and reloads the open pages itself. Hashes from the start would
  // then reload each page again at each pause.
  if (process.env.NODE_ENV === "production") await pages.read(server.url);

  // The server's live object (BRIEF.org, "Evaluation"): ama live eval hands
  // it to the module that it evaluates (src/live/eval.ts).
  return {
    url: server.url,
    options,
    store,
    closed,
    stats,
    quota,
    machines,
    refresher,
    cleaner,
    server,
    pages,
    app,
    status,
    statusLogs,
    /** config.yaml's settings now. */
    get config() {
      return store.getConfig();
    },
    /** Stops everything and waits for the files that are being saved. */
    async stop() {
      status.stop();
      restoreConsole();
      removeCopilotLog();
      for (const machine of machines.values()) machine.stop();
      stopAuto();
      stopQuotaSync();
      quota.stop();
      routines.stop();
      quotaPusher.stop();
      refresher.stop();
      stopCopilot();
      cleaner.stop();
      switcher.stop();
      mcp.stop();
      stopTracking();
      stopConfig();
      stopSnippets();
      org.stop();
      server.stop(true);
      await Promise.all([
        flushed(),
        closedSaver.flushed(),
        statsSaver.flushed(),
        pricesSaver.flushed(),
        quotaHistorySaver.flushed(),
        quotaPolicySaver.flushed(),
        quotaPusher.flushed(),
        statusIssuesSaver.flushed(),
        machineMetricsSaver.flushed(),
      ]);
    },
  };
}

/**
 * How long the server waits for its machines' first snapshots before it
 * listens. Pages connect again right after a restart (src/page/stream.ts),
 * and an action goes out again (postJson in src/page/agent-panel.ts). So
 * the server listens once it knows its agents: a page then shows them all
 * at once, and an action finds its agent. Until it listens, both try again.
 */
const READY_MS = 2_000;

/** Waits until no machine connects any more, or for `ms`. */
async function machinesKnown(store: Store, ms: number): Promise<void> {
  const connecting = () =>
    store.state().targets.some((t) => t.status === "connecting");
  for (const end = Date.now() + ms; connecting() && Date.now() < end; )
    await Bun.sleep(10);
}

/** The running server: its parts, and its stop. An evaluated module gets it. */
export type Dashboard = Awaited<ReturnType<typeof startDashboard>>;

/** How long a refresh with "wait" holds its request at most. */
export const WAIT_MS = 5 * 60_000;

export interface ServeOptions {
  port: number;
  tailnet?: Tailnet;
  store: Store;
  refresher: Refresher;
  targets: Target[];
  /** The machine clients by target ID, for the requests to runners (requests.ts). */
  machines?: Map<string, MachineClient>;
  /** The pending close-and-cleanups. */
  cleaner: Cleaner;
  /** The harness switches that wait for a compaction. */
  switcher: Switcher;
  /** The transcript reads of the conversation routes. */
  conversations: ConversationReader;
  /** Saves the store's summaries and statuses set by hand. */
  save: () => void;
  closed: ClosedList;
  /** The stats page's turns. Without it, the page's route answers 404. */
  stats?: Stats;
  /** The model accounts' quota. Without it, the quota route answers 404. */
  quota?: Quota;
  /** The machines' routines. Without them, the routines routes answer 404. */
  routines?: Routines;
  /** The org notes' cache. Without it, the routes of /api/org answer 404. */
  org?: OrgNotes;
  waitMs?: number;
  editor?: string;
  /** config.yaml, which edit-config opens (config.ts). */
  configFile?: string;
  /** The folder of the snippet files, where new-snippet makes one (snippets.ts). */
  snippetsDir?: string;
  opener?: string[];
  browser?: string[];
  askProgram?: ProgramAsker;
  writeReply?: ReplyWriter;
  listSessions?: SessionLister;
  askCopilot?: CopilotAsker;
  searchSessions?: SearchSessions;
  /** The code of the pages and the open pages. Without it, the streams name no code. */
  pages?: PageStreams;
  /** Ama desktop app logic bundle and SSE stream (app.ts). Without it, /api/app/* answers 404. */
  app?: AppLogic;
  /** Clippy's folder (clippy.ts). Without it, the server starts no Clippy. */
  clippyFolder?: string;
  /** The MCP routes and sign-ins (mcp.ts). Without it, these routes answer 404. */
  mcp?: McpManager;
  /** Internal status aggregator, log streams, and operational controls (status.ts). */
  status?: StatusService;
}

/**
 * The HTTP server on 127.0.0.1, and on the tailnet through `tailscale serve`.
 * Every route with data checks the Host header first, against DNS rebinding
 * and other tailnet users; see checks.ts. The pages and their files hold no
 * data.
 */
export function serve(options: ServeOptions): Server<undefined> {
  const {
    tailnet,
    store,
    refresher,
    targets,
    cleaner,
    switcher,
    conversations,
    save,
    closed,
    editor,
    opener,
    browser,
    pages,
    app,
    org,
    status,
  } = options;
  const locate = (id: string, machine?: string) =>
    locateAgent(id, machine, store, closed, targets);
  const waitMs = options.waitMs ?? WAIT_MS;
  const ask = options.askProgram ?? askProgram;
  const write = options.writeReply ?? writeReply;
  const list = options.listSessions ?? listSessions;
  const copilot = options.askCopilot ?? askSuggestions;
  // Word completion asks a machine's words in one query (words.ts). Its
  // read here, and for a machine whose ama has no such query, reads up to 8
  // newest pages at once over SSH, without a page query each, which would
  // start 8 ama processes on that machine.
  // lessismore: the server keeps each family member's turns until it
  // restarts, also of agents that went. Revisit when its memory grows.
  const familyTurns: FamilyTurns = new Map();
  const words = otherWords(store, targets, closed, {
    ...conversations,
    newestPage: (agent, ssh, signal) => chainPage(agent, ssh, null, signal),
  });
  const machines = options.machines ?? new Map();
  /** The route of an agent's action, which its runner takes (requests.ts). */
  const runner = (
    req: Request & { params: { machine: string; pane: string } },
    server: Server<undefined>,
    action: string,
  ) =>
    runnerRoute(
      req,
      server,
      { ...req.params, action },
      store,
      targets,
      machines,
      cleaner,
      switcher,
      save,
      conversations,
      closed,
      list,
      ask,
      familyTurns,
    );
  /** A start of an agent on a machine (start.ts). */
  const start = (
    req: Request & { params: { machine: string; workspace?: string } },
    server: Server<undefined>,
  ) => startRoute(req, server, req.params, store, targets, machines, save);
  const clippy =
    options.clippyFolder !== undefined
      ? clippyRoutes({
          store,
          targets,
          machines,
          save,
          folder: options.clippyFolder,
        })
      : undefined;
  const mcp = options.mcp;
  const closedEntry = (
    req: Request & {
      params: { machine: string; pane: string; action?: string };
    },
    server: Server<undefined>,
  ) =>
    checkHost(req, server.port, tailnet) ??
    handleClosedRequest(
      req,
      req.params,
      closed,
      store,
      targets,
      conversations,
      machines,
    );
  return Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    // Bun's default 10 s idle timeout is shorter than remote SSH calls such as
    // log reads (15 s) and transcript reads (30 s), which otherwise drop the
    // HTTP socket before the server can return an error or chunk.
    idleTimeout: 60,
    // Bun lets this server share a taken port by default, and then a stray
    // second server takes some of the first one's requests. So a second one
    // fails instead.
    reusePort: false,
    // `bun build --production` sets NODE_ENV. A built server then serves the bundled page.
    development: process.env.NODE_ENV !== "production",
    // The largest body is a prompt with up to 32 MB of images, which take
    // about 43 MB as base64 (prompt.ts).
    maxRequestBodySize: 48 * 1024 * 1024,
    routes: {
      "/": framePage,
      "/agents/:machine/:pane": framePage,
      "/agents/:machine/:pane/subagents/:id": framePage,
      "/closed": framePage,
      // Legacy single-segment /closed/<uuid> URLs redirect to Recently closed.
      "/closed/:id": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        new Response(null, { status: 302, headers: { location: "/closed" } }),
      "/closed/:machine/:pane": framePage,
      "/stats": framePage,
      "/quota": framePage,
      "/routines": framePage,
      "/routines/log": framePage,
      "/routines/timeline": framePage,
      "/routines/new": framePage,
      "/routines/:machine/:name": framePage,
      "/routines/:machine/:name/edit": framePage,
      "/search": framePage,
      "/notes": framePage,
      "/status": framePage,
      "/status/log/*": framePage,
      // The app's icon (src/server/icon.svg), named by src/page/app.webmanifest.
      // Chrome ignores an SVG data: URL in a manifest and takes a changed icon
      // only from a new URL, so a change to icon.svg needs a new `v` there.
      "/icon.svg": new Response(iconSvg, {
        headers: { "content-type": "image/svg+xml" },
      }),
      "/api/state": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        // The code that this server runs, for ama live, plus ambient health issues.
        Response.json({
          ...store.state(),
          code: runningCode,
          statusIssues: status?.issues() ?? [],
        }),
      "/api/agents": (req, server) =>
        checkHost(req, server.port, tailnet) ?? listAgents(req, store),
      "/api/events": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        eventStream(req, server, store, org, options.routines, pages, status),
      // lessismore: tabs that ran live's code at phase 1's apply. Revisit
      // when phase 2 applies (PageStreams.codeStream).
      "/api/code": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        pages?.codeStream(req, server) ??
        errorResponse(404, "Not found"),
      "/api/pages": (req, server) =>
        checkHost(req, server.port, tailnet) ?? Response.json(pages?.list()),
      "/api/pages/:id/logs": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.ingestClientLogsRoute(req, "page", req.params.id) ??
        errorResponse(404, "Not found"),
      // Ama desktop app logic bundle and SSE stream (app.ts; BRIEF.org,
      // "The backend's side").
      [APP_ROUTES.logic]: (req, server) =>
        checkHost(req, server.port, tailnet) ??
        app?.logicRoute(req) ??
        errorResponse(404, "Not found"),
      [APP_ROUTES.events]: (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (app && pages ? app.eventStream(req, server, pages) : undefined) ??
        errorResponse(404, "Not found"),
      "/api/app/:id/logs": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.ingestClientLogsRoute(req, "app", req.params.id) ??
        errorResponse(404, "Not found"),
      // Internal status, OS metrics, log reading/streaming, and operational controls (status.ts).
      "/api/status": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        status?.statusRoute(req) ??
        errorResponse(404, "Not found"),
      "/api/status/metrics": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        status?.metricsRoute(req) ??
        errorResponse(404, "Not found"),
      "/api/status/runners": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        status?.runnersRoute(req) ??
        errorResponse(404, "Not found"),
      "/api/status/events": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        status?.eventsRoute(req, server) ??
        errorResponse(404, "Not found"),
      "/api/status/issues/ack": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.ackRoute(req) ??
        errorResponse(404, "Not found"),
      "/api/status/logs/*": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        status?.logsRoute(req, server) ??
        errorResponse(404, "Not found"),
      "/api/status/runners/:machine/:id/reload": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.reloadRunnerRoute(req, req.params) ??
        errorResponse(404, "Not found"),
      "/api/status/machines/:machine/reconnect": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.reconnectMachineRoute(req.params.machine) ??
        errorResponse(404, "Not found"),
      "/api/status/machines/:machine/sync": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.syncMachineRoute(req, server, req.params.machine) ??
        errorResponse(404, "Not found"),
      "/api/status/servers/:machine/restart": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.restartServerRoute(req.params.machine) ??
        errorResponse(404, "Not found"),
      "/api/status/live/undo": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        status?.liveUndoRoute(server) ??
        errorResponse(404, "Not found"),
      // A module that ama live eval sent to a page or app, and its answer.
      "/api/eval/:token": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (req.method === "GET" ? undefined : checkAction(req)) ??
        pages?.evalRoute(req, req.params.token) ??
        errorResponse(404, "Not found"),
      "/api/settings": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        updateSettings(req, store, save),
      "/api/agents/:machine/:pane/:action": async (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (CONVERSATION_ACTIONS.has(req.params.action)
          ? handleConversationRequest(
              req,
              server,
              req.params,
              store,
              targets,
              conversations,
              pages,
              machines,
            )
          : runner(req, server, req.params.action)),
      // Bun picks these two over the route above for /mcp and /mcp/<action>.
      "/api/agents/:machine/:pane/mcp": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        mcp?.agentRoute(req, server, req.params, "list") ??
        errorResponse(404, "Not found"),
      "/api/agents/:machine/:pane/mcp/:action": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        mcp?.agentRoute(req, server, req.params, req.params.action) ??
        errorResponse(404, "Not found"),
      "/api/agents/:machine/:pane/subagents/:id/:action": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        handleSubagentRequest(req, req.params, store, targets, conversations),
      // Bun picks these routes over the one above for /reply, /commands, /files, /words, /models, /sessions, and /status.
      "/api/agents/:machine/:pane/address": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (req.method === "GET"
          ? agentAddress(req.params, store, closed, targets)
          : errorResponse(405, "use GET")),
      "/api/agents/:machine/:pane/reply": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        recommendReply(req, server, req.params, store, targets, write),
      "/api/agents/:machine/:pane/commands": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerCommands(req, server, req.params, store, targets, ask, machines),
      "/api/agents/:machine/:pane/skills": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerSkills(req, server, req.params, store, targets, ask, machines),
      "/api/agents/:machine/:pane/files": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        listFiles(req, req.params, store, targets),
      "/api/agents/:machine/:pane/words": (req, server) =>
        checkHost(req, server.port, tailnet) ?? words(req, server, req.params),
      "/api/agents/:machine/:pane/models": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerModels(req, server, req.params, store, targets, ask),
      "/api/agents/:machine/:pane/sessions": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerSessions(req, server, req.params, store, targets, list, machines),
      "/api/agents/:machine/:pane/status": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        setManualStatus(req, req.params, store, targets, machines, save),
      "/api/workspaces/:machine/:workspace/status": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        setManualStatus(req, req.params, store, targets, machines, save),
      "/api/agents/:machine/:pane/labels": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        changeLabels(req, req.params, store, targets, machines, save),
      "/api/agents/:machine/:pane/pins": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        changePins(req, req.params, store, targets, machines, save),
      "/api/pins": (req, server) =>
        checkHost(req, server.port, tailnet) ?? listPins(store, closed),
      "/api/workspaces/:machine/:workspace/rename": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        workspaceRoute(req, req.params, "rename", targets, machines),
      "/api/workspaces/:machine/:workspace/move": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        workspaceRoute(req, req.params, "move", targets, machines),
      "/api/workspaces/:machine/:workspace/labels": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        changeLabels(req, req.params, store, targets, machines, save),
      "/api/labels/:action": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        renameLabel(req, req.params.action, store, closed, machines, save),
      "/api/org/open": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        (org
          ? openNotesFile(req, org, store.getConfig().fileOpener, opener)
          : errorResponse(404, "Not found")),
      "/api/org/:what": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (req.method === "GET" ? undefined : checkAction(req)) ??
        (org
          ? orgRoute(req, req.params.what, org, locate)
          : errorResponse(404, "Not found")),
      "/api/workspaces/:machine": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        start(req, server),
      "/api/workspaces/:machine/:workspace/agents": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        start(req, server),
      "/api/meta-agents": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        startMetaAgent(req, server, store, targets, machines),
      "/api/scratch-agents": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        startScratchAgent(req, server, store, targets, machines),
      "/api/clippy": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        clippy?.start(req, server) ??
        errorResponse(404, "Not found"),
      "/api/clippy/promote": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        clippy?.promote() ??
        errorResponse(404, "Not found"),
      "/api/resume-after-restart": (req, server) => {
        const rejected =
          checkHost(req, server.port, tailnet) ?? checkAction(req);
        if (rejected) return rejected;
        // Each machine waits for its agents' harnesses.
        server.timeout(req, 0);
        return resumeAllRoute(targets, machines);
      },
      "/api/unsilence": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        unsilenceAll(store, machines, save),
      "/api/refresh": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        startRefresh(req, server, store, refresher, targets, waitMs),
      "/api/snippets": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        (req.method === "POST"
          ? (checkAction(req) ??
            handleNewSnippet(req, options.snippetsDir, editor))
          : Response.json({ snippets: store.getSnippets() })),
      "/api/snippets/edit": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        handleEditSnippets(req, options.snippetsDir, editor),
      "/api/config/edit": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        handleEditConfig(options.configFile, editor),
      "/api/copilot/restart": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        restart(req),
      "/api/copilot": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        suggest(req, server, store, copilot),
      "/api/edit": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        handleEditRequest(req, server, editor),
      "/api/files": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        checkFiles(req, store, targets),
      "/api/folders/:machine": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        listFolders(req, req.params.machine, targets),
      "/api/files/open": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        openFile(req, store, targets, opener, browser),
      "/api/blocks/open": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        openBlock(req, store, opener),
      "/api/links/open": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        openLink(req, store, opener, browser),
      "/api/artifacts/:machine/:agent/:id": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        serveArtifact(req, req.params, targets, machines),
      "/api/closed": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        listClosed(req, closed, store, targets, machines),
      "/api/branches": (req, server) => {
        // A family of long conversations takes a while to read.
        server.timeout(req, 0);
        return (
          checkHost(req, server.port, tailnet) ??
          answerBranches(
            req,
            { store, closed, reader: conversations, turns: familyTurns },
            targets,
          )
        );
      },
      "/api/search": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerSearch(
          req,
          server,
          store,
          targets,
          machines,
          closed,
          options.searchSessions,
        ),
      "/api/search/export": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        exportSearch(req, targets, editor),
      "/api/stats": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.stats?.respond(req, store.getConfig().stats.prices) ??
        errorResponse(404, "Not found"),
      "/api/stats/prices": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.stats?.respondPrices(req, store.getConfig().stats.prices) ??
        errorResponse(404, "Not found"),
      "/api/quota": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.quota?.respond(req) ??
        errorResponse(404, "Not found"),
      "/api/routines": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.routines?.respond(req) ??
        errorResponse(404, "Not found"),
      "/api/routines/watch": (req, server) => {
        const rejected =
          checkHost(req, server.port, tailnet) ?? checkAction(req);
        if (rejected) return rejected;
        return options.routines?.watch(req) ?? errorResponse(404, "Not found");
      },
      "/api/routines/:machine/:name/event": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.routines?.event(req, req.params) ??
        errorResponse(404, "Not found"),
      "/api/routines/:machine/:name/diff": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.routines?.diff(req, req.params) ??
        errorResponse(404, "Not found"),
      "/api/routines/:machine/models": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        answerApproverModels(req, server, req.params.machine, targets, ask),
      "/api/routines/stats": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.routines?.respondStats(req) ??
        errorResponse(404, "Not found"),
      "/api/routines/:machine/:name/:action": (req, server) => {
        const rejected =
          checkHost(req, server.port, tailnet) ?? checkAction(req);
        if (rejected) return rejected;
        // A start, the keeper, or a correction waits for an agent's
        // program; the machine command's own timeout bounds it.
        server.timeout(req, 0);
        return (
          options.routines?.act(req, req.params) ??
          errorResponse(404, "Not found")
        );
      },
      "/api/quota/policy": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        options.quota?.respondPolicy(req) ??
        errorResponse(404, "Not found"),
      "/api/mcp": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        mcp?.globalRoute(req, server, "list") ??
        errorResponse(404, "Not found"),
      "/api/mcp/:action": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        mcp?.globalRoute(req, server, req.params.action) ??
        errorResponse(404, "Not found"),
      "/api/mcp/logins/:loginId": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        mcp?.loginRoute(req, req.params.loginId, "get") ??
        errorResponse(404, "Not found"),
      "/api/mcp/logins/:loginId/:action": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        (req.params.action === "callback" || req.params.action === "cancel"
          ? mcp?.loginRoute(req, req.params.loginId, req.params.action)
          : undefined) ??
        errorResponse(404, "Not found"),
      "/api/closed/:machine/:pane": closedEntry,
      "/api/closed/:machine/:pane/resume": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        resumeClosed(
          req,
          server,
          req.params,
          closed,
          store,
          targets,
          machines,
          save,
        ),
      "/api/closed/:machine/:pane/refresh": (req, server) =>
        checkHost(req, server.port, tailnet) ??
        checkAction(req) ??
        refreshClosed(
          req,
          server,
          req.params,
          closed,
          store,
          targets,
          refresher,
          machines,
        ),
      "/api/closed/:machine/:pane/:action": closedEntry,
    },
    fetch: () => new Response("Not found", { status: 404 }),
  });
}

/** GET /api/agents: the page's view as JSON, for the filters in the query. */
function listAgents(req: Request, store: Store): Response {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const state = store.state();
  const filters = readFilters(req, state);
  if (filters instanceof Response) return filters;
  return Response.json(viewJson(state, filters, Date.now()));
}

/** The filters in the request's query, or a 400 that names every bad parameter. */
function readFilters(req: Request, state: State): Filters | Response {
  const { filters, errors } = parseFilters(new URL(req.url).searchParams);
  errors.push(...unknownNames(filters, state.targets));
  return errors.length ? errorResponse(400, errors.join("; ")) : filters;
}

/**
 * Starts a refresh: `{scope: "all" | "workspace" | "agent", machine,
 * workspace_id, agent_id, force, wait}`. A machine is its ID or its label.
 * Without "wait", it answers at once with the number of queued agents; the
 * SSE stream shows the progress. With "wait", it answers when the refresh is
 * done, or after `waitMs`, with the view for the filters in the query. The
 * scope "all" refreshes only the agents that pass these filters. The
 * refresh goes on when the wait ends or the client leaves.
 */
async function startRefresh(
  req: Request,
  server: Server<undefined>,
  store: Store,
  refresher: Refresher,
  targets: Target[],
  waitMs: number,
): Promise<Response> {
  const filters = readFilters(req, store.state());
  if (filters instanceof Response) return filters;
  const body = await req.json().catch(() => undefined);
  const scope = body?.scope;
  const strings = [body?.machine, body?.workspace_id, body?.agent_id];
  const flags = [body?.force, body?.wait];
  if (
    !["all", "workspace", "agent"].includes(scope) ||
    !strings.every((s) => s === undefined || typeof s === "string") ||
    !flags.every((f) => f === undefined || typeof f === "boolean")
  ) {
    return errorResponse(
      400,
      'send {scope: "all" | "workspace" | "agent", machine, workspace_id, agent_id, force, wait}',
    );
  }
  const request: RefreshRequest = {
    scope,
    machine:
      body.machine === undefined
        ? undefined
        : (findMachine(targets, body.machine)?.id ?? body.machine),
    workspaceId: body.workspace_id,
    paneId: body.agent_id,
    filters,
    force: body.force ?? false,
  };
  let started: ReturnType<Refresher["refresh"]>;
  try {
    started = refresher.refresh(request);
  } catch (err) {
    if (err instanceof UnknownTarget) return errorResponse(404, err.message);
    if (err instanceof SummariesOff) return errorResponse(409, err.message);
    throw err;
  }
  if (!body.wait) {
    return Response.json({ queued: started.queued }, { status: 202 });
  }
  // Bun closes a request after 10 s without traffic; the wait has its own limit.
  server.timeout(req, 0);
  const done = await within(started.done, waitMs, req.signal);
  const view = viewJson(store.state(), filters, Date.now());
  return Response.json(
    { queued: started.queued, done, view },
    { status: done ? 200 : 202 },
  );
}

/** Waits for `done`, but no longer than `ms` and only while the client stays. Returns whether it came. */
async function within(
  done: Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  let stop = () => {};
  let timer: Timer | undefined;
  const end = new Promise<false>((resolve) => {
    stop = () => resolve(false);
    timer = setTimeout(stop, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([done.then(() => true), end]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Changes the settings that the server owns: `{showSubAgents, autoSummaries,
 * staleDaysOverride}`, any one or more. `staleDaysOverride` is a number of days
 * above 0, or `null` to reset to config.yaml's `stale-days`. The SSE stream
 * tells every page.
 */
async function updateSettings(
  req: Request,
  store: Store,
  save: () => void,
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  const patch: Partial<Settings> = {};
  if (body?.showSubAgents !== undefined) {
    if (typeof body.showSubAgents !== "boolean") {
      return errorResponse(400, "showSubAgents must be true or false");
    }
    patch.showSubAgents = body.showSubAgents;
  }
  if (body?.autoSummaries !== undefined) {
    if (typeof body.autoSummaries !== "boolean") {
      return errorResponse(400, "autoSummaries must be true or false");
    }
    patch.autoSummaries = body.autoSummaries;
  }
  if (body?.staleDaysOverride !== undefined) {
    const value = body.staleDaysOverride;
    if (
      value !== null &&
      !(typeof value === "number" && Number.isFinite(value) && value > 0)
    ) {
      return errorResponse(
        400,
        "staleDaysOverride must be a number of days above 0, or null",
      );
    }
    patch.staleDaysOverride = value;
  }
  if (Object.keys(patch).length === 0) {
    return errorResponse(
      400,
      "give showSubAgents, autoSummaries, or staleDaysOverride",
    );
  }
  store.setSettings(patch);
  save();
  return Response.json(store.getSettings());
}

/** Ends every silence, and answers how many agents it unsilenced. The SSE stream tells every page. */
async function unsilenceAll(
  store: Store,
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const skipLocal = new Set<string>();
  let unsilenced = 0;
  const views = store.state().targets;
  for (const target of views) {
    const machine = machines.get(target.id);
    if (!machine || !store.isMetaCapable(target.id)) continue;
    skipLocal.add(target.id);
    if (target.status !== "online") continue;
    const silencedNow = new Set(
      target.agents.filter((a) => a.silenced).map((a) => a.record.id),
    );
    try {
      const res = JSON.parse(
        await machine.run(["agent", "meta", "unsilence-all"]),
      ) as { cleared: string[] };
      for (const id of res.cleared) {
        if (silencedNow.has(id)) unsilenced++;
        store.clearSilence(target.id, id);
      }
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  unsilenced += store.unsilenceAll(skipLocal);
  if (skipLocal.size < views.length) save();
  return Response.json({ unsilenced });
}

/**
 * Sets the status of the agent <machine>/<pane>, or of every agent of the
 * workspace <machine>/<workspace>, by hand: `{status}`, one of
 * MANUAL_STATUSES. A status that the AI gives holds until the agent's next
 * summary, Silenced until the agent does something. The SSE stream tells
 * every page.
 */
async function setManualStatus(
  req: Request,
  path: { machine: string; pane?: string; workspace?: string },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const status = (await req.json().catch(() => undefined))?.status;
  if (!MANUAL_STATUSES.includes(status)) {
    return errorResponse(400, `status must be ${MANUAL_STATUSES.join(", ")}`);
  }
  const target = findMachine(targets, path.machine);
  const agents = (
    store.state().targets.find((t) => t.id === target?.id)?.agents ?? []
  ).filter((a) =>
    path.pane === undefined
      ? a.record.workspaceId === path.workspace
      : a.record.id === path.pane,
  );
  if (!target || agents.length === 0) {
    return errorResponse(
      404,
      path.pane === undefined ? "no agents in this workspace" : "no such agent",
    );
  }
  const machine = store.isMetaCapable(target.id)
    ? machines.get(target.id)
    : undefined;
  if (machine) {
    const now = Date.now();
    try {
      for (const agent of agents) {
        const body =
          status === "silenced"
            ? {
                action: "silence",
                silence: {
                  at: Math.max(now, agent.lastActivity ?? now),
                  stateChangeSeq: agent.record.seq,
                },
              }
            : { action: "manualStatus", status };
        const meta = JSON.parse(
          await machine.run(
            ["agent", "meta", "set", agent.record.id],
            JSON.stringify(body),
          ),
        ) as AgentMeta;
        store.applyAgentMeta(target.id, agent.record.id, meta);
      }
      return Response.json({ status });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  for (const agent of agents) {
    const key = summaryKey(target.id, agent.record);
    if (status === "silenced") store.silence(key, agent);
    else store.setManualStatus(key, status as ManualStatus);
  }
  save();
  return Response.json({ status });
}

/**
 * Adds labels to the agent <machine>/<pane> or the workspace
 * <machine>/<workspace>, and removes others: `{add, remove}`, each a list of
 * label names. Removing a label from a workspace also takes it off the
 * workspace's listed agents, so that the workspace no longer shows it. Answers
 * the labels now stored: `{labels}`. The SSE stream tells every page.
 */
async function changeLabels(
  req: Request,
  path: { machine: string; pane?: string; workspace?: string },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  const add: unknown = body?.add ?? [];
  const remove: unknown = body?.remove ?? [];
  if (
    !Array.isArray(add) ||
    !Array.isArray(remove) ||
    add.length + remove.length === 0
  ) {
    return errorResponse(400, "give add or remove, each a list of labels");
  }
  const error = [...add, ...remove].map(labelError).find((e) => e !== null);
  if (error) return errorResponse(400, error);

  const target = findMachine(targets, path.machine);
  const view = store.state().targets.find((t) => t.id === target?.id);
  if (!target || !view) return errorResponse(404, "no such machine");
  const machine = store.isMetaCapable(target.id)
    ? machines.get(target.id)
    : undefined;
  if (path.pane !== undefined) {
    const agent = view.agents.find((a) => a.record.id === path.pane);
    if (!agent) return errorResponse(404, "no such agent");
    if (machine) {
      try {
        const meta = JSON.parse(
          await machine.run(
            ["agent", "meta", "set", path.pane],
            JSON.stringify({ action: "labels", add, remove }),
          ),
        ) as AgentMeta;
        store.applyAgentMeta(target.id, path.pane, meta);
        return Response.json({ labels: meta.labels ?? [] });
      } catch (err) {
        return errorResponse(502, errorMessage(err));
      }
    }
    const key = summaryKey(target.id, agent.record);
    const labels = store.changeLabels(key, add, remove);
    save();
    return Response.json({ labels });
  }
  if (!view.workspaces.some((w) => w.id === path.workspace)) {
    return errorResponse(404, "no such workspace");
  }
  if (machine) {
    try {
      const res = JSON.parse(
        await machine.run(
          ["workspace", "label", path.workspace as string, "--json"],
          JSON.stringify({ add, remove }),
        ),
      ) as {
        labels: string[];
        workspace: Workspace;
        updatedAgents: Record<string, AgentMeta>;
      };
      store.applyWorkspaceMeta(target.id, res.workspace);
      for (const [id, meta] of Object.entries(res.updatedAgents ?? {})) {
        store.applyAgentMeta(target.id, id, meta);
      }
      return Response.json({ labels: res.labels });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  const key = lineKey(target.id, path.workspace as string);
  const labels = store.changeLabels(key, add, remove);
  if (remove.length) {
    for (const agent of view.agents) {
      if (agent.record.workspaceId !== path.workspace) continue;
      store.changeLabels(summaryKey(target.id, agent.record), [], remove);
    }
  }
  save();
  return Response.json({ labels });
}

/**
 * Changes the pins of the agent <machine>/<pane> (src/view/pins.ts), also
 * of one that closed: `{action: "pin", block, title}`, `{action: "unpin",
 * block}`, or `{action: "rename", block, name}` with null for the block's
 * first words. Answers the agent's pins: `{pins}`. The SSE streams tell
 * every page.
 */
async function changePins(
  req: Request,
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  const change = readPinChange(await req.json().catch(() => undefined));
  if (typeof change === "string") return errorResponse(400, change);
  const target = findMachine(targets, path.machine);
  const record = target && store.findRecord(target.id, path.pane);
  if (!target || !record) return errorResponse(404, "no such agent");
  const machine = store.isMetaCapable(target.id)
    ? machines.get(target.id)
    : undefined;
  if (machine) {
    try {
      const meta = JSON.parse(
        await machine.run(
          ["agent", "meta", "set", path.pane],
          JSON.stringify({ action: "pins", change }),
        ),
      ) as AgentMeta;
      store.applyAgentMeta(target.id, path.pane, meta);
      return Response.json({ pins: meta.pins ?? [] });
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  const pins = store.changePins(summaryKey(target.id, record), change);
  save();
  return Response.json({ pins });
}

/**
 * GET /api/pins: the pins of every open and closed agent, with their agents,
 * the newest block first (src/view/pins.ts). A pin of an agent that neither
 * runs nor shows as closed, as after a Forget, stays out.
 */
function listPins(store: Store, closed: ClosedList): Response {
  const pins: PinEntryJson[] = [];
  const listed = new Set<string>();
  const { targets } = store.state();
  for (const target of targets)
    for (const agent of target.agents) {
      listed.add(summaryKey(target.id, agent.record));
      const workspace =
        target.workspaces.find((w) => w.id === agent.record.workspaceId)
          ?.label ?? null;
      for (const pin of agent.pins)
        pins.push({
          ...pin,
          time: pinTime(pin.block),
          machine: target.label,
          agentId: agent.record.id,
          agent: agent.record.name ?? null,
          workspace,
          closed: false,
        });
    }
  for (const entry of closed.saved()) {
    const key = summaryKey(entry.target, entry.record);
    if (listed.has(key)) continue;
    listed.add(key);
    for (const pin of store.pinsOf(key))
      pins.push({
        ...pin,
        time: pinTime(pin.block),
        machine:
          targets.find((t) => t.id === entry.target)?.label ?? entry.machine,
        agentId: entry.record.id,
        agent: entry.record.name ?? null,
        workspace: entry.workspaceLabel,
        closed: true,
      });
  }
  pins.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  return Response.json({ pins } satisfies PinsJson);
}

/**
 * POST /api/labels/rename gives a label another name, `{from, to}`, and
 * POST /api/labels/remove takes a label off everything, `{label}`: stored
 * labels of agents, workspaces, and sessions that are gone, and the labels
 * of closed agents. Answers in how many places it was stored: `{changed}`
 * counts each agent, session, workspace, and closed entry.
 */
async function renameLabel(
  req: Request,
  action: string,
  store: Store,
  closed: ClosedList,
  machines: Map<string, MachineClient>,
  save: () => void,
): Promise<Response> {
  if (action !== "rename" && action !== "remove") {
    return errorResponse(404, "Not found");
  }
  const body = await req.json().catch(() => undefined);
  const from: unknown = action === "rename" ? body?.from : body?.label;
  const error =
    labelError(from) ?? (action === "rename" ? labelError(body?.to) : null);
  if (error) return errorResponse(400, error);
  const to: string | null = action === "rename" ? body.to : null;
  if (from === to) return Response.json({ changed: 0 });

  const views = store.state().targets;
  const anyMetaCapable = views.some((t) => store.isMetaCapable(t.id));
  const machineHandled = new Set<string>();
  const offlineTargets = new Set<string>();
  const skipped: string[] = [];
  let machineChanged = 0;

  await Promise.all(
    views.map(async (target) => {
      const machine = machines.get(target.id);
      if (!machine) return;
      const useMachine =
        store.isMetaCapable(target.id) ||
        (anyMetaCapable && target.status === "offline");
      if (!useMachine) return;
      if (target.status !== "online") {
        offlineTargets.add(target.id);
        skipped.push(target.label);
        return;
      }
      try {
        const res = JSON.parse(
          await machine.run(
            ["agent", "meta", "rename-label"],
            JSON.stringify({ from, to }),
          ),
        ) as { changed: number };
        machineHandled.add(target.id);
        machineChanged += res.changed;
      } catch {
        offlineTargets.add(target.id);
        skipped.push(target.label);
      }
    }),
  );

  // Apply locally for non-meta-capable targets (and keep in-memory store in
  // sync immediately for machines that succeeded without double-counting them).
  const localChanged =
    store.renameLabel(
      from as string,
      to,
      new Set([...machineHandled, ...offlineTargets]),
    ) +
    closed.renameLabel(
      from as string,
      to,
      new Set([...machineHandled, ...offlineTargets]),
    );
  if (machineHandled.size > 0) {
    const others = new Set(
      views.filter((t) => !machineHandled.has(t.id)).map((t) => t.id),
    );
    store.renameLabel(from as string, to, others);
    closed.renameLabel(from as string, to, others);
  }
  if (machineHandled.size + offlineTargets.size < views.length) save();
  const changed = machineChanged + localChanged;
  skipped.sort();
  return Response.json({
    changed,
    ...(skipped.length > 0 ? { skipped } : {}),
  });
}

/** The frame's stream: the full state, then each change, as Server-Sent Events, and the code of the frame (page-streams.ts). */
function eventStream(
  req: Request,
  server: Server<undefined>,
  store: Store,
  org: OrgNotes | undefined,
  routines: Routines | undefined,
  pages: PageStreams | undefined,
  status: StatusService | undefined,
): Response {
  // Changes can be minutes apart, so the connection must not time out while idle.
  server.timeout(req, 0);
  const encoder = new TextEncoder();
  let unlisten = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          unlisten(); // the client went away
        }
      };
      const send = (change: Change) =>
        write(`data: ${JSON.stringify(change)}\n\n`);
      const page = pages?.start("frame", req, write);
      send({
        type: "state",
        state: {
          ...store.state(),
          ...(status ? { statusIssues: status.issues() } : {}),
        },
      });
      send(store.configChange());
      send(store.snippetsChange());
      send(store.quotaChange());
      if (org) send({ type: "org", ...org.snapshot() });
      if (routines) {
        send(routines.change());
        // The minute's read waits while no page is open: read anew.
        void routines.load();
      }
      const stop = store.listen(send);
      const stopIssues = status?.listenIssues((issues) =>
        write(`event: status-issues\ndata: ${JSON.stringify(issues)}\n\n`),
      );
      unlisten = () => {
        stop();
        stopIssues?.();
        page?.end();
      };
    },
    cancel() {
      unlisten();
    },
  });
  req.signal.addEventListener("abort", () => unlisten());
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
    },
  });
}
