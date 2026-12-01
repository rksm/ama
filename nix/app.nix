# Ama: the Electron desktop app of all-my-agents on Linux (APP.org,
# "Packaging"). Builds bootstrap.js, preload.cjs, and the packaged logic.js
# with Bun, wraps electron_45, adds the desktop entry and SVG icon, and wraps
# the default package's bin/ama with AMA_APP pointing at the app executable.
# The default package stays without Chromium.
{
  lib,
  stdenvNoCC,
  bun,
  electron_45,
  makeWrapper,
  writeText,
  all-my-agents,
}:
let
  fs = lib.fileset;

  appPackageJson = builtins.toJSON {
    name = "ama";
    productName = "Ama";
    version = "0.0.0";
    type = "module";
    main = "bootstrap.js";
  };

  desktopEntry = ''
    [Desktop Entry]
    Type=Application
    Name=Ama
    Comment=All My Agents desktop app
    Exec=ama app
    Icon=ama
    Terminal=false
    Categories=Development;
    StartupWMClass=ama
  '';
in
stdenvNoCC.mkDerivation {
  name = "all-my-agents-app";
  src = fs.toSource {
    root = ../.;
    fileset = fs.unions [
      ../src
      ../package.json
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
    bun build src/app/bootstrap.ts --target node --format esm --external electron --outfile bootstrap.js
    bun build src/app/preload.ts --target node --format cjs --external electron --outfile preload.cjs
    bun build src/app/logic.ts --target node --format esm --external electron --outfile logic.js
    # Extract the exact SVG that the server serves at /icon.svg so the desktop
    # icon stays in sync with the dashboard without duplicating it.
    bun -e '
      const src = await Bun.file("src/server/server.ts").text();
      const match = src.match(/const ICON = `(<svg[\s\S]*?<\/svg>)`/);
      if (!match) {
        console.error("could not find ICON SVG in src/server/server.ts");
        process.exit(1);
      }
      await Bun.write("ama.svg", match[1] + "\n");
    '
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    appDir="$out/libexec/all-my-agents/app"
    mkdir -p "$appDir" "$out/bin" "$out/share/applications" "$out/share/icons/hicolor/scalable/apps"

    install -m 644 bootstrap.js "$appDir/bootstrap.js"
    install -m 644 preload.cjs "$appDir/preload.cjs"
    install -m 644 logic.js "$appDir/logic.js"
    install -m 644 ${writeText "ama-package.json" "${appPackageJson}\n"} "$appDir/package.json"

    makeWrapper ${lib.getExe electron_45} "$out/libexec/all-my-agents/ama-app" \
      --add-flags "$appDir"

    # Keep the default package's libexec files (such as rollback, which the
    # home-manager systemd service runs in ExecStopPost) reachable under $out.
    ln -s ${all-my-agents}/libexec/all-my-agents/ama "$out/libexec/all-my-agents/ama"
    ln -s ${all-my-agents}/libexec/all-my-agents/rollback "$out/libexec/all-my-agents/rollback"

    makeWrapper ${all-my-agents}/bin/ama "$out/bin/ama" \
      --set AMA_APP "$out/libexec/all-my-agents/ama-app"

    install -m 644 ${writeText "ama.desktop" desktopEntry} "$out/share/applications/ama.desktop"
    install -m 644 ama.svg "$out/share/icons/hicolor/scalable/apps/ama.svg"
    runHook postInstall
  '';
  meta = {
    description = "All My Agents with the Ama Electron desktop app";
    mainProgram = "ama";
    platforms = lib.platforms.linux;
  };
}
