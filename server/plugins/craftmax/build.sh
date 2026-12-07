#!/usr/bin/env bash
# Compile against the exact patched Paper distribution and AuthMe used at runtime.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
paper_dir="$(cd "$1" && pwd)"
output="$2"
classes="$(mktemp -d)"
trap 'rm -rf "$classes"' EXIT
if command -v find >/dev/null; then
    classpath=$(find "$paper_dir/libraries" "$paper_dir/versions" -name '*.jar' | paste -sd: -)
else
    shopt -s globstar nullglob
    jars=("$paper_dir"/libraries/**/*.jar "$paper_dir"/versions/*/*.jar)
    classpath=$(IFS=:; echo "${jars[*]}")
fi
classpath="$classpath:$paper_dir/plugins/AuthMe.jar"
javac --release 25 -proc:none -cp "$classpath" -d "$classes" "$here"/src/softmax/craftmax/*.java
cp "$here/plugin.yml" "$classes/"
jar --create --file "$output" --date=2026-01-01T00:00:00Z -C "$classes" .
