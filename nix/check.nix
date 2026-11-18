# Starts the packaged executable and fetches the page and its script. Herdr
# is missing in the build sandbox, so the server shows no agents, but it
# must still serve the page, and the CLI must read its empty view. This also
# catches a stripped executable.
{
  runCommand,
  curl,
  herdr-dashboard,
}:
runCommand "herdr-dashboard-check"
  {
    nativeBuildInputs = [
      curl
      herdr-dashboard
    ];
  }
  ''
    export HOME=$TMPDIR
    herdr-dashboard --port 4791 &
    url=http://127.0.0.1:4791
    curl -sSf --retry 30 --retry-connrefused --retry-delay 1 $url/ > page.html
    grep '<title>Herdr Agents</title>' page.html
    script=$(grep -o '<script[^>]* src="/[^"]*"' page.html | sed 's/.* src="//; s/"$//')
    curl -sSf "$url$script" -o script.js
    test -s script.js
    # The same executable is the CLI.
    herdr-dashboard agents --format json --url $url > agents.json
    grep '"total": 0' agents.json
    ama agents --format json --url $url | grep '"total": 0'
    kill %1
    touch $out
  ''
