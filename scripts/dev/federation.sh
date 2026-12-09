#!/usr/bin/env bash
# Two services for a local test of federation: alices-server on
# http://localhost:8788 and bobs-server on http://localhost:8789, with their
# data under dev/federation/. Ctrl-C stops both. Then, in another terminal:
# npm run dev:setup:federation
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEV="$ROOT/dev/federation"
mkdir -p "$DEV"

trap 'trap - EXIT INT TERM; kill 0' EXIT INT TERM

run() {
  local name=$1 port=$2
  PORT=$port VAULT_COLAB_DATA_DIR="$DEV/$name" VAULT_COLAB_SERVER_NAME=$name "$ROOT/scripts/dev/server.sh" 2>&1 |
    while IFS= read -r line; do printf '[%s] %s\n' "$name" "$line"; done &
}

run alices-server 8788
run bobs-server 8789
wait
