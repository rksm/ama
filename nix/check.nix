# Starts the packaged executable and fetches the page and its script. The
# build sandbox has no agents and no systemd, so the server shows none, but it
# must still serve the page, and the CLI must read its empty view. This also
# catches a stripped executable.
{
  runCommand,
  curl,
  all-my-agents,
}:
runCommand "all-my-agents-check"
  {
    nativeBuildInputs = [
      curl
      all-my-agents
    ];
  }
  ''
    export HOME=$TMPDIR
    ama serve --port 4791 &
    url=http://127.0.0.1:4791
    curl -sSf --retry 30 --retry-connrefused --retry-delay 1 $url/ > page.html
    grep '<title>All My Agents</title>' page.html
    script=$(grep -o '<script[^>]* src="/[^"]*"' page.html | sed 's/.* src="//; s/"$//')
    curl -sSf "$url$script" -o script.js
    test -s script.js
    # The same executable is the CLI.
    ama agents --format json --url $url | grep '"total": 0'
    kill %1
    touch $out
  ''
