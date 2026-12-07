#!/usr/bin/env bash
# Install the host-owned adapter and the official AIDE SDK runtime together.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
server="$(cd "$1" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
platform=$(uname -s | tr "[:upper:]" "[:lower:]")
case "$platform/$(uname -m)" in
    linux/x86_64) arch=x64; node_sha=ace9fa104992ed0829642629c46ca7bd7fd6e76278cb96c958c4b387d29658ea ;;
    linux/aarch64|linux/arm64) arch=arm64; node_sha=734ff04fa7f8ed2e8a78d40cacf5ac3fc4515dac2858757cbab313eb483ba8a2 ;;
    darwin/arm64) arch=arm64; node_sha=25495ff85bd89e2d8a24d88566d7e2f827c6b0d3d872b2cebf75371f93fcb1fe ;;
    darwin/x86_64) arch=x64; node_sha=2526230ad7d922be82d4fdb1e7ee1e84303e133e3b4b0ec4c2897ab31de0253d ;;
    *) echo "Unsupported Node architecture" >&2; exit 1 ;;
esac
curl --retry 3 -fsSL "https://nodejs.org/dist/v24.14.1/node-v24.14.1-$platform-$arch.tar.gz" -o node.tar.gz
curl --retry 3 -fsSL https://github.com/softmax-universe/aide-sdk/releases/download/v0.5.1/softmax-universe-aide-0.5.1.tgz -o sdk.tgz
echo "$node_sha  node.tar.gz" | sha256sum -c -
echo '771edc99ccc37e29c6636a630a96e52e5d175893ec0381ff18e40a3acf0fb4af  sdk.tgz' | sha256sum -c -
tar xzf node.tar.gz "node-v24.14.1-$platform-$arch/bin/node"
tar xzf sdk.tgz package/dist/index.js package/package.json
# The live installer runs as root. Compile in its private staging directory,
# using verified inputs and fresh Paper libraries instead of the running world's classpath.
source "$here/../../versions.env"
mkdir -p paper/plugins
cp "$server/paper.jar" paper/
cp "$server/plugins/AuthMe.jar" paper/plugins/
echo "$PAPER_SHA256  paper/paper.jar" | sha256sum -c -
echo "$AUTHME_SHA512  paper/plugins/AuthMe.jar" | sha512sum -c -
(cd paper && java -Dpaperclip.patchonly=true -jar paper.jar)
"$here/build.sh" "$work/paper" "$work/CraftMax.jar"
install -d "$server/craftmax-runtime/sdk"
install -m 0755 "node-v24.14.1-$platform-$arch/bin/node" "$server/craftmax-runtime/node"
install -m 0644 package/dist/index.js package/package.json "$server/craftmax-runtime/sdk/"
install -m 0644 "$here/bridge.mjs" "$server/craftmax-runtime/"
install -m 0644 CraftMax.jar "$server/plugins/"
