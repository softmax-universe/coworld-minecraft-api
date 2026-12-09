#!/usr/bin/env bash
# Install the CraftMax gateway (craftmax-gateway/gateway.mjs) into a server
# directory, beside what fetch.sh put there. Needs Node.js 24 and npm. Used by
# install.sh on the EC2 box, by local/Dockerfile, and by the eval image, whose
# helper suite runs the gateway beside its private server.
#
# Usage: fetch-gateway.sh <server-dir>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
server_dir="$1"
# shellcheck source=versions.env
source "$here/versions.env"

curl() { command curl --retry 3 --max-time 600 "$@"; }

# This repo's program, the parts of softmax-universe/craftmax it runs, and its
# npm packages: the two craftmax needs, and the AIDE SDK, which package-lock.json
# pins to a release of softmax-universe/aide-sdk by checksum. links.json, which the gateway writes, stays.
gateway_dir="$server_dir/craftmax-gateway"
source_tar="$(mktemp)"
curl -fsSL -o "$source_tar" "$CRAFTMAX_SOURCE_URL"
echo "$CRAFTMAX_SOURCE_SHA256  $source_tar" | sha256sum -c -
rm -rf "$gateway_dir/upstream" "$gateway_dir/node_modules"
mkdir -p "$gateway_dir/upstream"
source_root="craftmax-$CRAFTMAX_SOURCE_COMMIT"
tar -xzf "$source_tar" -C "$gateway_dir/upstream" --strip-components=1 \
  "$source_root/connector" "$source_root/driver/src" "$source_root/minds" "$source_root/sdk/js" \
  "$source_root/spec" "$source_root/LICENSE"
rm -f "$source_tar"
cp "$here/craftmax-gateway/gateway.mjs" "$here/craftmax-gateway/cogent.mjs" "$here/craftmax-gateway/package.json" "$here/craftmax-gateway/package-lock.json" "$gateway_dir/"
(cd "$gateway_dir" && npm ci --omit=dev --no-audit --no-fund)
# The connector imports craftmax's own JavaScript SDK by package name. In its
# repo that is a link to sdk/js, which carries a copy of the wire contract
# that its build step makes. Both are done here by hand: the build step also
# generates TypeScript types, which need the driver's dependencies.
mkdir -p "$gateway_dir/upstream/sdk/js/spec" "$gateway_dir/node_modules/@softmax"
cp -R "$gateway_dir/upstream/spec/v0.1" "$gateway_dir/upstream/sdk/js/spec/v0.1"
ln -s ../../upstream/sdk/js "$gateway_dir/node_modules/@softmax/craftmax-client"
