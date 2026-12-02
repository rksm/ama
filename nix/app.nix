# Ama: the Electron desktop app of all-my-agents (BRIEF.org, "Packaging of the desktop app").
# Builds bootstrap.js, preload.cjs, and the packaged logic.js with Bun, wraps
# electron_45 on Linux or builds Applications/Ama.app on macOS, adds the
# dashboard's icon, and wraps the default package's bin/ama with AMA_APP
# pointing at the app executable. The default package stays without Chromium.
{
  lib,
  stdenvNoCC,
  bun,
  electron_45,
  makeWrapper,
  writeText,
  all-my-agents,
  librsvg,
  libicns,
  python3,
  rcodesign,
}:
let
  fs = lib.fileset;
  isDarwin = stdenvNoCC.hostPlatform.isDarwin;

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
  ]
  ++ lib.optionals isDarwin [
    librsvg
    libicns
    python3
    rcodesign
  ];
  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    bun build src/app/bootstrap.ts --target node --format esm --external electron --outfile bootstrap.js
    bun build src/app/preload.ts --target node --format cjs --external electron --outfile preload.cjs
    bun build src/app/logic.ts --target node --format esm --external electron --outfile logic.js
  ''
  + lib.optionalString isDarwin ''
    for size in 16 32 128 256 512 1024; do
      rsvg-convert -w "$size" -h "$size" src/server/icon.svg -o "icon-$size.png"
    done
    png2icns ama.icns icon-16.png icon-32.png icon-128.png icon-256.png icon-512.png icon-1024.png
  ''
  + ''
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/libexec/all-my-agents"

    # Keep the default package's rollback and launchd wrapper scripts reachable
    # under $out, since the home-manager service runs them.
    ln -s ${all-my-agents}/libexec/all-my-agents/rollback "$out/libexec/all-my-agents/rollback"
    ln -s ${all-my-agents}/libexec/all-my-agents/launchd-serve "$out/libexec/all-my-agents/launchd-serve"
  ''
  + (
    if isDarwin then
      ''
        app="$out/Applications/Ama.app"
        appDir="$app/Contents/Resources/app"
        mkdir -p "$out/Applications"
        cp -a "${electron_45.dist}/Electron.app" "$app"
        chmod -R u+w "$app"

        rm -f "$app/Contents/Resources/default_app.asar" "$app/Contents/Resources/electron.icns"
        mkdir -p "$appDir"
        install -m 644 bootstrap.js "$appDir/bootstrap.js"
        install -m 644 preload.cjs "$appDir/preload.cjs"
        install -m 644 logic.js "$appDir/logic.js"
        install -m 644 ${writeText "ama-package.json" "${appPackageJson}\n"} "$appDir/package.json"
        install -m 644 ama.icns "$app/Contents/Resources/ama.icns"

        python3 - "$app" "${all-my-agents}/bin/ama" <<'PY'
        import glob, os, plistlib, sys

        app, ama_bin = sys.argv[1], sys.argv[2]
        plist_path = os.path.join(app, "Contents/Info.plist")
        with open(plist_path, "rb") as f:
            plist = plistlib.load(f)

        plist["CFBundleName"] = "Ama"
        plist["CFBundleDisplayName"] = "Ama"
        plist["CFBundleIdentifier"] = "org.all-my-agents.ama"
        plist["CFBundleIconFile"] = "ama.icns"
        plist.pop("ElectronAsarIntegrity", None)

        env = dict(plist.get("LSEnvironment") or {})
        env["AMA_BIN"] = ama_bin
        plist["LSEnvironment"] = env

        with open(plist_path, "wb") as f:
            plistlib.dump(plist, f)

        # Electron's helper bundles omit CFBundleExecutable, which Apple's
        # codesign infers from CFBundleName but rcodesign requires explicitly
        # to seal each nested helper app in CodeResources.
        for helper_plist in sorted(
            glob.glob(os.path.join(app, "Contents/Frameworks/*.app/Contents/Info.plist"))
        ):
            with open(helper_plist, "rb") as f:
                hp = plistlib.load(f)
            if "CFBundleExecutable" not in hp:
                hp["CFBundleExecutable"] = hp["CFBundleName"]
                with open(helper_plist, "wb") as f:
                    plistlib.dump(hp, f)
        PY

        rcodesign sign "$app"

        makeWrapper ${all-my-agents}/bin/ama "$out/bin/ama" \
          --set AMA_APP "$app/Contents/MacOS/Electron" \
          --set-default AMA_BIN "${all-my-agents}/bin/ama"
      ''
    else
      ''
        appDir="$out/libexec/all-my-agents/app"
        mkdir -p "$appDir" "$out/share/applications" "$out/share/icons/hicolor/scalable/apps"

        install -m 644 bootstrap.js "$appDir/bootstrap.js"
        install -m 644 preload.cjs "$appDir/preload.cjs"
        install -m 644 logic.js "$appDir/logic.js"
        install -m 644 ${writeText "ama-package.json" "${appPackageJson}\n"} "$appDir/package.json"

        makeWrapper ${lib.getExe electron_45} "$out/libexec/all-my-agents/ama-app" \
          --add-flags "$appDir"

        makeWrapper ${all-my-agents}/bin/ama "$out/bin/ama" \
          --set AMA_APP "$out/libexec/all-my-agents/ama-app" \
          --set-default AMA_BIN "${all-my-agents}/bin/ama"

        install -m 644 ${writeText "ama.desktop" desktopEntry} "$out/share/applications/ama.desktop"
        install -m 644 src/server/icon.svg "$out/share/icons/hicolor/scalable/apps/ama.svg"
      ''
  )
  + ''
    runHook postInstall
  '';
  # On macOS, fixups must not strip or alter the signed Ama.app bundle.
  dontFixup = isDarwin;
  meta = {
    description = "All My Agents with the Ama Electron desktop app";
    mainProgram = "ama";
    platforms = lib.platforms.linux ++ [ "aarch64-darwin" ];
  };
}
