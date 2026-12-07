#!/usr/bin/env bash
# Download the pinned Paper server and plugins into a server directory
# and copy the shared config files next to them. Used by install.sh on the
# EC2 box and by local/Dockerfile, so both run the same files.
#
# Usage: fetch.sh <server-dir>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
server_dir="$1"
# shellcheck source=versions.env
source "$here/versions.env"

mkdir -p "$server_dir/plugins"

# A download that stalls fails in ten minutes, and is not waited for.
curl() { command curl --retry 3 --max-time 600 "$@"; }

curl -fsSL -o "$server_dir/paper.jar" "$PAPER_URL"
echo "$PAPER_SHA256  $server_dir/paper.jar" | sha256sum -c -

curl -fsSL -o "$server_dir/plugins/AuthMe.jar" "$AUTHME_URL"
echo "$AUTHME_SHA512  $server_dir/plugins/AuthMe.jar" | sha512sum -c -

# AgentBlocks: the release jar, or the one build.sh made in this checkout. Either way it must match the pinned sha256.
agentblocks_local="$here/plugins/agent-blocks/build/AgentBlocks.jar"
if [[ -f "$agentblocks_local" ]]; then
  cp "$agentblocks_local" "$server_dir/plugins/AgentBlocks.jar"
else
  curl -fsSL -o "$server_dir/plugins/AgentBlocks.jar" "$AGENTBLOCKS_URL"
fi
echo "$AGENTBLOCKS_SHA256  $server_dir/plugins/AgentBlocks.jar" | sha256sum -c -

curl -fsSL -o "$server_dir/plugins/SimpleSpectate.jar" "$SIMPLESPECTATE_URL"
echo "$SIMPLESPECTATE_SHA512  $server_dir/plugins/SimpleSpectate.jar" | sha512sum -c -

"$here/plugins/craftmax/install.sh" "$server_dir"

cp -R "$here/config/." "$server_dir/"
cp "$here/start.sh" "$server_dir/start.sh"
chmod +x "$server_dir/start.sh"
