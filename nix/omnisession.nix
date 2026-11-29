# OmniSession: local-first CLI for converting coding-agent sessions across
# harnesses. The ama runner uses `omni` for Antigravity harness switches, and
# Robert's NixOS and macOS configs install this same package so both share one
# version pin (`just update-omnisession`, also called by `just update-harnesses`).
{
  lib,
  stdenvNoCC,
  fetchurl,
}:
let
  sources = {
    x86_64-linux = {
      target = "linux-x86_64";
      hash = "sha256-atCEmmRCLo4tmw6V3JmuUIlhEKC5Ze9dOCXMyTUOycE=";
    };
    aarch64-linux = {
      target = "linux-aarch64";
      hash = "sha256-Ufrb+xJ9RKvU9kZi1fTCVPa+GBpFTN1hs6JnpqZeJoM=";
    };
    aarch64-darwin = {
      target = "darwin-aarch64";
      hash = "sha256-l2cDonQZM70jnyD8DCObY28sjzZBGIU3chgzsrNJZGA=";
    };
  };
  source =
    sources.${stdenvNoCC.hostPlatform.system}
      or (throw "omnisession: unsupported system ${stdenvNoCC.hostPlatform.system}");
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "omnisession";
  version = "0.10.7";

  src = fetchurl {
    url = "https://github.com/bvolpato/omnisession/releases/download/v${finalAttrs.version}/omni-${source.target}.tar.gz";
    inherit (source) hash;
  };
  sourceRoot = ".";

  dontConfigure = true;
  dontBuild = true;
  # Prebuilt static musl ELF on Linux and signed Mach-O on Darwin: leave untouched.
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 omni $out/bin/omni
    install -Dm644 LICENSE $out/share/licenses/omnisession/LICENSE
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR"
    OMNI_NO_UPDATE_CHECK=1 $out/bin/omni --version | grep -F "${finalAttrs.version}"
    runHook postInstallCheck
  '';

  meta = {
    description = "Find any coding-agent session and continue it in any agent";
    homepage = "https://github.com/bvolpato/omnisession";
    license = lib.licenses.mit;
    platforms = builtins.attrNames sources;
    mainProgram = "omni";
  };
})
