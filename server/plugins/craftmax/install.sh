#!/usr/bin/env bash
# Install the host-owned adapter.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
server="$(cd "$1" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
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
install -m 0644 CraftMax.jar "$server/plugins/"
