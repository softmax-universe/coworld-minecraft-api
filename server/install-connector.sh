#!/usr/bin/env bash
# Install the released gateway beside the server, preserving links and ledger.
# Usage: install-connector.sh <server-dir>. Needs Node.js 24 and npm.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$here/versions.env"
if [[ ! $CRAFTMAX_CONNECTOR_SHA256 =~ ^[0-9a-f]{64}$ ]]; then
  echo "Invalid CraftMax connector SHA-256 checksum." >&2
  exit 1
fi
server_dir="$(mkdir -p "$1" && cd "$1" && pwd)"
stage="$(mktemp -d "$server_dir/.connector-install.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
curl --retry 3 --max-time 600 -fsSL -o "$stage/connector.tgz" "$CRAFTMAX_CONNECTOR_URL"
printf '%s  %s
' "$CRAFTMAX_CONNECTOR_SHA256" "$stage/connector.tgz" | sha256sum -c -
# No extraction or npm lifecycle code runs before the checksum is verified.
npm install --prefix "$stage" --no-save --package-lock=false --omit=dev --no-audit --no-fund "$stage/connector.tgz"
node --input-type=module -e "await import(process.argv[2])" smoke-import "$stage/node_modules/craftmax-connector/connector/gateway/gateway.mjs"
gateway_dir="$server_dir/craftmax-gateway"
mkdir -p "$gateway_dir"
rm -rf "$gateway_dir/node_modules"
mv "$stage/node_modules" "$gateway_dir/node_modules"
install -m 0755 "$here/run-connector.sh" "$gateway_dir/run-connector.sh"
# Remove the former copied implementation, never its links.json or ledger.
rm -rf "$gateway_dir/upstream"
rm -f "$gateway_dir/gateway.mjs" "$gateway_dir/cogent.mjs" "$gateway_dir/package.json" "$gateway_dir/package-lock.json"
