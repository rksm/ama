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
      hash = "sha256-x6fCdJVhddKimRg2B3YFaa/Z/Vo6vShNiDvHljsB0os=";
    };
    aarch64-linux = {
      target = "linux-aarch64";
      hash = "sha256-EEBIvsHIg6q7M7lvmw1xAxTlW6dUBFmb6dSe5lHUghU=";
    };
    aarch64-darwin = {
      target = "darwin-aarch64";
      hash = "sha256-EHJuX/bHW/rWMImtUuN2j3nt8N2hUHqYlJfOeK6q1B0=";
    };
  };
  source =
    sources.${stdenvNoCC.hostPlatform.system}
      or (throw "omnisession: unsupported system ${stdenvNoCC.hostPlatform.system}");
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "omnisession";
  version = "0.10.8";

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
