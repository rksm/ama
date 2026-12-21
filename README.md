# Ama · All My Agents

Run Claude Code, Codex, Pi, and Antigravity across Linux and macOS machines from one dashboard. Each agent runs as a service on its host, so you can close the app, disconnect SSH, or restart the dashboard without interrupting its work.

## Dashboard

Group agents by workspace, filter by label, and see who needs an answer. Optional AI summaries show what each agent is doing and what comes next.

![Dashboard with eight agents across three workspaces and one pending question](docs/screenshots/overview.png)

## Conversations

Follow replies and tool calls as they arrive. Answer questions, pin messages, or branch a conversation to explore another approach and merge the result back.

![A conversation about fixing a search bug, with tool calls and test results](docs/screenshots/conversation.png)

## Quota

**Ledger** shows usage across accounts and providers. See when each limit resets and how long the remaining allowance could last at different rates of use.

![Quota windows, usage forecasts, cooldowns, and reset times](docs/screenshots/quota.png)

**Windows** lines up account resets on a timeline. Shaded areas show when a pool could run out before the next reset.

![Weekly quota windows and usage forecasts for Claude, Codex, and Antigravity](docs/screenshots/quota-windows.png)

**Routing** compares usage with time elapsed. Preview how account priorities would change or turn on automatic routing for a provider.

![Routing chart with Claude in preview and Codex routing enabled](docs/screenshots/quota-routing.png)

## Status

Check machine health, inspect CPU, memory, disk, and network activity, and open logs for individual agents and services.

![Status dashboard with a service warning and resource charts](docs/screenshots/status.png)

The screenshots use an isolated test session with sample conversations and usage data.

## Getting started

Use Ama in a browser, in the Electron desktop app, or from the `ama` CLI. You can also schedule recurring tasks and have an agent resume when a check passes.

- [Set up a dashboard and agent hosts with Nix and Home Manager](docs/deploying.md)
- [Compare features across coding agents](HARNESS-FEATURE-MATRIX.md)
- [Explore keyboard shortcuts](docs/keys.org) and [prompt snippets](docs/snippets.org)
- [Find your way around the code](docs/layout.md)
