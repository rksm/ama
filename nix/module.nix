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
  };

  config = lib.mkIf cfg.enable {
    # The same executable runs the CLI for agents: `herdr-dashboard agents`.
    home.packages = [ cfg.package ];

    systemd.user.services.herdr-dashboard = {
      Unit.Description = "Herdr dashboard";
      Service = {
        ExecStart = lib.escapeShellArgs (
          [ (lib.getExe cfg.package) ] ++ lib.cli.toCommandLineGNU { } { inherit (cfg) session port effort; }
        );
        Restart = "on-failure";
        RestartSec = 5;
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
