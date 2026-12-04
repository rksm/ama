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
          app = pkgs.runCommand "all-my-agents-app-check"
            {
              nativeBuildInputs = pkgs.lib.optionals isDarwin [ pkgs.python3 ];
            }
            (
              ''
                app=${self.packages.${system}.app}
                test -x "$app/libexec/all-my-agents/rollback"
                test -x "$app/libexec/all-my-agents/launchd-serve"
                grep -F "AMA_APP" "$app/bin/ama"
              ''
              + (
                if isDarwin then
                  ''
                    bundle="$app/Applications/Ama.app"
                    appDir="$bundle/Contents/Resources/app"
                    test -x "$bundle/Contents/MacOS/Electron"
                    test -f "$bundle/Contents/Resources/app/bootstrap.js"
                    test -f "$bundle/Contents/Resources/app/preload.cjs"
                    test -f "$bundle/Contents/Resources/app/logic.js"
                    test -f "$bundle/Contents/Resources/app/package.json"
                    test -s "$bundle/Contents/Resources/ama.icns"
                    test ! -e "$bundle/Contents/Resources/default_app.asar"
                    test ! -e "$bundle/Contents/Resources/electron.icns"
                    python3 - "$bundle" <<'PY'
                    import glob, os, plistlib, sys

                    bundle = sys.argv[1]
                    with open(os.path.join(bundle, "Contents/Info.plist"), "rb") as f:
                        plist = plistlib.load(f)

                    assert plist["CFBundleName"] == "Ama", plist.get("CFBundleName")
                    assert plist["CFBundleDisplayName"] == "Ama", plist.get("CFBundleDisplayName")
                    assert plist["CFBundleIdentifier"] == "org.all-my-agents.ama", plist.get("CFBundleIdentifier")
                    assert plist["CFBundleIconFile"] == "ama.icns", plist.get("CFBundleIconFile")
                    assert plist["CFBundleExecutable"] == "Electron", plist.get("CFBundleExecutable")
                    assert "ElectronAsarIntegrity" not in plist
                    env = plist["LSEnvironment"]
                    assert env["MallocNanoZone"] == "0", env
                    assert "AMA_BIN" not in env, env

                    helpers = sorted(glob.glob(os.path.join(bundle, "Contents/Frameworks/*.app")))
                    assert helpers, "expected nested helper apps"
                    for helper in helpers:
                        with open(os.path.join(helper, "Contents/Info.plist"), "rb") as f:
                            hp = plistlib.load(f)
                        exe = os.path.join(helper, "Contents/MacOS", hp["CFBundleExecutable"])
                        assert os.path.isfile(exe) and os.access(exe, os.X_OK), exe

                    with open(os.path.join(bundle, "Contents/_CodeSignature/CodeResources"), "rb") as f:
                        resources = plistlib.load(f)
                    files2 = resources["files2"]
                    for name in (
                        "Resources/ama.icns",
                        "Resources/app/bootstrap.js",
                        "Resources/app/logic.js",
                        "Resources/app/package.json",
                        "Resources/app/preload.cjs",
                    ):
                        assert name in files2, f"missing sealed file: {name}"
                    for helper in helpers:
                        rel = os.path.relpath(helper, os.path.join(bundle, "Contents"))
                        assert rel in files2, f"missing sealed helper: {rel}"
                    PY
                    HOME=$TMPDIR "$app/bin/ama" app --settings --config "$TMPDIR/missing.yaml" | grep -F '"spellcheck"'
                  ''
                else
                  ''
                    appDir="$app/libexec/all-my-agents/app"
                    grep -F "Exec=ama app" "$app/share/applications/ama.desktop"
                    test -s "$app/share/icons/hicolor/scalable/apps/ama.svg"
                  ''
              )
              + ''
                # The bootstrap runs the ama that the app's package.json names.
                amaBin=$(sed -n 's/.*"ama":"\([^"]*\)".*/\1/p' "$appDir/package.json")
                test -x "$amaBin"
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
              # The session search's ripgrep, which the package puts on ama's PATH.
              pkgs.ripgrep
              self.packages.${system}.omnisession
            ];
          };
        }
      );
    };
}
