{
  description = "all-my-agents: runs coding agents on several machines, with a live web dashboard and the CLI ama";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  # The harnesses that the runners start: Claude Code, Codex, Pi, and
  # Antigravity. The checks passed with this lock's versions, and Robert's
  # NixOS configs follow it (just update-harnesses). It keeps its own nixpkgs,
  # so each package is the one that numtide's cache holds.
  inputs.llm-agents.url = "github:numtide/llm-agents.nix";

  outputs =
    { self, nixpkgs, ... }:
    let
      forAllSystems = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          omnisession = pkgs.callPackage ./nix/omnisession.nix { };
          default = pkgs.callPackage ./nix/package.nix { inherit omnisession; };
        in
        {
          inherit default omnisession;
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          app = pkgs.callPackage ./nix/app.nix { all-my-agents = default; };
        }
      );

      overlays.default = final: _prev: {
        omnisession = final.callPackage ./nix/omnisession.nix { };
      };

      homeManagerModules.default = import ./nix/module.nix self;

      # `nix flake check` builds the package (and the app package on Linux)
      # and checks that ama serves the page.
      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.callPackage ./nix/check.nix {
            all-my-agents = self.packages.${system}.default;
            omnisession = self.packages.${system}.omnisession;
          };
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          app = pkgs.runCommand "all-my-agents-app-check" { } ''
            app=${self.packages.${system}.app}
            test -x "$app/bin/ama"
            test -x "$app/libexec/all-my-agents/ama-app"
            test -x "$app/libexec/all-my-agents/rollback"
            test -f "$app/libexec/all-my-agents/app/package.json"
            test -f "$app/libexec/all-my-agents/app/bootstrap.js"
            test -f "$app/libexec/all-my-agents/app/preload.cjs"
            test -f "$app/libexec/all-my-agents/app/logic.js"
            test -f "$app/share/applications/ama.desktop"
            test -f "$app/share/icons/hicolor/scalable/apps/ama.svg"
            grep -F "AMA_APP" "$app/bin/ama"
            grep -F "Exec=ama app" "$app/share/applications/ama.desktop"
            touch "$out"
          '';
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            # Installing the `electron` dev dependency for types must never
            # download Electron's binary; nixpkgs provides electron_45.
            ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
            # herdr, codex, and ssh come from the system on purpose: they must
            # match Robert's running Herdr, his Codex login, and his SSH config.
            packages = [
              pkgs.bun
              pkgs.just
              pkgs.typescript
              pkgs.biome
              # For just install. macOS has no flock of its own.
              pkgs.flock
              self.packages.${system}.omnisession
            ];
          };
        }
      );
    };
}
