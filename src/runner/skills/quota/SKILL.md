---
name: quota
description: Check the quota and forecasts of Robert's model account pools with `ama quota` to pace work and avoid running a pool dry before its reset. Use when asked to keep cost or quota limits in mind, before spawning multiple workers or starting a heavy phase, or when choosing a model or pool.
---

# Check quota and pace work

You run as an agent of all-my-agents (`ama`). Robert's harnesses reach their models through a shared proxy with pools of subscription accounts. Each pool has rate-limit windows (such as 5 hours and 7 days). The dashboard server pushes the latest quota snapshot to every online machine's runtime folder, so `ama quota` reads it locally without calling the dashboard over the network.

## Check the pools and your spend

```bash
ama quota
ama quota --me
ama quota --model claude-fable-5-2
ama quota --format json
```

- `ama quota` leads with your own model's pool and binding windows (from `$AMA_AGENT`), then lists every pool with its usable accounts, windows, next resets, cooldowns, credits, and three forecast paces (`24h`/`1h`, `week`/`window`, and `usual`).
- `ama quota --me` also reads your own and your local workers' transcripts (open and closed) to show turns, tokens, notional API cost, and your task's estimated share of the current quota windows. Use it mid-task to gauge how fast a task or fan-out is burning quota.
- `ama quota --model MODEL` checks a specific model's pool before starting workers on it.
- `ama agent start` also prints a one-line quota summary for the worker's model to stderr when a snapshot is available.
- Always check the snapshot age in the first line. If the last fetch failed, `ama quota` warns and shows the previous snapshot. Note that window shares are estimates (calibrated from recent transcript weights against pool usage; for Codex they are rougher when accounts take uneven shares), and in-progress turns appear only once flushed to the transcript.

## How pools work

- The **model** decides the pool, not the harness: `claude-*` draws on Claude, `gpt-*` and `o*` on Codex, `gemini-*` on Antigravity's Gemini group, and `grok-*` on xAI (xAI reports no quota windows).
- Pool percentages are the **mean** across non-disabled accounts. The proxy pins each conversation to one account for 24 hours, so your own account can hit a limit even when the pool mean is below 100%.
- Codex pools continue on **credits** once their weekly window fills (`credits <time>` in the forecast).

## Pacing rules

1. **When to check:** check `ama quota` whenever Robert asks you to keep quota or cost in mind, and before starting a heavy phase or spawning several workers.
2. **Target:** avoid pushing a binding window's forecast to `dry` before its reset, and avoid burning a tight 5-hour window unnecessarily.
3. **Choosing models and pools for workers:** never override a model or effort that Robert explicitly named. When Robert did **not** name a model or effort (or asked you to pick), and the default pool is tight or forecasted `dry`, you may pick a cheaper model, lower `--effort`, or route workers to another pool with more headroom — report what you chose.
4. **Reducing burn:** when a binding window is near its limit or forecasted `dry`, avoid wide parallel fan-outs, redundant retries, and speculative exploration; focus on the highest-value steps first.
5. **When to pause and ask Robert:** only pause and ask if the pool you need is **out** (all accounts in cooldown) or **forecasted `dry` before reset** and your next step is heavy. Otherwise, pace down within your authority, keep going, and note the tight quota in your reply.
