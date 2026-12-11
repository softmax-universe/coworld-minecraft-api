#!/usr/bin/env bash
# All writable state stays outside the installed package, across upgrades.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export CRAFTMAX_ADAPTER_DIR="${CRAFTMAX_ADAPTER_DIR:-$here/../plugins/CraftmaxAdapter}"
export CRAFTMAX_LINKS="${CRAFTMAX_LINKS:-$here/links.json}"
export CRAFTMAX_TEXT_LEDGER="${CRAFTMAX_TEXT_LEDGER:-$here/text-ledger}"
if [[ -n "${CREDENTIALS_DIRECTORY:-}" && -f "$CREDENTIALS_DIRECTORY/traces-signing-key.pem" ]]; then
  TRACES_SERVICE_PRIVATE_KEY_PEM=$(<"$CREDENTIALS_DIRECTORY/traces-signing-key.pem")
  export TRACES_SERVICE_PRIVATE_KEY_PEM
fi
exec node "$here/node_modules/.bin/craftmax-gateway"
