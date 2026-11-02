# The dashboard as one executable, built like `just build`.
{
  lib,
  stdenvNoCC,
  bun,
}:
let
  fs = lib.fileset;

  # The runtime dependencies from bun.lock. A fixed-output derivation may use
  # the network, and its hash pins the result. Nix reuses a fixed-output path
  # that already exists, so the name carries a hash of bun.lock: a changed
  # lockfile always installs again, and a changed result fails on the hash.
  # When it fails, put the hash that Nix reports into outputHash.
  # lessismore: one hash for all systems. Revisit when a runtime dependency
  # installs different files per platform.
  lockHash = builtins.substring 0 12 (builtins.hashFile "sha256" ../bun.lock);
  nodeModules = stdenvNoCC.mkDerivation {
    name = "herdr-dashboard-node-modules-${lockHash}";
    src = fs.toSource {
      root = ../.;
      fileset = fs.unions [
        ../package.json
        ../bun.lock
      ];
    };
    nativeBuildInputs = [ bun ];
    buildPhase = ''
      export HOME=$TMPDIR
      bun install --frozen-lockfile --production --ignore-scripts --no-progress
    '';
    installPhase = "cp -r node_modules $out";
    dontFixup = true;
    outputHashMode = "recursive";
    outputHash = "sha256-4BPWAPpQRELUdtrtLx8eBS/ZpS5k5eR7/7ev6S8MbNU=";
  };
in
stdenvNoCC.mkDerivation {
  name = "herdr-dashboard";
  src = fs.toSource {
    root = ../.;
    fileset = fs.unions [
      ../src
      ../package.json
      ../bun.lock
      ../tsconfig.json
    ];
  };
  nativeBuildInputs = [ bun ];
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    # A copy, not a link: Bun resolves a package's own imports from its real
    # path, and a store path has no node_modules folder above the packages.
    cp -r ${nodeModules} node_modules
    bun build src/main.ts --compile --production --outfile herdr-dashboard
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    install -D herdr-dashboard $out/bin/herdr-dashboard
    runHook postInstall
  '';
  # The server and the page sit in a bundle at the end of the executable.
  # Stripping would cut the bundle off and leave a plain bun.
  dontStrip = true;
  meta = {
    description = "A live web dashboard of Herdr workspaces and coding agents";
    mainProgram = "herdr-dashboard";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
