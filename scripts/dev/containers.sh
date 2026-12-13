#!/usr/bin/env bash
# Starts two services in containers, from the Dockerfile of this repo, for a
# local test of federation as in production: alices-server on port 18788 and
# bobs-server on port 18789. The ports are available only on loopback. Each
# service gives its peers and devices the URL
# http://host.docker.internal:<port>. All containers resolve this name to this
# machine. For Obsidian on this machine, you must map the name to 127.0.0.1 (see
# the README). The Git hosts are bare repos in the containers.
#
#   scripts/dev/containers.sh        build and start, and make the bare repos
#   scripts/dev/containers.sh down   remove the two containers and their volumes
#
# Then: node scripts/dev/setup.ts --containers
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE=vault-colab:dev-federation
SERVICES=("alices-server 18788 alice" "bobs-server 18789 bob")

if [[ "${1:-}" == down ]]; then
  for s in "${SERVICES[@]}"; do
    read -r name _ _ <<<"$s"
    docker rm -f "vc-$name" >/dev/null 2>&1 || true
    docker volume rm "vc-$name" >/dev/null 2>&1 || true
  done
  echo 'The two containers and their volumes are removed.'
  exit 0
fi

mkdir -p "$ROOT/dev"
if [[ ! -f "$ROOT/dev/master.key" ]]; then
  (umask 077 && openssl rand -base64 32 > "$ROOT/dev/master.key")
fi

docker build -q -t "$IMAGE" "$ROOT" >/dev/null
for s in "${SERVICES[@]}"; do
  read -r name port owner <<<"$s"
  if ! docker inspect "vc-$name" >/dev/null 2>&1; then
    # Local remotes are necessary, because the Git hosts of the test are bare repos in the container.
    docker run -d --name "vc-$name" -p "127.0.0.1:$port:$port" -v "vc-$name:/data" \
      -e PORT="$port" \
      -e VAULT_COLAB_SERVER_NAME="$name" \
      -e VAULT_COLAB_PUBLIC_URL="http://host.docker.internal:$port" \
      -e VAULT_COLAB_MASTER_KEY="$(cat "$ROOT/dev/master.key")" \
      -e VAULT_COLAB_ADMIN_PASSWORD=admin-password \
      -e VAULT_COLAB_PUBLIC_HOST=localhost \
      -e VAULT_COLAB_ALLOW_LOCAL_REMOTES=1 \
      -e VAULT_COLAB_FETCH_INTERVAL_MS=0 \
      --memory 256m \
      "$IMAGE" >/dev/null
  fi
  for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
  docker exec "vc-$name" sh -c "test -d /data/remotes/$owner.git || git init -q --bare --initial-branch=main /data/remotes/$owner.git"
  echo "$name: http://127.0.0.1:$port on this machine, http://host.docker.internal:$port for peers and devices"
done
