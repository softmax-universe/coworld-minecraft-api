#!/usr/bin/env bash
# Start Paper. MC_HEAP sets the Java heap (default 16G, the EC2 box's size;
# local/compose.yaml sets a smaller one).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
heap="${MC_HEAP:-16G}"

# Phase 4B AuthMe retirement & online-mode startup guard.
legacy_authme="${MC_LEGACY_AUTHME:-1}"
case "$legacy_authme" in
  0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) legacy_authme=0 ;;
  1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) legacy_authme=1 ;;
  *) echo "Invalid MC_LEGACY_AUTHME=$legacy_authme (expected 0 or 1)" >&2; exit 1 ;;
esac
auth_mode="${MC_AUTH_MODE:-$([[ "$legacy_authme" == "1" ]] && echo legacy-authme || echo online-proxy)}"

if [[ "$auth_mode" == "legacy-authme" ]]; then
  if [[ "$legacy_authme" != "1" ]]; then
    echo "ERROR: Contradictory config: MC_AUTH_MODE=legacy-authme cannot be combined with MC_LEGACY_AUTHME=0." >&2
    exit 1
  fi
  if [[ ! -f plugins/AuthMe.jar ]]; then
    echo "ERROR: Refusing to start in legacy-authme mode without plugins/AuthMe.jar (offline-mode server would be unauthenticated)." >&2
    exit 1
  fi
  echo "WARNING: Starting in deprecated legacy-authme mode (MC_LEGACY_AUTHME=1). Migrate player UUIDs and switch to MC_AUTH_MODE=online-proxy before Phase 5B." >&2
elif [[ "$auth_mode" == "online-proxy" ]]; then
  if [[ "$legacy_authme" == "1" ]]; then
    echo "ERROR: Contradictory config: MC_AUTH_MODE=online-proxy cannot be combined with MC_LEGACY_AUTHME=1." >&2
    exit 1
  fi
  if [[ -f plugins/AuthMe.jar ]]; then
    echo "ERROR: Refusing to start in online-proxy mode while legacy plugins/AuthMe.jar is installed." >&2
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1 || [[ ! -f identity/proxy-firewall.mjs ]]; then
    echo "ERROR: Refusing to start in online-proxy mode without node and identity/proxy-firewall.mjs for structural config validation." >&2
    exit 1
  fi
  node identity/proxy-firewall.mjs --validate-server-dir "$PWD" --mode online-proxy
elif [[ "$auth_mode" == "online" ]]; then
  if [[ "$legacy_authme" == "1" ]]; then
    echo "ERROR: Contradictory config: MC_AUTH_MODE=online cannot be combined with MC_LEGACY_AUTHME=1." >&2
    exit 1
  fi
  if [[ -f plugins/AuthMe.jar ]]; then
    echo "ERROR: Refusing to start in online mode while legacy plugins/AuthMe.jar is installed." >&2
    exit 1
  fi
  if command -v node >/dev/null 2>&1 && [[ -f identity/proxy-firewall.mjs ]]; then
    node identity/proxy-firewall.mjs --validate-server-dir "$PWD" --mode online
  elif ! grep -Eq '^online-mode=true$' server.properties || ! grep -Eq '^enforce-secure-profile=true$' server.properties; then
    echo "ERROR: Refusing to start in online mode unless online-mode=true and enforce-secure-profile=true are set in server.properties." >&2
    exit 1
  fi
else
  echo "ERROR: Unknown MC_AUTH_MODE=$auth_mode (expected legacy-authme, online-proxy, or online)" >&2
  exit 1
fi

# The Minecraft EULA must be accepted to run a server:
# https://aka.ms/MinecraftEULA
echo "eula=true" > eula.txt

# RCON is the admin console. Its password is created on first start and never
# committed. rcon.py reads it back from server.properties.
if grep -q '^rcon.password=$' server.properties; then
  password="$(head -c 24 /dev/urandom | base64 | tr -d '/+=')"
  sed -i "s|^rcon.password=$|rcon.password=${password}|" server.properties
fi

# The CraftMax adapter's endpoint takes a token, which whoever drives helpers
# must send. Like the RCON password it is created on first start and never
# committed. The adapter refuses a token file that others can read.
craftmax_token=plugins/CraftmaxAdapter/adapter.token
if [[ ! -s "$craftmax_token" ]]; then
  mkdir -p "$(dirname "$craftmax_token")"
  (umask 077; head -c 32 /dev/urandom | base64 | tr -d '/+=\n' > "$craftmax_token")
fi

# JVM flags are the "Aikar's flags" set recommended in the Paper docs:
# https://docs.papermc.io/paper/aikars-flags
exec java "-Xms${heap}" "-Xmx${heap}" \
  -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 \
  -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch \
  -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M \
  -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 \
  -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 \
  -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 \
  -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1 \
  -jar paper.jar --nogui
