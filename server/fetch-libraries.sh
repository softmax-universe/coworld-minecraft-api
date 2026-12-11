#!/usr/bin/env bash
# Download the libraries AuthMe loads into <server-dir>/libraries, so that
# the server does not fetch them from Maven Central when it first starts.
# Every file is pinned by sha256 in authme-libraries.lock. Used by the eval
# image (evals/Dockerfile), which is built without starting a server.
#
# Usage: fetch-libraries.sh <server-dir>
set -euo pipefail

legacy_authme="${MC_LEGACY_AUTHME:-1}"
case "$legacy_authme" in
  0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff])
    echo "Skipping legacy AuthMe Maven libraries (MC_LEGACY_AUTHME=0)."
    exit 0
    ;;
esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
libraries="$1/libraries"
lock="$here/authme-libraries.lock"
central="${MAVEN_CENTRAL_URL:-https://repo.maven.apache.org/maven2}"

# One curl run for every file, eight at a time. The directories are made
# here and not by curl, which makes them unreadable to other users: the eval
# image's server runs as a user who does not own these files.
requests="$(mktemp)"
trap 'rm -f "$requests"' EXIT
grep -v '^#' "$lock" | while read -r _ file; do
  mkdir -p "$libraries/$(dirname "$file")"
  printf 'url = "%s/%s"\noutput = "%s/%s"\n' "$central" "$file" "$libraries" "$file"
done > "$requests"
curl -fsSL --retry 3 --max-time 300 --parallel --parallel-max 8 --config "$requests"
(cd "$libraries" && grep -v '^#' "$lock" | sha256sum -c --quiet -)

# The server finds its libraries with Maven's resolver, which only trusts a
# file in libraries/ that the directory's _remote.repositories says came
# from the repository it would ask: "central".
grep -v '^#' "$lock" | while read -r _ file; do rm -f "$libraries/$(dirname "$file")/_remote.repositories"; done
grep -v '^#' "$lock" | while read -r _ file; do
  echo "$(basename "$file")>central=" >> "$libraries/$(dirname "$file")/_remote.repositories"
done
