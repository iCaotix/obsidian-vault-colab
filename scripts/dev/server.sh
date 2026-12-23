#!/usr/bin/env bash
# Runs the service for a local end-to-end test. It accepts local bare repos as
# remotes, and there is no limit on fetches. The caller can set PORT,
# VAULT_COLLAB_DATA_DIR and VAULT_COLLAB_SERVER_NAME.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEV="$ROOT/dev"
mkdir -p "$DEV"
if [[ ! -f "$DEV/master.key" ]]; then
  (umask 077 && openssl rand -base64 32 > "$DEV/master.key")
fi

export VAULT_COLLAB_DATA_DIR="${VAULT_COLLAB_DATA_DIR:-$DEV/service}"
export VAULT_COLLAB_MASTER_KEY="$(cat "$DEV/master.key")"
export VAULT_COLLAB_ADMIN_PASSWORD="admin-password"
export VAULT_COLLAB_PUBLIC_HOST="localhost"
export VAULT_COLLAB_ALLOW_LOCAL_REMOTES=1
export VAULT_COLLAB_FETCH_INTERVAL_MS=0
export PORT="${PORT:-8787}"

cd "$ROOT/packages/service"
exec node src/main.ts
