// The commands `ama live …`, which change the code that this machine's app
// runs. BRIEF.org, "Design of the live
// changes", is the spec.

import { readdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DEFAULT_URL } from "../cli.ts";
import { type Env, sessionsDir } from "../runner/paths.ts";
import { DEFAULT_SERVICE_UNIT, shownRecord } from "../runner/units.ts";
import type { OpenPage } from "../server/page-streams.ts";
import type { AppCode } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  apply,
  LiveError,
  readLog,
  type Service,
  short,
  take,
  undo,
} from "./apply.ts";
import { liveRepo, readPointer } from "./code.ts";
import { evalCommand } from "./eval.ts";
import { merge } from "./merge.ts";

export const USAGE = `Usage:
  ama live apply [--here] [--unit UNIT] [--url URL]
      Make the HEAD of the worktree here live: rebase it onto the branch live,
      run the gate, restart the server on it, reload each runner whose logic
      changed, and check their health. A failed check goes back to the last
      good commit. Then the dashboard brings its other machines to the
      commit, unless --here keeps it on this machine.
  ama live undo [--here] [--unit UNIT] [--url URL]
      Revert the commits of the last apply with a new commit here, and apply it.
  ama live take COMMIT [--unit UNIT] [--url URL]
      Make another machine's live commit live here, as an apply does but
      without the gate. COMMIT must be in the repo that ama live repo names,
      and must hold this machine's last good commit. Where no dashboard
      service runs, only the runners take it. The live sync of the dashboards
      runs it.
  ama live repo
      The path of this machine's repo of live commits, which the live sync
      pushes into.
  ama live status [--url URL]
      The live commit, and the code that the server, each open page, each
      connected Ama app, and each runner's logic and holder run. A page shows
      its path. Each other machine shows its last live sync.
  ama live eval COMPONENT FILE [--url URL]
      Import the module FILE in the server, an open page, a connected Ama app,
      or a runner's logic, call its default export with that component's live
      object, and print the result as JSON. COMPONENT is server, page/ID,
      app/ID, or runner/SESSION/ID as ama live status lists them, or runner/ID
      in this machine's session.
  ama live log [--json]
      Each apply, undo, and evaluation, with its result. With --json, prints
      the entries as a JSON array.
  ama live merge
      Merge the branch live into main with a merge commit, and push main.
      The merge runs in the repo's worktree of main, from any of its worktrees.

--unit defaults to $AMA_UNIT, else all-my-agents.service on Linux and
       org.nix-community.home.all-my-agents on macOS.
--url defaults to $AMA_URL, else ${DEFAULT_URL}.`;

export async function liveCommand(args: string[], env: Env): Promise<number> {
  const say = (line: string) => console.log(line);
  let flags: ReturnType<typeof parse>;
  try {
    flags = parse(args[0], args.slice(1));
  } catch (err) {
    console.error(
      `ama live: ${errorMessage(err)}\nRun ama live --help for the usage.`,
    );
    return 2;
  }
  const service: Service = {
    unit: flags.unit ?? env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT,
    url: flags.url ?? env.AMA_URL ?? DEFAULT_URL,
  };
  const dir = process.cwd();
  try {
    switch (args[0]) {
      case "apply":
        return await apply(dir, service, env, say, flags.here);
      case "undo":
        return await undo(dir, service, env, say, flags.here);
      case "take":
        return await take(flags.positionals[0] as string, service, env, say);
      case "repo":
        say(await liveRepo(env));
        return 0;
      case "eval": {
        const [component, file] = flags.positionals as [string, string];
        return await evalCommand(component, file, service, env, say);
      }
      case "status":
        await status(service, env, say);
        return 0;
      case "log": {
        const entries = await readLog(env);
        if (flags.json) {
          say(JSON.stringify(entries));
          return 0;
        }
        for (const e of entries) {
          const when = new Date(e.at)
            .toISOString()
            .slice(0, 19)
            .replace("T", " ");
          const detail = e.detail ? `: ${e.detail}` : "";
          say(
            e.kind === "eval"
              ? `${when}  eval  ${e.component} ${e.file}  ${e.result}${oneLine(detail)}`
              : `${when}  ${e.kind}  ${short(e.from)}..${short(e.to)}  ${e.result}${detail}`,
          );
        }
        return 0;
      }
      case "merge": {
        const commit = await merge(dir, env);
        say(
          commit
            ? `merged live into main as ${short(commit)}, and pushed main`
            : "main has live already; pushed main",
        );
        return 0;
      }
      case "--help":
      case "-h":
      case undefined:
        console.log(USAGE);
        return args[0] === undefined ? 2 : 0;
      default:
        console.error(
          `ama live: no command ${args[0]}\nRun ama live --help for the usage.`,
        );
        return 2;
    }
  } catch (err) {
    if (!(err instanceof LiveError)) throw err;
    console.error(`ama live ${args[0]}: ${err.message}`);
    return 1;
  }
}

/** The flags, and the arguments of eval (a component and a file) and take (a commit). */
function parse(command: string | undefined, args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      unit: { type: "string" },
      url: { type: "string" },
      here: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      // A dashboard's machine client names its session in every command.
      session: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.here && command !== "apply" && command !== "undo") {
    throw new Error("--here goes with apply and undo");
  }
  if (values.json && command !== "log") {
    throw new Error("--json goes with log");
  }
  const wanted = command === "eval" ? 2 : command === "take" ? 1 : 0;
  if (positionals.length !== wanted) {
    throw new Error(
      command === "eval"
        ? "eval takes a component and a file"
        : command === "take"
          ? "take takes a commit"
          : `${command} takes no arguments`,
    );
  }
  return { ...values, positionals };
}

/** The start of an evaluation's result or error, on one line. */
const oneLine = (text: string) => text.replaceAll(/\s+/g, " ").slice(0, 200);

/**
 * Prints the live commit, the code of the server, and the code of each open
 * agent's runner on this machine, with a mark on what does not run the live
 * commit.
 */
async function status(
  service: Service,
  env: Env,
  say: (line: string) => void,
): Promise<void> {
  const current = readPointer(env, "current");
  const lastGood = readPointer(env, "last-good");
  const shown = (code: string | null | undefined) =>
    code
      ? `${/^[0-9a-f]{40}$/.test(code) ? short(code) : code}${code === current ? "" : "  (not live)"}`
      : "-";
  say(
    `live      ${current ? short(current) : "none: the package's build runs"}`,
  );
  say(`last-good ${lastGood ? short(lastGood) : "none"}`);
  // lessismore: after a reboot, the launcher runs such a commit too. Revisit
  // when an apply that died meets a reboot.
  if (current !== lastGood) {
    say(
      "No health check passed on the live commit yet: an apply runs, or one ended early. An apply of live's head checks it.",
    );
  }
  let server: string;
  let machines: { id: string; label: string; live?: string | null }[] = [];
  try {
    const res = await fetch(new URL("/api/state", service.url), {
      signal: AbortSignal.timeout(2000),
    });
    const state = (await res.json()) as {
      code?: string;
      targets?: typeof machines;
    };
    server = shown(state.code);
    machines = (state.targets ?? []).filter((t) => t.id !== "local");
  } catch (err) {
    server = `does not answer at ${service.url}: ${errorMessage(err)}`;
  }
  say(`server    ${server}`);
  for (const { label, live } of machines) {
    say(`machine ${label}  ${live ?? "no live sync yet"}`);
  }
  try {
    const res = await fetch(new URL("/api/pages", service.url), {
      signal: AbortSignal.timeout(2000),
    });
    const { open, app: servedApp } = (await res.json()) as {
      open: OpenPage[];
      app?: AppCode | null;
    };
    for (const { id, page, path, bootstrap, commit } of open) {
      if (page === "app") {
        // An app that could not attach the new logic or needs a newer bootstrap
        // keeps its old logic and shows as older code.
        const needs =
          servedApp && bootstrap != null && bootstrap < servedApp.needs
            ? `, needs ${servedApp.needs}`
            : "";
        const boot =
          bootstrap != null ? `  bootstrap ${bootstrap}${needs}` : "";
        say(`app/${id}  ${commit ? shown(commit) : "older code"}${boot}`);
      } else {
        // A page that runs older code reloads at its next pause.
        say(
          `page/${id} ${page} ${path ?? "-"}  ${commit ? shown(commit) : "older code"}`,
        );
      }
    }
  } catch {
    // The server does not answer, as the line above says.
  }
  for (const session of await list(sessionsDir(env))) {
    for (const id of await list(`${sessionsDir(env)}/${session}/agents`)) {
      const record = await shownRecord(session, id, env).catch(() => null);
      if (!record || record.closed) continue;
      // A runner from before the holder has none.
      const holder = record.run?.holder;
      say(
        `${session}/${id}  ${shown(record.run?.version)}  holder ${holder ? shown(holder.version) : "none"}`,
      );
    }
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}
