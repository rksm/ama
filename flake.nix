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
        in
        {
          default = pkgs.callPackage ./nix/package.nix { inherit omnisession; };
          inherit omnisession;
        }
      );

      overlays.default = final: _prev: {
        omnisession = final.callPackage ./nix/omnisession.nix { };
      };

      homeManagerModules.default = import ./nix/module.nix self;

      # `nix flake check` builds the package and checks that it serves the page.
      checks = forAllSystems (system: {
        default = nixpkgs.legacyPackages.${system}.callPackage ./nix/check.nix {
          all-my-agents = self.packages.${system}.default;
          omnisession = self.packages.${system}.omnisession;
        };
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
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
