#!/usr/bin/env bash
# Builds AgentBlocks.jar for the server's Java (Corretto 25): javac --release 25 against the Paper jar that
# fetch.sh pins (versions.env), so the result runs on Java 25 even when built with a newer JDK.
#   server/plugins/agent-blocks/build.sh            -> server/plugins/agent-blocks/build/AgentBlocks.jar
# Needs a JDK 25 or newer on PATH (or JAVA_HOME), curl, and network for Paper's libraries. The jar is reproducible
# for one toolchain (fixed timestamps); its sha256 is printed and is what versions.env pins for the release asset.
# Set PAPER_JAR=/path/to/paper.jar to reuse an already downloaded Paper (it is still checked against PAPER_SHA256).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../versions.env
source "$here/../../versions.env"
java="${JAVA_HOME:+$JAVA_HOME/bin/}java"; javac="${JAVA_HOME:+$JAVA_HOME/bin/}javac"; jar="${JAVA_HOME:+$JAVA_HOME/bin/}jar"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

paper="${PAPER_JAR:-$work/paper.jar}"
[[ -f "$paper" ]] || curl -fsSL -o "$paper" "$PAPER_URL"
[[ "$(sha256 "$paper")" == "$PAPER_SHA256" ]] || { echo "paper.jar does not match PAPER_SHA256" >&2; exit 1; }

# Paper's bundler unpacks the server jar and its libraries (the compile classpath) and exits.
mkdir -p "$work/paper" && cp "$paper" "$work/paper/paper.jar"
(cd "$work/paper" && "$java" -Dpaperclip.patchonly=true -jar paper.jar >"$work/paper.log" 2>&1) || { tail -20 "$work/paper.log" >&2; exit 1; }
cp_path="$(find "$work/paper/libraries" -name '*.jar' | tr '\n' ':')$(ls "$work"/paper/versions/*/paper-*.jar | head -1)"

mkdir -p "$work/classes" "$here/build"
"$javac" --release 25 -nowarn -cp "$cp_path" -d "$work/classes" "$here"/src/softmax/agentblocks/*.java
cp "$here/plugin.yml" "$here/config.yml" "$work/classes/"
out="$here/build/AgentBlocks.jar"
# Fixed entry timestamps make the jar byte-identical across runs of the same toolchain.
"$jar" --create --file "$out" --date=2026-01-01T00:00:00Z -C "$work/classes" .

major="$("${JAVA_HOME:+$JAVA_HOME/bin/}javap" -v -cp "$out" softmax.agentblocks.AgentBlocks | awk '/major version/ {print $3}')"
[[ "$major" == 69 ]] || { echo "class major version is $major, expected 69 (Java 25)" >&2; exit 1; }
echo "built $out (class major version $major)"
echo "sha256 $(sha256 "$out")"
