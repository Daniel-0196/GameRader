#!/usr/bin/env bash
# Usage: bash ops/deploy.sh user@verified-ssh-host
set -euo pipefail
if [[ $# -ne 1 || ! $1 =~ ^([A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
  echo 'Usage: bash ops/deploy.sh [user@]host-or-ssh-alias' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
files=(Dockerfile .dockerignore compose.yaml package.json package-lock.json
       radar.mjs history.mjs phone.mjs private-phone.mjs phone-catalog.mjs store.mjs vision.mjs offline-ocr.mjs budget.mjs dashboard.mjs notify.mjs session.mjs play.mjs)
for file in "${files[@]}"; do
  if [[ ! -f $file || -L $file ]]; then
    echo "Missing or linked deployment file: $file" >&2
    exit 1
  fi
done

# SSH runs this script on the target. Only the selected archive goes to its stdin.
remote=$(cat <<'REMOTE'
set -eu
umask 077
fail() { echo "$1" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || fail 'Expected a Linux host'
unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
docker --context default info </dev/null >/dev/null 2>&1 || fail 'Docker daemon unavailable for this SSH user'
version=$(docker --context default compose version --short </dev/null) || fail 'Docker Compose unavailable'
echo "$version" | awk -F. '{sub(/^v/, "", $1); exit !($1+0 > 2 || ($1+0 == 2 && $2+0 >= 30))}' ||
  fail 'Docker Compose 2.30 or later is required for raw .env files'

dir="$HOME/game-radar"
[ ! -L "$dir" ] || fail 'Refusing a linked deployment directory'
mkdir -p "$dir"
cd "$dir"
if [ ! -f .radar-deployment ] && [ -n "$(find . -mindepth 1 -maxdepth 1 ! -name .env -print -quit)" ]; then
  fail 'Refusing to replace an unrelated directory'
fi
chmod 700 .
mkdir .deploy-lock || fail 'Another deployment may still be running'
trap 'rmdir .deploy-lock' EXIT
touch .radar-deployment
[ ! -L .env ] || fail 'Refusing a linked .env'
if [ ! -e .env ]; then
  token=$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')
  [ "${#token}" -eq 64 ] || fail 'Token generation failed'
  (set -C; printf 'RADAR_DASHBOARD_TOKEN=%s\n' "$token" >.env)
  unset token
fi
[ -f .env ] || fail '.env must be a regular file'
chmod 600 .env
if ! grep -Eq '^RADAR_DASHBOARD_TOKEN=[a-fA-F0-9]{32,}$' .env ||
   [ "$(grep -Ec '^[[:space:]]*(export[[:space:]]+)?RADAR_DASHBOARD_TOKEN([[:space:]=]|$)' .env)" -ne 1 ]; then
  fail 'Existing .env needs one unquoted RADAR_DASHBOARD_TOKEN of at least 32 random hex characters'
fi

tar --no-same-owner --no-same-permissions -xf -
compose_radar() {
  docker --context default compose --env-file /dev/null -p game-radar -f compose.yaml "$@"
}
compose_radar config -q >/dev/null 2>&1 || fail 'Invalid Compose settings or server .env'
compose_radar up --build -d --wait --wait-timeout 90
echo 'GameRadar is healthy on 127.0.0.1:8787. Server-only settings: ~/game-radar/.env'
REMOTE
)
COPYFILE_DISABLE=1 tar -cf - "${files[@]}" |
  ssh -T -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=15 \
    -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes "$1" "$remote"
