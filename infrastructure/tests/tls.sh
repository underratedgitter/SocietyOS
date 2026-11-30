#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

render() {
  docker compose --env-file /dev/null -f docker-compose.prod.yml "$@" config --no-env-resolution --format json
}

render | jq -e '
  (.services.nginx.ports | map(.target) | sort) == [80, 443]
  and (.services.nginx.secrets | map(.source) | sort) == ["nginx_tls_cert", "nginx_tls_key"]
' >/dev/null
render -f docker-compose.preview.yml | jq -e '
  (.services.nginx.ports | map(.target)) == [80]
  and ((.services.nginx.secrets // []) | length) == 0
' >/dev/null
echo 'PASS: production HTTPS and HTTP-only preview wiring'

if ! docker info >/dev/null 2>&1; then
  echo 'SKIP: live HTTPS checks (Docker daemon unavailable)'
  exit 0
fi

fixture=$(mktemp -d)
project="societyos-tls-test-$$"
compose() {
  docker compose --env-file /dev/null -p "$project" -f docker-compose.prod.yml -f "$fixture/compose.yml" "$@"
}
trap 'compose down -v >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
cat > "$fixture/compose.yml" <<'YAML'
services:
  nginx:
    ports: !override ["127.0.0.1::80", "127.0.0.1::443"]
  upstream:
    image: nginx:1.30.6-alpine3.24
    volumes:
      - ${TLS_TEST_UPSTREAM}:/etc/nginx/conf.d/default.conf:ro
    networks:
      private:
        aliases: [api, web]
YAML
cat > "$fixture/upstream.conf" <<'NGINX'
server {
  listen 3000;
  listen 4000;
  add_header Strict-Transport-Security "max-age=0" always;
  location / { return 200 "$http_x_forwarded_proto:$http_x_forwarded_for"; }
}
NGINX

export NGINX_PUBLIC_HOST=app.test
export NGINX_TLS_CERT_FILE="$fixture/fullchain.pem" NGINX_TLS_KEY_FILE="$fixture/privkey.pem"
export TLS_TEST_UPSTREAM="$fixture/upstream.conf"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=app.test \
  -addext subjectAltName=DNS:app.test -keyout "$NGINX_TLS_KEY_FILE" -out "$NGINX_TLS_CERT_FILE" \
  > /dev/null 2>&1
compose up -d --no-deps --wait --wait-timeout 30 upstream nginx
http=$(compose port nginx 80)
https=$(compose port nginx 443)
curl -sS --noproxy '*' --max-time 5 --connect-to "app.test:80:$http" -H 'Host: untrusted.test' \
  -o /dev/null -w '%{http_code} %{redirect_url}\n' 'http://app.test/login?next=%2F' |
  awk '$0 == "308 https://app.test/login?next=%2F" {found=1} END {exit !found}'

secure() {
  curl -sS --noproxy '*' --max-time 5 --cacert "$NGINX_TLS_CERT_FILE" --connect-to "app.test:443:$https" "$@"
}
for path in / /healthz /api/v1/readyz /_next/static/app.js /api/v1/metrics /metrics; do
  case "$path" in /api/v1/metrics|/metrics) status=404 ;; *) status=200 ;; esac
  secure -D "$fixture/headers" -o /dev/null -w '%{http_code}\n' "https://app.test$path" |
    awk -v expected="$status" '$0 == expected {found=1} END {exit !found}'
  awk 'tolower($1) == "strict-transport-security:" {
    count++; sub(/\r$/, ""); if ($0 ~ /max-age=31536000; includeSubDomains$/) valid++
  } END {exit !(count == 1 && valid == 1)}' "$fixture/headers"
done

forwarded=$(secure -H 'X-Forwarded-Proto: http' -H 'X-Forwarded-For: 203.0.113.42' https://app.test/api/v1/readyz)
case "$forwarded" in
  https:203.0.113.42|http:*) echo 'FAIL: proxy trusted a client-supplied forwarding header' >&2; exit 1 ;;
  https:*) ;;
  *) echo 'FAIL: API did not receive HTTPS forwarding information' >&2; exit 1 ;;
esac
node - "${https##*:}" "$NGINX_TLS_CERT_FILE" <<'JS'
const tls = require('node:tls');
const fs = require('node:fs');
const [port, caFile] = process.argv.slice(2);

for (const version of ['TLSv1.2', 'TLSv1.3', 'TLSv1.1']) {
  const socket = tls.connect({
    host: '127.0.0.1', port: Number(port), servername: 'app.test',
    ca: fs.readFileSync(caFile), minVersion: version, maxVersion: version,
    ciphers: 'DEFAULT@SECLEVEL=0',
  });
  socket.setTimeout(5000, () => socket.destroy(new Error('TLS handshake timed out')));
  socket.on('secureConnect', () => {
    socket.end();
    if (version === 'TLSv1.1') {
      console.error('FAIL: TLS below 1.2 accepted');
      process.exitCode = 1;
    }
  });
  socket.on('error', error => {
    if (version === 'TLSv1.1' && error.code === 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION') return;
    console.error(version, error.message);
    process.exitCode = 1;
  });
}
JS
echo 'PASS: HTTPS redirect, trusted certificate, HSTS, forwarding, metrics isolation and TLS versions'
