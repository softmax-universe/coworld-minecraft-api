#!/usr/bin/env bash
# Exercise the packaged Paper plugin and two authenticated Minecraft connections.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
docker build -q -f "$root/local/Dockerfile" -t minecraft-craftmax-system "$root"
container="$(docker run -d -e MC_HEAP=1G -p 127.0.0.1::25565 minecraft-craftmax-system)"
trap 'docker rm -f "$container" >/dev/null' EXIT
for ((i=0; i<150; i++)); do
    docker logs "$container" 2>&1 | grep 'Done (' >/dev/null && break
    sleep 2
done
port=$(docker port "$container" 25565/tcp)
node "$root/evals/test/system/craftmax.mjs" "${port##*:}"
