#!/usr/bin/env bash
# Print authme-libraries.lock for a server directory whose server has
# started once (for example the local copy, local/compose.yaml): the sha256
# and path of every jar and pom the server downloaded into libraries/.
# Keep the comment at the top of the lock file when you replace its lines.
#
# Usage: lock-libraries.sh <server-dir> > lines
set -euo pipefail

cd "$1/libraries"
find . -name _remote.repositories | sed 's|^\./||; s|/_remote.repositories$||' | LC_ALL=C sort | while read -r dir; do
  find "$dir" -maxdepth 1 -type f \( -name '*.jar' -o -name '*.pom' \) | LC_ALL=C sort | xargs sha256sum
done
