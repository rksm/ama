{
  description = "herdr-dashboard: a live web dashboard of Herdr workspaces and coding agents";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      forAllSystems = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    {
      # Placeholder: step 7 of BRIEF.org adds packages.default here, with a
      # fixed-output derivation for node_modules if the project has runtime
      # dependencies by then, and homeManagerModules.default.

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
            ];
          };
        }
      );
    };
}
