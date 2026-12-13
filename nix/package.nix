# ama: the launcher, which runs the live commit's snapshot with this Bun
# (BRIEF.org), and the package's own build, which it runs without one. The
# build is one executable, built like `just build`: the runner, the machine
# commands, the dashboard server, and its CLI. The service's ExecStopPost
# script comes along too.
{
  lib,
  stdenvNoCC,
  bun,
  makeWrapper,
  coreutils,
  gnugrep,
  findutils,
  flock,
  gnutar,
  ripgrep,
  omnisession,
  bubblewrap,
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
    name = "all-my-agents-node-modules-${lockHash}";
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
    outputHash = "sha256-JxQHCK6CrsdwEY8ZPNLi0sPMSB/MeMSNKXklbTNgDTU=";
  };
in
stdenvNoCC.mkDerivation {
  name = "all-my-agents";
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
    bun build src/main.ts --compile --production --outfile ama
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    install -D ama $out/libexec/all-my-agents/ama
    install -D ${./rollback.sh} $out/libexec/all-my-agents/rollback
    install -D ${./launchd-serve.sh} $out/libexec/all-my-agents/launchd-serve
    mkdir -p $out/bin
    substitute ${./launcher.sh} $out/bin/ama \
      --subst-var-by bun ${lib.getExe bun} \
      --subst-var-by build $out/libexec/all-my-agents/ama
    chmod +x $out/bin/ama
    # Transcript scripts use GNU options, including tail --pid and stat -c.
    # The live code's scripts and apply need readlink, flock, tar, and the
    # launcher's Bun, which the compiled build cannot stand in for. The
    # Antigravity harness switch runs `omni` on the agent's machine, so the
    # runner's own executable (`libexec/all-my-agents/ama`) gets this PATH too.
    # The session search (`ama agent search`) runs ripgrep on the agent's machine.
    # On Linux, Codex's sandbox looks for bwrap on PATH, and without it logs
    # an error at each start and runs its bundled copy.
    for program in $out/bin/ama $out/libexec/all-my-agents/ama $out/libexec/all-my-agents/rollback $out/libexec/all-my-agents/launchd-serve; do
      wrapProgram $program \
        --prefix PATH : ${
          lib.makeBinPath (
            [
              bun
              coreutils
              gnugrep
              findutils
              flock
              gnutar
              ripgrep
              omnisession
            ]
            ++ lib.optionals stdenvNoCC.hostPlatform.isLinux [ bubblewrap ]
          )
        }
    done
    runHook postInstall
  '';
  # The server and the page sit in a bundle at the end of the executable.
  # Stripping would cut the bundle off and leave a plain bun.
  dontStrip = true;
  meta = {
    description = "Runs coding agents on several machines, with a live web dashboard";
    mainProgram = "ama";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
