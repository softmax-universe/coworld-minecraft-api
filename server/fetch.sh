#!/usr/bin/env bash
# Download the pinned Paper server and plugins into a server directory
# and copy the shared config files next to them. Used by install.sh on the
# EC2 box and by local/Dockerfile, so both run the same files.
#
# Usage: fetch.sh <server-dir>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
server_dir="$1"
# shellcheck source=versions.env
source "$here/versions.env"

mkdir -p "$server_dir/plugins"

# Legacy AuthMe transition flag (Phase 4B -> Phase 5B retirement path).
# Defaults to 1 so existing deployments and evals do not break silently before
# UUID migration; set MC_LEGACY_AUTHME=0 after running server/identity/migrate-authme.mjs.
legacy_authme="${MC_LEGACY_AUTHME:-1}"
case "$legacy_authme" in
  0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) legacy_authme=0 ;;
  1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) legacy_authme=1 ;;
  *) echo "Invalid MC_LEGACY_AUTHME=$legacy_authme (expected 0 or 1)" >&2; exit 1 ;;
esac

# A download that stalls fails in ten minutes, and is not waited for.
curl() { command curl --retry 3 --max-time 600 "$@"; }

curl -fsSL -o "$server_dir/paper.jar" "$PAPER_URL"
echo "$PAPER_SHA256  $server_dir/paper.jar" | sha256sum -c -

if [[ "$legacy_authme" == "1" ]]; then
  echo "WARNING: Legacy AuthMe mode is enabled (MC_LEGACY_AUTHME=1). AuthMe is deprecated and scheduled for removal in Phase 5B (see docs/authme-retirement.md)." >&2
  curl -fsSL -o "$server_dir/plugins/AuthMe.jar" "$AUTHME_URL"
  echo "$AUTHME_SHA512  $server_dir/plugins/AuthMe.jar" | sha512sum -c -
fi

# AgentBlocks: the release jar, or the one build.sh made in this checkout. Either way it must match the pinned sha256.
agentblocks_local="$here/plugins/agent-blocks/build/AgentBlocks.jar"
if [[ -f "$agentblocks_local" ]]; then
  cp "$agentblocks_local" "$server_dir/plugins/AgentBlocks.jar"
else
  curl -fsSL -o "$server_dir/plugins/AgentBlocks.jar" "$AGENTBLOCKS_URL"
fi
echo "$AGENTBLOCKS_SHA256  $server_dir/plugins/AgentBlocks.jar" | sha256sum -c -

# Optional locally built SoftmaxLink plugin (/link RFC 8628 command).
softmaxlink_local="$here/plugins/softmax-link/build/SoftmaxLink.jar"
has_softmaxlink=0
if [[ -f "$softmaxlink_local" ]]; then
  cp "$softmaxlink_local" "$server_dir/plugins/SoftmaxLink.jar"
  has_softmaxlink=1
fi

curl -fsSL -o "$server_dir/plugins/SimpleSpectate.jar" "$SIMPLESPECTATE_URL"
echo "$SIMPLESPECTATE_SHA512  $server_dir/plugins/SimpleSpectate.jar" | sha512sum -c -

curl -fsSL -o "$server_dir/plugins/CraftmaxAdapter.jar" "$CRAFTMAX_URL"
echo "$CRAFTMAX_SHA256  $server_dir/plugins/CraftmaxAdapter.jar" | sha256sum -c -

# The jars above are all the plugins there are. Any other jar is one an earlier
# version of this script installed and this one does not, so it goes: a deploy
# that drops a plugin removes it. This comes after the downloads, so a deploy
# that fails part way removes nothing. Each plugin's data folder stays.
for jar in "$server_dir"/plugins/*.jar; do
  [[ -e "$jar" ]] || continue
  name="$(basename "$jar")"
  case "$name" in
    AgentBlocks.jar|SimpleSpectate.jar|CraftmaxAdapter.jar) ;;
    AuthMe.jar)
      if [[ "$legacy_authme" != "1" ]]; then
        echo "Removing $jar: MC_LEGACY_AUTHME=0 retired AuthMe (plugins/AuthMe data folder preserved)"
        rm -f "$jar"
      fi
      ;;
    SoftmaxLink.jar)
      if [[ "$has_softmaxlink" != "1" ]]; then
        echo "Removing $jar: SoftmaxLink.jar not provided in this deploy"
        rm -f "$jar"
      fi
      ;;
    *) echo "Removing $jar: this repo no longer installs it"; rm -f "$jar" ;;
  esac
done

cp -R "$here/config/." "$server_dir/"
if [[ "$legacy_authme" != "1" ]]; then
  rm -f "$server_dir/plugins/AuthMe/config.yml"
  # Never leave a wildcard offline-mode server.properties when AuthMe is retired.
  auth_mode="${MC_AUTH_MODE:-online-proxy}"
  if [[ "$auth_mode" == "online" ]]; then
    sed -i.bak \
      -e 's|^online-mode=.*|online-mode=true|' \
      -e 's|^enforce-secure-profile=.*|enforce-secure-profile=true|' \
      "$server_dir/server.properties"
    rm -f "$server_dir/server.properties.bak"
  else
    sed -i.bak \
      -e 's|^server-port=.*|server-port=25566|' \
      -e 's|^enforce-secure-profile=.*|enforce-secure-profile=true|' \
      "$server_dir/server.properties"
    rm -f "$server_dir/server.properties.bak"
    if grep -q '^server-ip=' "$server_dir/server.properties"; then
      sed -i.bak 's|^server-ip=.*|server-ip=127.0.0.1|' "$server_dir/server.properties"
      rm -f "$server_dir/server.properties.bak"
    else
      printf 'server-ip=127.0.0.1\n' >> "$server_dir/server.properties"
    fi
  fi
fi
if [[ -d "$here/identity" ]]; then
  mkdir -p "$server_dir/identity"
  cp "$here"/identity/*.mjs "$server_dir/identity/"
fi
if [[ -d "$here/proxy" ]]; then
  mkdir -p "$server_dir/proxy"
  cp -R "$here/proxy/." "$server_dir/proxy/"
fi
cp "$here/start.sh" "$server_dir/start.sh"
chmod +x "$server_dir/start.sh"
