#!/usr/bin/env bash
# `coworld build` runs this to make the static replay viewer bundle that the
# manifest's cogent_eval.replay_viewer names. The bundle is one page with no
# build step, so this copies it.
#
#   tools/build_replay_viewer.sh /absolute/path/to/coworld/dist/replay-viewer
set -euo pipefail

package_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output_dir="${1:?usage: build_replay_viewer.sh <absolute output directory>}"
# The OS-native absolute path: POSIX (/...) or a Windows drive letter (C:\... or C:/...).
if [[ "${output_dir}" != /* && ! "${output_dir}" =~ ^[A-Za-z]:[\\/] ]] \
  || [[ "${output_dir}" == "/" || "${output_dir}" -ef "${package_dir}" || "${output_dir}" -ef "${package_dir}/replay_viewer" ]]; then
  echo "unsafe bundle output: ${output_dir}" >&2
  exit 1
fi

rm -rf "${output_dir}"
mkdir -p "${output_dir}"
cp "${package_dir}/replay_viewer/index.html" "${output_dir}/index.html"
