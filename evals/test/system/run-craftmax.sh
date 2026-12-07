#!/usr/bin/env bash
# Run the packaged server with two test owners. Only the workspace relay is simulated.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
work="$(mktemp -d)"
container=""
cleanup() {
    if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
    rm -rf "$work"
}
trap cleanup EXIT
# Only test credentials enter this temporary directory. The driver enrolls the
# AuthMe registration it actually observed; Paper has a read-only view.
for i in 1 2; do
    echo "local-fixture-$i" > "$work/00000000-0000-0000-0000-00000000000$i.token"
done
docker build -q -f "$root/local/Dockerfile" -t minecraft-craftmax-system "$root"
container="$(docker run -d -e MC_HEAP=1G -e CRAFTMAX_RELAY_ORIGIN=ws://127.0.0.1:17889 \
    --mount "type=bind,src=$work,dst=/etc/minecraft-api/craftmax,readonly" minecraft-craftmax-system)"
for ((i=0; i<150; i++)); do
    docker logs "$container" 2>&1 | grep 'Done (' >/dev/null && break
    sleep 2
done
docker logs "$container" 2>&1 | grep 'Loaded 0 workspace bindings' >/dev/null
docker run --rm --network "container:$container" \
    --mount "type=bind,src=$work,dst=/enroll" \
    --mount "type=bind,src=$root/evals,dst=/proof,readonly" \
    --entrypoint /usr/local/lib/craftmax/node minecraft-craftmax-system /proof/test/system/craftmax.mjs
