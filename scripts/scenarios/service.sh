#!/usr/bin/env bash
# The service for the scenario tests (docs/scenario-tests.md): port 8790, data in dev/scenarios/service.
# Local bare repos are allowed. The service fetches from the Git host at each request, so that a
# push from another Git client shows immediately. For the default of the service, use
# FETCH_INTERVAL_MS=60000.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
W="${SCENARIO_DIR:-$REPO/dev/scenarios}"
mkdir -p "$W/service"
[[ -f "$W/master.key" ]] || (umask 077 && openssl rand -base64 32 > "$W/master.key")
export VAULT_COLLAB_DATA_DIR="$W/service"
export VAULT_COLLAB_MASTER_KEY="$(cat "$W/master.key")"
export VAULT_COLLAB_ADMIN_PASSWORD="admin-password"
export VAULT_COLLAB_PUBLIC_HOST="localhost"
export VAULT_COLLAB_ALLOW_LOCAL_REMOTES=1
export VAULT_COLLAB_FETCH_INTERVAL_MS="${FETCH_INTERVAL_MS:-0}"
export PORT="${SCENARIO_PORT:-8790}"
cd "$REPO/packages/service"
exec node src/main.ts
