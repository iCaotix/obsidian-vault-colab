#!/usr/bin/env bash
# Runs the service for a local end-to-end test. Its data is in dev/, it accepts
# local bare repos as remotes, and there is no limit on fetches. The caller can
# set PORT, VAULT_COLAB_DATA_DIR and VAULT_COLAB_SERVER_NAME.
# scripts/dev/federation.sh does this for two services.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEV="$ROOT/dev"
mkdir -p "$DEV"
if [[ ! -f "$DEV/master.key" ]]; then
  (umask 077 && openssl rand -base64 32 > "$DEV/master.key")
fi

export VAULT_COLAB_DATA_DIR="${VAULT_COLAB_DATA_DIR:-$DEV/service}"
export VAULT_COLAB_MASTER_KEY="$(cat "$DEV/master.key")"
export VAULT_COLAB_ADMIN_PASSWORD="admin-password"
export VAULT_COLAB_PUBLIC_HOST="localhost"
export VAULT_COLAB_ALLOW_LOCAL_REMOTES=1
export VAULT_COLAB_FETCH_INTERVAL_MS=0
export PORT="${PORT:-8787}"

cd "$ROOT/packages/service"
exec node src/main.ts
