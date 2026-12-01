#!/usr/bin/env bash
# Install or update the eval host on a dedicated Amazon Linux 2023 machine.
# This is not the live server's machine: see README.md in this directory.
# Run as root from a checkout of this repo:  sudo evals/deploy/install.sh
# Safe to run again: it keeps /etc/minecraft-api-evals.env and replaces the
# code. Do not run it while an eval is running: the restart cancels the eval.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
app_dir=/opt/minecraft-api-evals
data_dir=/var/lib/minecraft-api-evals
env_file=/etc/minecraft-api-evals.env

# Java 25 runs the Paper server. Node.js 22 runs the eval host and its players.
dnf install -y java-25-amazon-corretto-headless nodejs22 nodejs22-npm nftables tar

# Amazon Linux names these node-22 and npm-22 unless 22 is the default.
node_bin="$(command -v node-22 || command -v node)"
npm_bin="$(command -v npm-22 || command -v npm)"

id mceval &>/dev/null || useradd --system --home-dir "$data_dir" --shell /sbin/nologin mceval
mkdir -p "$app_dir" "$data_dir"

# The eval host reads ../server from evals/, so both are copied side by side.
rm -rf "$app_dir/server" "$app_dir/evals"
cp -R "$repo/server" "$app_dir/server"
mkdir "$app_dir/evals"
(cd "$repo/evals" && tar cf - --exclude=node_modules --exclude=test .) | tar xf - -C "$app_dir/evals"
(cd "$app_dir/evals" && "$npm_bin" ci --omit=dev)
ln -sfn "$node_bin" "$app_dir/node"
chown -R mceval:mceval "$data_dir"

# The settings file is made once. The key is what Softmax must be given.
if [[ ! -f "$env_file" ]]; then
  umask 077
  {
    echo "SOFTMAX_EVAL_KEY=$(head -c 32 /dev/urandom | base64 | tr -d '/+=')"
    echo "# The public address of this machine, which cogents are told to join on port 443."
    echo "EVAL_MC_PUBLIC_HOST="
    echo "# Listen for Softmax on all interfaces. TLS is added in front: see evals/deploy/README.md."
    echo "EVAL_BIND=0.0.0.0"
    echo "EVAL_PORT=8791"
  } > "$env_file"
  chown root:mceval "$env_file"
  chmod 0640 "$env_file"
fi

install -m 0644 "$here/nftables-minecraft-api-evals.nft" /etc/nftables/minecraft-api-evals.nft
grep -q 'minecraft-api-evals.nft' /etc/sysconfig/nftables.conf \
  || echo 'include "/etc/nftables/minecraft-api-evals.nft"' >> /etc/sysconfig/nftables.conf
systemctl enable --now nftables
systemctl reload nftables

install -m 0644 "$here/minecraft-api-evals.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable minecraft-api-evals.service

if ! command -v softmax-invite &>/dev/null; then
  echo "Note: softmax-invite is not on the PATH. Install it in /usr/local/bin, or set EVAL_INVITE_CMD in $env_file." >&2
fi
if grep -q '^EVAL_MC_PUBLIC_HOST=$' "$env_file"; then
  echo "Set EVAL_MC_PUBLIC_HOST in $env_file, then run: systemctl restart minecraft-api-evals" >&2
  exit 0
fi
systemctl restart minecraft-api-evals.service
systemctl --no-pager status minecraft-api-evals.service | head -5
