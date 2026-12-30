#!/bin/sh
# Boots the Compose files in each supported arrangement and checks them. It uses
# its own project and removes it, volumes included, when it ends.
#
#   TSUZUNOWA_SERVER_IMAGE=... TSUZUNOWA_WEB_IMAGE=... hosting/docker/smoke.sh
set -eu
cd "$(dirname "$0")"

: "${TSUZUNOWA_SERVER_IMAGE:?}" "${TSUZUNOWA_WEB_IMAGE:?}"
NODE=${NODE:-node}
export COMPOSE_PROJECT_NAME=${SMOKE_PROJECT_NAME:-tsuzunowa-smoke}
export TSUZUNOWA_GATEWAY_SUBNET=${TSUZUNOWA_GATEWAY_SUBNET:-10.213.78}
export TSUZUNOWA_HTTP_PORT=19400 TSUZUNOWA_HTTPS_PORT=19443 TSUZUNOWA_API_PORT=19300
unset TSUZUNOWA_SITE_ADDRESS TSUZUNOWA_CERTIFICATE TSUZUNOWA_API_PREFIX \
  TSUZUNOWA_EXTERNAL_PROXIES TSUZUNOWA_BIND_ADDRESS TSUZUNOWA_SETUP_LINK \
  COMPOSE_FILE || true

work=$(mktemp -d)
gateway() { docker compose -f release.yaml "$@"; }
external() { docker compose -f release.yaml -f external-proxy.yaml "$@"; }
cleanup() {
  status=$?
  trap - EXIT
  [ "$status" = 0 ] || gateway logs --no-color --tail 80 web server || true
  gateway down --volumes --remove-orphans || true
  rm -f "$work/root.crt" "$work/root-again.crt"
  rmdir "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

echo '== Built-in gateway over HTTP'
gateway up -d --wait --wait-timeout 180
for service in postgres valkey server; do
  published=$(docker inspect -f '{{range $port, $to := .HostConfig.PortBindings}}{{$port}} {{end}}' "$(gateway ps -q "$service")")
  [ -z "$published" ] || { echo "$service is published: $published"; exit 1; }
done
test "$(gateway exec -T web id -u)" != 0
gateway exec -T -e EXPECTED_BUILD_VERSION -e EXPECTED_BUILD_SHA server \
  node --input-type=module < runtime-smoke.mjs
WEB_SMOKE_URL=http://127.0.0.1:19400 $NODE web-smoke.mjs
WEB_SMOKE_URL=http://127.0.0.1:19400 $NODE gateway-smoke.mjs

echo '== Without settings, anyone registers on a new server right away'
setup_link() { grep -o 'http[^ ]*/setup#token=[A-Za-z0-9_-]*' | tail -n 1; }
[ -z "$(gateway logs --no-color --no-log-prefix server | setup_link)" ]
WEB_SMOKE_URL=http://127.0.0.1:19400 $NODE setup-smoke.mjs

echo '== With the setting, the first operator registers with the link from the log'
gateway down --volumes
export TSUZUNOWA_SETUP_LINK=true
gateway up -d --wait --wait-timeout 180
first=$(gateway logs --no-color --no-log-prefix server | setup_link)
second=$(gateway exec -T server node apps/server/dist/setup-link.js | setup_link)
[ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ]
REPLACED_SETUP_LINK=$first SETUP_LINK=$second \
  WEB_SMOKE_URL=http://127.0.0.1:19400 $NODE setup-smoke.mjs
if gateway exec -T server node apps/server/dist/setup-link.js; then
  echo 'A server that is set up gave out another link.'; exit 1
fi

echo '== Built-in gateway over HTTPS with its own certificate authority'
export TSUZUNOWA_SITE_ADDRESS=localhost TSUZUNOWA_CERTIFICATE=internal
gateway up -d --wait --wait-timeout 60 web
authority=/data/caddy/pki/authorities/local/root.crt
gateway cp "web:$authority" "$work/root.crt"
export NODE_EXTRA_CA_CERTS="$work/root.crt"
WEB_SMOKE_URL=https://localhost:19443 $NODE web-smoke.mjs
WEB_SMOKE_URL=https://localhost:19443 $NODE gateway-smoke.mjs
gateway up -d --wait --wait-timeout 60 --force-recreate web
gateway cp "web:$authority" "$work/root-again.crt"
cmp "$work/root.crt" "$work/root-again.crt"
unset NODE_EXTRA_CA_CERTS TSUZUNOWA_SITE_ADDRESS TSUZUNOWA_CERTIFICATE

echo '== Behind another proxy, without the built-in gateway'
external up -d --wait --wait-timeout 60
WEB_SMOKE_URL=http://127.0.0.1:19400 $NODE web-smoke.mjs
$NODE -e "fetch('http://127.0.0.1:19300/config').then(async r => process.exit(r.ok && (await r.json()).version ? 0 : 1))"
echo 'All arrangements passed.'
