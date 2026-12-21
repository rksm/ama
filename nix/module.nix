# A home-manager module that runs the dashboard as a user service and puts
# ama on PATH, for the CLI and for the machine commands that start agents.
#
# The service takes codex and ssh from PATH on purpose: they must match
# Robert's Codex setup and his SSH config. NixOS gives user services a PATH
# with the user's profile and the system's packages, and a user service runs
# with Robert's HOME, so ssh reads ~/.ssh/config and codex reads ~/.codex
# like in a terminal.
self:
{
  config,
  lib,
  pkgs,
  ...
}@args:
let
  cfg = config.services.all-my-agents;
  command = [
    (lib.getExe cfg.package)
    "serve"
  ]
  ++ lib.cli.toCommandLineGNU { } {
    inherit (cfg) session port;
    config = cfg.configFile;
    tailnet-host = cfg.tailnet.host or null;
    tailnet-user = cfg.tailnet.user or null;
  };
  # The tick of the routines (ROUTINES.org, "The tick") and of the agents'
  # waits (`ama wait`). It runs through the launcher, so a live apply
  # changes it without a deploy. A machine whose routines are off runs only
  # the waits: the routines' repo syncs to every machine.
  tick = [
    (lib.getExe cfg.package)
    "routine"
    "tick"
  ]
  ++ lib.cli.toCommandLineGNU { } {
    inherit (cfg) session;
    waits-only = !cfg.routines.enable;
  };
  # launchd does not load the shell's PATH or its session variables.
  launchdPath = lib.concatStringsSep ":" [
    "${config.home.profileDirectory}/bin"
    "${config.home.homeDirectory}/.nix-profile/bin"
    "/run/current-system/sw/bin"
    "/nix/var/nix/profiles/default/bin"
    "/opt/homebrew/bin"
    "/usr/local/bin"
    "/usr/bin"
    "/bin"
    "/usr/sbin"
    "/sbin"
  ];
in
{
  options.services.all-my-agents = {
    enable = lib.mkEnableOption "All My Agents: ama and its dashboard";
    app.enable = lib.mkEnableOption "Ama, the Electron desktop app";
    package = lib.mkOption {
      type = lib.types.package;
      default =
        let
          packages = self.packages.${pkgs.stdenv.hostPlatform.system};
        in
        if cfg.app.enable then packages.app else packages.default;
      defaultText = lib.literalExpression "all-my-agents.packages.\${system}.\${if config.services.all-my-agents.app.enable then \"app\" else \"default\"}";
      description = "The all-my-agents package.";
    };
    # Null leaves the value to the dashboard and its own defaults.
    session = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "storm";
      description = "The session of this machine to follow. Null uses $AMA_SESSION, or else the session \"default\".";
    };
    port = lib.mkOption {
      type = lib.types.nullOr lib.types.port;
      default = null;
      description = "The port on 127.0.0.1. Null uses the dashboard's default, 4781.";
    };
    # A string, not a path: Nix would copy a path into the store, and edits to
    # the file would not reach the service.
    configFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/home/sample/all-my-agents.yaml";
      description = "The config file, which the dashboard reloads when it changes. A key that it leaves out keeps its default. Null uses ~/.config/all-my-agents/config.yaml, or that file under $XDG_CONFIG_HOME when set.";
    };
    # Apart from enable, so that a machine without a dashboard, such as
    # agent-1, can have routines.
    routines.enable = lib.mkEnableOption "the routines in the tick each minute, which runs the agents' waits without them too";
    # Apart from enable and routines.enable, so that a headless agent host
    # without a dashboard or routines (such as agent-2..5) still gets ama on
    # PATH, the linger warning, and the waits-only tick timer.
    agents.enable = lib.mkEnableOption "agent host without a dashboard or routines: ama on PATH, linger check, and the tick timer for agents' waits";
    # `tailscale serve` needs root or the Tailscale operator, so the host's
    # NixOS config runs it, not this module.
    tailnet = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.submodule {
          options = {
            host = lib.mkOption {
              type = lib.types.str;
              example = "storm.example.ts.net";
              description = "The name that `tailscale serve` answers on, with a port other than 443.";
            };
            user = lib.mkOption {
              type = lib.types.str;
              example = "robert@example.com";
              description = "The only Tailscale login that may use the dashboard.";
            };
          };
        }
      );
      default = null;
      description = "Also take requests that `tailscale serve` forwards from the tailnet. Null takes requests on 127.0.0.1 only.";
    };
  };

  config =
    let
      hasAgents = cfg.enable || cfg.routines.enable || cfg.agents.enable;
    in
    lib.mkMerge [
      (lib.mkIf hasAgents {
        # The same executable runs the CLI and the machine commands: `ama agents`,
        # `ama agent start`, and the routines' `ama routine webhook`.
        home.packages = [ cfg.package ];

        # Each agent's runner is a systemd user unit, and without lingering
        # systemd stops them all at the user's last logout, and starts the
        # routines' timer only at a login. Home-manager cannot turn lingering
        # on, so the module warns when NixOS leaves it off. On macOS a runner is
        # a launchd job of the user's Background domain, which needs nothing
        # here (BRIEF.org, "launchd and the Macs").
        warnings =
          let
            user = config.home.username;
          in
          lib.optional
            (
              pkgs.stdenv.hostPlatform.isLinux
              && args ? osConfig
              && (args.osConfig.users.users.${user}.linger or null) != true
            )
            "services.all-my-agents: lingering is off for ${user}, so every agent closes at the last logout, and the routines' tick runs only while ${user} is logged in. Set users.users.${user}.linger = true.";
      })

      (lib.mkIf cfg.enable {
        # The service starts and stops with the desktop session, because xdg-open
        # needs the session's WAYLAND_DISPLAY, DISPLAY, and XDG_CURRENT_DESKTOP.
        # A service keeps the environment that it started with, and with
        # lingering, default.target starts before the desktop exports them.
        systemd.user.services.all-my-agents = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit = {
            Description = "All My Agents";
            PartOf = [ "graphical-session.target" ];
            After = [ "graphical-session.target" ];
            # Each apply restarts the service, and a few applies within 10 s hit
            # systemd's default start limit, which then stops it for good.
            StartLimitIntervalSec = 0;
          };
          # The launcher runs the live commit from source, whose pages Bun serves
          # to the tailnet only in production mode (BRIEF.org, "The source and
          # the snapshots"). After a failed run, the rollback script turns the live commit
          # back to the last good one before the restart (BRIEF.org, "The server
          # across an apply").
          Service = {
            ExecStart = lib.escapeShellArgs command;
            Environment = [ "NODE_ENV=production" ];
            Restart = "on-failure";
            RestartSec = 5;
            ExecStopPost = "${cfg.package}/libexec/all-my-agents/rollback";
          };
          Install.WantedBy = [ "graphical-session.target" ];
        };

        # The wrapper starts the server and, on a failed exit, runs rollback so
        # code/current goes back to last-good before launchd restarts the job
        # (BRIEF.org, "The server across an apply").
        launchd.agents.all-my-agents = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [
              "${cfg.package}/libexec/all-my-agents/launchd-serve"
            ]
            ++ command;
            RunAtLoad = true;
            KeepAlive = true;
            ThrottleInterval = 5;
            WorkingDirectory = config.home.homeDirectory;
            EnvironmentVariables = {
              NODE_ENV = "production";
              PATH = launchdPath;
            }
            // lib.optionalAttrs (config.home.sessionVariables ? EDITOR) {
              inherit (config.home.sessionVariables) EDITOR;
            };
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/all-my-agents.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/all-my-agents.log";
          };
        };
      })

      # The routines' tick (ROUTINES.org, P2): one short process each minute that
      # does what is due and ends. A tick that runs when the next one is due
      # starts no second one: systemd starts no unit that runs, and launchd skips
      # the interval. Every machine with agents runs it, for their waits.
      (lib.mkIf hasAgents {
        # Lingering starts timers.target after a boot, without a login. A
        # calendar timer that elapsed during a sleep elapses once at the wake,
        # not once per missed minute (systemd.timer(5)). The tick checks once
        # after a time off by itself.
        systemd.user.timers.ama-routine-tick = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit.Description = "All My Agents: the routines' tick";
          Timer.OnCalendar = "minutely";
          Install.WantedBy = [ "timers.target" ];
        };
        systemd.user.services.ama-routine-tick = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit.Description = "All My Agents: the routines' tick";
          Service = {
            Type = "oneshot";
            ExecStart = lib.escapeShellArgs tick;
            # A oneshot service waits for ever by default, and a tick that hangs
            # would hold back every later one. launchd has no such limit, so on
            # macOS only the tick's own limits bound it.
            TimeoutStartSec = "15min";
            # The user manager logs a start and an end of each tick at the level
            # info, 4320 lines a day. Only failures and the tick's own output
            # reach the journal.
            LogLevelMax = "notice";
            SyslogLevel = "notice";
          };
        };

        # A job of the GUI domain, as home-manager loads every agent: it runs from
        # the login on, and after a reboot from the next login, which FileVault
        # asks for anyway. An empty calendar interval means each minute, and
        # launchd folds the minutes of a sleep into one start at the wake
        # (launchd.plist(5)).
        launchd.agents.ama-routine-tick = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = tick;
            StartCalendarInterval = [ { } ];
            WorkingDirectory = config.home.homeDirectory;
            EnvironmentVariables.PATH = launchdPath;
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/ama-routine-tick.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/ama-routine-tick.log";
          };
        };
      })
    ];
}
