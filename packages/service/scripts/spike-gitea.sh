#!/usr/bin/env bash
# The spike of milestone 1 against a real Gitea. It tests the deploy key, the
# recorded host key, a push through SSH, a push that a different push rejects,
# and an unknown host key.
#
# Starts a temporary Gitea container on loopback ports and removes it again.
# Docker, ssh-keygen and ssh-keyscan must be installed.
set -euo pipefail

IMAGE="gitea/gitea:28.4.0"
NAME="vault-colab-spike-gitea"
HTTP_PORT=39300
SSH_PORT=39022
USER_NAME="spike"
USER_PASS="Spike-pass-$(openssl rand -hex 8)"

cd "$(dirname "$0")/.."

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

docker run -d --name "$NAME" \
  -p "127.0.0.1:${HTTP_PORT}:3000" -p "127.0.0.1:${SSH_PORT}:22" \
  -e GITEA__security__INSTALL_LOCK=true \
  -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL="http://127.0.0.1:${HTTP_PORT}/" \
  -e GITEA__server__SSH_DOMAIN=127.0.0.1 \
  -e GITEA__server__SSH_PORT="${SSH_PORT}" \
  -e GITEA__service__DISABLE_REGISTRATION=true \
  "$IMAGE" >/dev/null

echo "This script waits for Gitea..."
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:${HTTP_PORT}/api/healthz" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://127.0.0.1:${HTTP_PORT}/api/healthz" >/dev/null

docker exec -u git "$NAME" gitea admin user create \
  --username "$USER_NAME" --password "$USER_PASS" --email spike@example.invalid \
  --admin --must-change-password=false >/dev/null

curl -fsS -u "${USER_NAME}:${USER_PASS}" -H 'Content-Type: application/json' \
  -X POST "http://127.0.0.1:${HTTP_PORT}/api/v1/user/repos" \
  -d '{"name":"vault","private":true,"default_branch":"main"}' >/dev/null

GITEA_HTTP="http://127.0.0.1:${HTTP_PORT}" \
GITEA_SSH_PORT="$SSH_PORT" \
GITEA_USER="$USER_NAME" \
GITEA_PASS="$USER_PASS" \
  node scripts/spike-gitea.ts
