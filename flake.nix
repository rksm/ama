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
          app = pkgs.callPackage ./nix/app.nix { all-my-agents = default; };
        in
        {
          inherit default omnisession app;
        }
      );

      overlays.default = final: _prev: {
        omnisession = final.callPackage ./nix/omnisession.nix { };
      };

      homeManagerModules.default = import ./nix/module.nix self;

      # `nix flake check` builds the default and app packages and checks that
      # ama serves the page and the app package has its expected files.
      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
        in
        {
          default = pkgs.callPackage ./nix/check.nix {
            all-my-agents = self.packages.${system}.default;
            omnisession = self.packages.${system}.omnisession;
          };
          # `nix flake check` does not build `packages` outputs on its own, so
          # this check builds `packages.<system>.app` and verifies its wrapper,
          # rollback symlink, and platform integration files.
          app = pkgs.runCommand "all-my-agents-app-check" { } (
            ''
              app=${self.packages.${system}.app}
              test -x "$app/libexec/all-my-agents/rollback"
              grep -F "AMA_APP" "$app/bin/ama"
              grep -F "AMA_BIN" "$app/bin/ama"
            ''
            + (
              if isDarwin then
                ''
                  bundle="$app/Applications/Ama.app"
                  test -x "$bundle/Contents/MacOS/Electron"
                  test -f "$bundle/Contents/Resources/app/bootstrap.js"
                  test -f "$bundle/Contents/Resources/app/preload.cjs"
                  test -f "$bundle/Contents/Resources/app/logic.js"
                  test -f "$bundle/Contents/Resources/app/package.json"
                  test -s "$bundle/Contents/Resources/ama.icns"
                  grep -F "<string>Ama</string>" "$bundle/Contents/Info.plist"
                  grep -F "<string>org.all-my-agents.ama</string>" "$bundle/Contents/Info.plist"
                  grep -F "<string>ama.icns</string>" "$bundle/Contents/Info.plist"
                  grep -F "<key>AMA_BIN</key>" "$bundle/Contents/Info.plist"
                  test -f "$bundle/Contents/_CodeSignature/CodeResources"
                ''
              else
                ''
                  grep -F "Exec=ama app" "$app/share/applications/ama.desktop"
                  test -s "$app/share/icons/hicolor/scalable/apps/ama.svg"
                ''
            )
            + ''
              touch "$out"
            ''
          );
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
