#!/usr/bin/env bash
# Builds SoftmaxLink.jar for Java 25 (matching server/plugins/agent-blocks/build.sh).
#   server/plugins/softmax-link/build.sh -> server/plugins/softmax-link/build/SoftmaxLink.jar
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../versions.env
source "$here/../../versions.env"
java="${JAVA_HOME:+$JAVA_HOME/bin/}java"
javac="${JAVA_HOME:+$JAVA_HOME/bin/}javac"
jar="${JAVA_HOME:+$JAVA_HOME/bin/}jar"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

paper="${PAPER_JAR:-$work/paper.jar}"
[[ -f "$paper" ]] || curl -fsSL -o "$paper" "$PAPER_URL"
[[ "$(sha256 "$paper")" == "$PAPER_SHA256" ]] || { echo "paper.jar does not match PAPER_SHA256" >&2; exit 1; }

mkdir -p "$work/paper" && cp "$paper" "$work/paper/paper.jar"
(cd "$work/paper" && "$java" -Dpaperclip.patchonly=true -jar paper.jar >"$work/paper.log" 2>&1) || { tail -20 "$work/paper.log" >&2; exit 1; }
shopt -s globstar nullglob
jars=("$work"/paper/libraries/**/*.jar "$work"/paper/versions/*/paper-*.jar)
cp_path="$(IFS=:; echo "${jars[*]}")"

mkdir -p "$work/classes" "$here/build"
"$javac" --release 25 -nowarn -cp "$cp_path" -d "$work/classes" "$here"/src/softmax/link/*.java
cp "$here/plugin.yml" "$here/config.yml" "$work/classes/"
out="$here/build/SoftmaxLink.jar"
"$jar" --create --file "$out" --date=2026-01-01T00:00:00Z -C "$work/classes" .

major="$("${JAVA_HOME:+$JAVA_HOME/bin/}javap" -v -cp "$out" softmax.link.SoftmaxLink | awk '/major version/ {print $3}')"
[[ "$major" == 69 ]] || { echo "class major version is $major, expected 69 (Java 25)" >&2; exit 1; }
echo "built $out (class major version $major)"
echo "sha256 $(sha256 "$out")"
