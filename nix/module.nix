# A home-manager module that runs the dashboard as a systemd user service
# and puts its executable, with the CLI, on PATH.
#
# The service takes herdr, codex, and ssh from PATH on purpose: they must
# match Robert's running Herdr, his Codex setup, and his SSH config. NixOS
# gives user services a PATH with the user's profile and the system's
# packages, and a user service runs with Robert's HOME, so ssh reads
# ~/.ssh/config and codex reads ~/.codex like in a terminal.
self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.herdr-dashboard;
in
{
  options.services.herdr-dashboard = {
    enable = lib.mkEnableOption "the Herdr dashboard";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalExpression "herdr-dashboard.packages.\${system}.default";
      description = "The herdr-dashboard package.";
    };
    # Null leaves the value to the dashboard and its own defaults.
    session = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "storm";
      description = "The local Herdr session to follow. Null uses Herdr's own choice.";
    };
    port = lib.mkOption {
      type = lib.types.nullOr lib.types.port;
      default = null;
      description = "The port on 127.0.0.1. Null uses the dashboard's default, 4780.";
    };
    effort = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "none";
      description = "The Codex reasoning effort for summaries. Null uses the dashboard's default.";
    };
    # A string, not a path: Nix would copy a path into the store, and edits to
    # the file would not reach the service.
    configFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/home/sample/projects/ai/herdr-dashboard/config.yaml";
      description = "The config file, which the dashboard reloads when it changes. Null uses config.yaml in the service's working directory, the home directory.";
    };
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

  config = lib.mkIf cfg.enable {
    # The same executable runs the CLI for agents: `herdr-dashboard agents`.
    home.packages = [ cfg.package ];

    systemd.user.services.herdr-dashboard = {
      Unit.Description = "Herdr dashboard";
      Service = {
        ExecStart = lib.escapeShellArgs (
          [ (lib.getExe cfg.package) ]
          ++ lib.cli.toCommandLineGNU { } {
            inherit (cfg) session port effort;
            config = cfg.configFile;
            tailnet-host = cfg.tailnet.host or null;
            tailnet-user = cfg.tailnet.user or null;
          }
        );
        Restart = "on-failure";
        RestartSec = 5;
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
