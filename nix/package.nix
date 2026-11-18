# The dashboard as one executable, built like `just build`.
{
  lib,
  stdenvNoCC,
  bun,
  makeWrapper,
  coreutils,
  gnugrep,
  findutils,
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
      bun install --frozen-lockfile --production --ignore-scripts --omit optional --no-progress
    '';
    installPhase = "cp -r node_modules $out";
    dontFixup = true;
    outputHashMode = "recursive";
    outputHash = "sha256-eQ+9tjiU3T1K02BSp7dbaHHo5wTCiO52XaLQDsvO6WE=";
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
  nativeBuildInputs = [
    bun
    makeWrapper
  ];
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
    # Transcript scripts use GNU options, including tail --pid and stat -c.
    wrapProgram $out/bin/herdr-dashboard \
      --prefix PATH : ${
        lib.makeBinPath [
          coreutils
          gnugrep
          findutils
        ]
      }
    ln -s herdr-dashboard $out/bin/ama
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
