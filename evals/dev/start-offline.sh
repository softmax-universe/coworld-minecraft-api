#!/usr/bin/env bash
# Start the server from the image's template once and kill it, to prove that
# an eval's server has every file it needs. Run it in a container with no
# network, on the finished image or on the Dockerfile's `template` stage:
#
#   docker run --rm --network none --entrypoint bash <image> /app/evals/dev/start-offline.sh
#
# It fails if the server is not up within START_LIMIT_SECONDS (default 300),
# or if a plugin did not load.
set -euo pipefail

template="${EVAL_SERVER_TEMPLATE:-/opt/eval/template}"
limit="${START_LIMIT_SECONDS:-300}"
[[ -f "$template/.ready" ]] || { echo "$template holds no finished server template"; exit 1; }

work="$(mktemp -d)"
cp -R "$template/." "$work"
cd "$work"
# A flat world, as an eval's server has: it is made in seconds.
printf 'level-type=minecraft\\:flat\ngenerate-structures=false\n' >> server.properties

MC_HEAP=1G ./start.sh > server.log 2>&1 &
server=$!
# The world is thrown away, so the server is killed, as an eval kills it.
trap 'kill -9 "$server" 2>/dev/null || true; rm -rf "$work"' EXIT

for ((waited = 0; waited < limit; waited += 2)); do
  if grep -q 'Done (' server.log || ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep 2
done

fail() {
  tail -80 server.log
  echo "FAILED: $1"
  exit 1
}
grep -q 'Done (' server.log || fail "the server was not up after ${waited} seconds"
if grep -E 'Could not load|Error resolving libraries|Error occurred while enabling' server.log; then
  fail 'a plugin did not load'
fi
for plugin in AuthMe AgentBlocks SimpleSpectate CraftMax; do
  grep -q "Enabling ${plugin} " server.log || fail "${plugin} was not enabled"
done
echo "the server started with no network in about ${waited} seconds: $(grep 'Done (' server.log)"
