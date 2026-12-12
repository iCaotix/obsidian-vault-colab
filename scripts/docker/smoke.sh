#!/usr/bin/env bash
# Smoke test of the service's container image: build it, start it on a
# loopback port, and run one change and one save through git inside it. Removes the
# container and its volume afterwards. Needs Docker, curl and node.
#
#   npm run docker:smoke
set -euo pipefail

cd "$(dirname "$0")/../.."
image=vault-colab:smoke
name=vault-colab-smoke-$$
port=${SMOKE_PORT:-18787}
base=http://127.0.0.1:$port

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; docker logs "$name" >&2 || true; exit 1; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(eval("JSON.parse(s)"+process.argv[1])))' "$1"; }
api() { # method path [token] [body]
  local args=(-sS -X "$1" "$base$2" -H 'content-type: application/json')
  [[ -n "${3:-}" ]] && args+=(-H "authorization: Bearer $3")
  [[ -n "${4:-}" ]] && args+=(-d "$4")
  curl "${args[@]}"
}

step "build $image"
docker build -q -t "$image" . >/dev/null

step 'start'
# Local remotes are allowed only here, so a bare repo inside the container can
# stand in for a Git host. Production never sets VAULT_COLAB_ALLOW_LOCAL_REMOTES.
# As locked down as compose.yaml: everything below has to work so.
docker run -d --name "$name" -p "127.0.0.1:$port:8080" -v "$name:/data" \
  --read-only --tmpfs /tmp:size=64m,mode=1777 --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 \
  -e VAULT_COLAB_MASTER_KEY="$(openssl rand -base64 32)" \
  -e VAULT_COLAB_ADMIN_PASSWORD=smoke-admin-password \
  -e VAULT_COLAB_PUBLIC_HOST=smoke.example \
  -e VAULT_COLAB_ALLOW_LOCAL_REMOTES=1 \
  "$image" >/dev/null
for _ in $(seq 1 50); do curl -fsS "$base/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
curl -fsS "$base/healthz" >/dev/null || fail 'healthz did not answer'
[[ "$(docker exec "$name" id -un)" == node ]] || fail 'not running as the node user'
for tool in git ssh ssh-keygen ssh-keyscan; do
  docker exec "$name" sh -c "command -v $tool" >/dev/null || fail "$tool missing"
done

step 'the admin page, bundled at startup'
# esbuild runs in the image without its install script (npm ci --ignore-scripts).
curl -fsS "$base/admin" | grep -q '/admin/main.js' || fail 'admin page'
size=$(curl -fsS "$base/admin/main.js" | wc -c)
(( size > 20000 )) || fail "admin script of $size bytes"

step 'accounts'
admin=$(api POST /login '' '{"username":"admin","password":"smoke-admin-password","device_name":"smoke"}' | json .token)
invite=$(api POST /invites "$admin" | json .token)
api POST /register '' "{\"invite\":\"$invite\",\"username\":\"smoke\",\"password\":\"smoke-password\",\"author_name\":\"Smoke\"}" >/dev/null
user=$(api POST /login '' '{"username":"smoke","password":"smoke-password","device_name":"smoke"}' | json .token)

step 'an SSH repo gets a deploy key'
key=$(api POST /repos "$user" '{"url":"ssh://git@host.invalid/x.git","auth_kind":"ssh"}' | json .public_key)
[[ "$key" == ssh-ed25519\ * ]] || fail "no deploy key: $key"

step 'changes into the working copy, a save through git'
docker exec "$name" git init -q --bare --initial-branch=main /data/remote.git
repo=$(api POST /repos "$user" '{"url":"/data/remote.git","auth_kind":"none"}' | json .id)
[[ "$(api POST "/repos/$repo/verify" "$user" | json .state)" == ok ]] || fail 'verify'
vault=$(api POST /vaults "$user" '{"name":"Smoke"}' | json .id)
mount=$(api PUT "/vaults/$vault/root" "$user" "{\"repo_id\":$repo}" | json '.mounts[0].id')
content=$(printf 'hello from the container\n' | base64)
head=$(api POST "/mounts/$mount/changes" "$user" "{\"changes\":[{\"op\":\"create\",\"path\":\"Hello.md\",\"content\":\"$content\"}]}" | json .head)
[[ "$(api GET "/mounts/$mount/tree" "$user" | json .head)" == "$head" ]] || fail 'tree head'
[[ "$(api POST "/mounts/$mount/save" "$user" | json .saved)" == 1 ]] || fail 'save'
log=$(docker exec "$name" git -C /data/remote.git log -1 --format='%an|%cn|%s' main)
[[ "$log" == 'Smoke|Vault Colab|Initial import' ]] || fail "log: $log"

step 'live documents on the same port'
out=$(node scripts/docker/live-client.ts "$base" "$user" "$mount" Hello.md) || fail "live: $out"
[[ "$out" == *'loaded "hello from the container\n"'* ]] || fail "live did not load from Git: $out"
[[ "$(curl -sS "$base/healthz")" == '{"ok":true}' ]] || fail 'healthz after live'
# Leaving writes the note into the working copy; a save commits it.
for _ in $(seq 1 25); do
  [[ "$(api POST "/mounts/$mount/save" "$user" | json .saved)" == 1 ]] && break
  sleep 0.2
done
[[ "$(docker exec "$name" git -C /data/remote.git show main:Hello.md)" == *'live from the container'* ]] \
  || fail 'live edit not saved'
[[ "$(docker exec "$name" git -C /data/remote.git log -1 --format=%s main)" == 'smoke: saved 1 file via Vault Colab' ]] \
  || fail 'no save of the live edit'

step 'database snapshot'
docker exec "$name" test -s /data/backup/vault-colab.sqlite || fail 'no snapshot after startup'
docker exec "$name" node src/backup.ts | grep -q 'snapshot written' || fail 'backup command'
users=$(docker exec "$name" node --input-type=module -e "import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync('/data/backup/vault-colab.sqlite', { readOnly: true });
  console.log(db.prepare('SELECT COUNT(*) AS n FROM users').get().n);")
[[ "$users" == 2 ]] || fail "snapshot has $users users"

step 'access log'
logs=$(docker logs "$name" 2>&1)
grep -q '^--> POST /login 200 ' <<<"$logs" || fail 'no access log line for /login'
! grep -q 'healthz' <<<"$logs" || fail 'health checks are in the access log'
! grep -q $'\e' <<<"$logs" || fail 'colour codes in the access log'

step 'stop'
start=$(date +%s)
docker stop "$name" >/dev/null
code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
[[ "$code" == 0 ]] || fail "exit code $code"
(($(date +%s) - start < 8)) || fail 'stop took the full timeout'

printf '\nsmoke test passed\n'
