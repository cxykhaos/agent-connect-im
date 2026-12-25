#!/bin/zsh
set -eu
cd "${0:A:h}"
node="$HOME/.local/node-v22/bin/node"
[[ -x "$node" ]] || node=node
exec "$node" qq-bridge/install-progress.mjs "$@"
