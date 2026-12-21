# Deploying `all-my-agents` (`ama`)

This guide covers what it takes to run `ama` on a machine — whether a workstation with a dashboard, a headless server with routines, or a headless fleet worker that only runs agents. Read it before adding a new host or changing `services.all-my-agents` in `/etc/nixos`.

## Host roles

Every machine that runs `ama` agents must import the home-manager module (`inputs.all-my-agents.homeManagerModules.default`, defined in [`nix/module.nix`](../nix/module.nix)) and turn on the switch for its role:

| Role | Home-manager switches | What the module sets up |
|---|---|---|
| **Agent host** (headless fleet worker, e.g. `agent-2`..`agent-5`) | `agents.enable = true;` | `ama` on `PATH`, `linger` check, `ama-routine-tick.timer` (`ama routine tick --waits-only`) |
| **Routines host** (headless + routines, e.g. `agent-1`) | `routines.enable = true;` (implies agent host) | Same as agent host, plus the tick runs routines (no `--waits-only`) |
| **Dashboard host** (e.g. `storm`, `tuxedo`, `airy`) | `enable = true;` (+ optional `app.enable`, `routines.enable`) | Same as agent host, plus the `all-my-agents` dashboard service (and Ama desktop app if `app.enable`) |

> **Do not install `ama` only via `environment.systemPackages`.** Without `agents.enable`, `routines.enable`, or `enable` in home-manager, `ama-routine-tick.timer` is never installed and the `linger` warning never runs. `ama wait` will fail (refusing to set a wait without an active tick timer), and `ama status` will flag the host with a `tick-timer-missing` warning.

Always set `services.all-my-agents.session` to match the machine name (the same `session` listed for the host in the dashboard's `config.yaml`).

Example for a headless fleet host (`agent-fleet/nix/home.nix`):

```nix
services.all-my-agents = {
  agents.enable = true;
  session = machine;
  routines.enable = machine == "agent-1";
};
```

## Required host setup (Linux / NixOS)

1. **User lingering (`linger = true`)**
   - Set `users.users.<user>.linger = true;` in NixOS.
   - Each agent runner is a transient `systemd --user` unit (`ama-agent-<session>_<id>.service`), and `ama-routine-tick.timer` is a user timer under `timers.target`. Without lingering, systemd kills every runner at the user's last logout and never starts the tick timer after a reboot.
   - `nix/module.nix` emits a NixOS evaluation warning if `linger` is off.

2. **SSH multiplexing headroom (`MaxSessions = 64`)**
   - Set `services.openssh.settings.MaxSessions = 64;` on every host that a dashboard connects to over SSH.
   - The dashboard shares one SSH control master per remote machine for `ama agent watch`, calls, transcript reads, streams, and live sync. OpenSSH's default (`10`) refuses sessions under normal use.
   - On the dashboard host, avoid putting `ControlPath none` in `~/.ssh/config` if tools other than `ama` expect multiplexing (`ama` itself passes `-o ControlPath=...` on the CLI, which overrides `~/.ssh/config`, so dashboard connections still share a master).

3. **Session environment variable (`AMA_SESSION`)**
   - Set `environment.sessionVariables.AMA_SESSION = config.networking.hostName;` (Linux) or `home.sessionVariables.AMA_SESSION = machine;` (macOS).
   - Ensures manual `ama agent start` / `ama wait list` calls in a shell target the machine's session instead of `"default"`.
   - Note: on an already-running Linux host, systemd's user manager only picks up new `environment.sessionVariables` after a reboot or `systemctl --user import-environment AMA_SESSION`.

4. **Harnesses and tools on the user manager's `PATH`**
   - The `all-my-agents` Nix package wraps `ama` with its own runtime dependencies (`bun`, `omni` / OmniSession, `rg`, `flock`, `tar`, GNU `coreutils`/`grep`/`findutils`, and `bwrap` on Linux).
   - Agent runners run under `systemd --user` and inherit the user manager's `PATH`. Make sure the harnesses you plan to run on that host are installed in the user's profile or system packages:
     - `claude`, `codex`, `agy` (Antigravity)
     - `pi` + its `questionnaire.ts` extension (if Pi agents or switches to Pi will run on the host)
     - `direnv`, `git`, `gh`, `jq` (runners call `direnv` automatically when a folder has an `.envrc`)

5. **Per-role configuration (`~/.config/all-my-agents/config.yaml`)**
   - **Dashboard host (`enable = true`):** link `~/.config/all-my-agents/config.yaml` and `~/.config/all-my-agents/snippets`. If exposed over Tailscale, configure `services.all-my-agents.tailnet` and `tailscale serve --bg --https=8443 4781`.
   - **Routines host (`routines.enable = true`):** provide `~/.config/all-my-agents/config.yaml` with `routines:` (Telegram `token-file` and `chat`, `dashboard` URL).
   - **Agent-only host:** no `config.yaml` is required for runners, `ama wait`, or `ama quota` (the dashboard pushes quota snapshots over SSH). Note that without a local `config.yaml` listing `machines:`, `ama agent ... --machine LABEL` and `ama wait ... --machine LABEL` cannot look up peers from that host, and dashboard HTTP commands (`ama agents`, `ama notes`, `ama logs`, `ama status`) require `--url` / `$AMA_URL`.

## Required host setup (macOS / nix-darwin)

- Import `inputs.all-my-agents.homeManagerModules.default` and set `enable = true` (or `agents.enable = true`) and `session = machine`.
- `launchd.agents.ama-routine-tick` runs in the user's GUI domain (active from login on).
- If another dashboard connects to the Mac over SSH, raise `MaxSessions` in `/etc/ssh/sshd_config` (macOS defaults to 10).

## Registering a new machine with dashboards

1. **SSH access from each dashboard host:** `ssh -o BatchMode=yes <host> ama --help` must succeed non-interactively with a pinned host key.
2. **Add the host to `machines:` in the dashboard's `config.yaml`:**
   ```yaml
   machines:
     - label: "agent-5"
       ssh: "agent-5"
       session: "agent-5"
   ```
   Remember to update **every** dashboard you use (for example both `~/configs/all-my-agents/config.linux.yaml` and `~/configs/all-my-agents/config.macos.yaml`, if the Mac has SSH access to the host).
3. **Live sync:** once a host has been deployed with a package that supports `ama live take`, connecting dashboards push the live commit automatically to `~/.local/state/all-my-agents/code/` and reload runners.
   - Changes to `nix/module.nix`, `nix/launcher.sh`, `src/runner/holder.ts`, Bun, or package dependencies are **not** carried by live sync — they require a Nix deploy (`just deploy HOST`, `just agent-fleet-deploy`, or `just switch-remote HOST`).
   - Old live snapshots under `~/.local/state/all-my-agents/code/` (and unreferenced `code/modules/<hash>/` folders) are pruned automatically after `live.snapshot-days` days (default `5`; `0` keeps only active and pointer-referenced snapshots). Pruning runs under `code/lock` after `ama live apply`/`undo`/`take` and periodically via `ama routine tick` (including `--waits-only` hosts); hosts without a `config.yaml` use the 5-day default.

## Post-deploy verification checklist

Run these checks on every newly installed or switched Linux host:

```sh
# 1. Lingering is enabled (runners and tick survive logout/reboot)
test "$(loginctl show-user "$USER" -p Linger --value)" = "yes"

# 2. The waits/routines tick timer is installed and active
systemctl --user is-active ama-routine-tick.timer

# 3. The tick targets the right session (and --waits-only if routines are off)
systemctl --user cat ama-routine-tick.service

# 4. SSH allows multiplexed dashboard connections
sudo sshd -T | grep -i '^maxsessions '

# 5. ama and expected harnesses are on the user manager's PATH
which ama claude codex agy omni direnv
```

Then from the dashboard host:

```sh
ama status
ama logs routines/<machine>
```

Confirm the host is `online`, its row appears under `Routines' timers` as `active`, and `ama status` shows no `tick-timer-missing` warning.
