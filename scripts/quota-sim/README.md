# Quota routing simulator

A Monte Carlo benchmark of ama's quota routing policy. It compares the
policy against baselines on simulated pools of Claude and Codex accounts
behind CLIProxyAPI.

The `ama` policy is the real one. At each poll, the simulator builds the
pool's `QuotaAccount` objects, as ama's server builds them after a quota
fetch. It then calls `evaluateQuotaPolicy` from `src/view/quota-policy.ts`
and gives each account the `targetPriority` that the server would write to
the proxy. Each change to that file goes into the next run, with no copy of
the policy to keep in step.

## Usage

```sh
nix develop -c bun run scripts/quota-sim/validate.ts --fast             # 20 worlds per regime, about 12 s
nix develop -c bun run scripts/quota-sim/validate.ts                    # 80 worlds per regime, about 1 min
nix develop -c bun run scripts/quota-sim/validate.ts --fast --poll-min 1
nix develop -c bun run scripts/quota-sim/validate.ts --json > results.json
```

| Option         | Meaning                                       | Default         |
|----------------|-----------------------------------------------|-----------------|
| `--worlds N`   | worlds per regime                             | 80              |
| `--fast`       | 20 worlds per regime                          | off             |
| `--poll-min N` | minutes between the policy's polls            | 5               |
| `--jobs N`     | child processes that run the worlds           | half the cores  |
| `--json`       | print the results as JSON instead of tables   | off             |

A poll every minute (`--poll-min 1`) models a policy that reacts to the
proxy's response headers at most every 60 s. The policy also wakes 60 s after
each reset and cooldown end, with every poll interval. Most of the run time
goes to `evaluateQuotaPolicy`, so `--poll-min 1` takes about five times as
long.

The times above are for storm, with 16 processes.

## Policies

- `none`: every account stays at priority 0, so the proxy's round-robin
  alone picks.
- `edf`: the earliest weekly reset first, a tier per account, with ama's
  guards from `POLICY_RULES` (-2 when exhausted or cooling, -1 near a limit).
- `legacy`: the policy before the urgency wedge: +1 at 10 points behind pace
  (it stays until 3), +2 in the last 24 h, -1 at 92% weekly or 85% of 5h.
- `ama`: the live `evaluateQuotaPolicy`.

The baselines read an account's windows through `accountPolicyWindows`, the
same reader that the live policy uses.

## The worlds

`sim.ts` holds the world model. It advances in steps of one minute. It models:

- 2 to 6 accounts per pool, with fixed or on-use weekly clocks
- a 5h window at 8% of the weekly cap (16% in one regime)
- 429 cooldowns, and Codex's credits after a full week
- a diurnal load from Robert's quota history, with day-to-day swings,
  bursts of workers, and conversations of heavy-tailed size
- the proxy's routing: 24 h session affinity before priority, smooth
  round-robin within the top tier, and restarts that drop affinity
- the prompt cache's rebuild cost when a conversation moves to another
  account, by a failover or after a restart

`validate.ts` defines 10 regimes: 7 Claude pools with fixed clocks, 1 Claude
pool with on-use clocks over 12 weeks, and 2 Codex pools with credits.

## Reading the results

Every policy meets the same seeded worlds, so each world gives one pair. A
world's draws for its load come from one generator. The draws whose number
depends on the routing, such as a blocked turn's retry, come from a second
one. So the load stays the same for every policy.

Each cell shows `mean (difference ± 95% CI)`. The difference is the mean of
the paired differences to `legacy`, and a `*` marks one whose interval
leaves out 0. The tables pool the regimes into three groups:

- served: subscription work served, in account-weeks (more is better)
- blocked %: share of the turns' demand that found every account cooling,
  each turn counted once however often it retries
- dry h: hours in which every account was cooling
- expired: weekly quota that went unused at a reset, in account-weeks
- failovers 5h / 7d: conversations that moved to another account and
  rebuilt their prompt cache
- patches/d: priority changes per day that the proxy would get
- max gap h: the largest gap between two weekly resets, as a daily mean
- credits / avoidable: Codex credits spent, and those spent while another
  account still had weekly quota

The same seeds give the same worlds in each run. To compare two poll
intervals, or a change to the policy, run the script twice and compare the
`ama` rows. `--json` gives each regime's means and each group's rows.
