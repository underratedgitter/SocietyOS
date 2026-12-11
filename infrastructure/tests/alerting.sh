#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

# docker-compose.prod.yml requires a backup archive prefix; this test never archives.
export BACKUP_S3_URI=s3://societyos-backups/test

# With no paging configuration, the production preflight must fail closed.
fixture=$(mktemp -d)
project="societyos-alert-test-$$"
export ALERTMANAGER_WEBHOOK_URL_FILE="$fixture/webhook" ALERTMANAGER_EMAIL_CONFIG_FILE="$fixture/email"
compose() {
  docker compose --env-file /dev/null -p "$project" -f docker-compose.prod.yml \
    -f docker-compose.observability.yml -f "$fixture/compose.yml" "$@"
}
preflight() {
  sh infrastructure/tests/production-secrets.sh -p "$project" -f "$fixture/compose.yml" "$@"
}
trap 'compose down -v >/dev/null 2>&1 || true; rm -rf "$fixture"' EXIT
cat > "$fixture/compose.yml" <<'YAML'
services:
  alertmanager:
    ports: !override ["127.0.0.1::9093"]
    environment:
      ALERTMANAGER_ALLOW_INSECURE_WEBHOOK: ${ALERTMANAGER_ALLOW_INSECURE_WEBHOOK:-}
  webhook:
    image: node:22-bookworm
    command:
      - node
      - -e
      - |
        require('node:http').createServer(async (req, res) => {
          let body = '';
          for await (const chunk of req) body += chunk;
          const page = JSON.parse(body);
          if (page.receiver !== 'on-call' || page.status !== 'firing' ||
              !page.alerts.some(alert => alert.labels.alertname === 'SocietyOSSyntheticPage' &&
                alert.labels.severity === 'critical')) {
            res.writeHead(400).end();
            return;
          }
          console.log('Synthetic page received');
          res.writeHead(204).end();
        }).listen(9090);
    networks: [private]
YAML

if ! docker info >/dev/null 2>&1; then
  echo 'SKIP: Alertmanager preflight and webhook delivery (Docker daemon unavailable)'
  exit 0
fi

chmod 755 "$fixture"
export NGINX_PUBLIC_HOST=app.test
export NGINX_TLS_CERT_FILE="$fixture/fullchain.pem" NGINX_TLS_KEY_FILE="$fixture/privkey.pem"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=app.test \
  -addext subjectAltName=DNS:app.test -keyout "$NGINX_TLS_KEY_FILE" -out "$NGINX_TLS_CERT_FILE" \
  > /dev/null 2>&1
touch "$ALERTMANAGER_WEBHOOK_URL_FILE" "$ALERTMANAGER_EMAIL_CONFIG_FILE"
chmod 644 "$ALERTMANAGER_WEBHOOK_URL_FILE" "$ALERTMANAGER_EMAIL_CONFIG_FILE"
if preflight >"$fixture/preflight.log" 2>&1; then
  echo 'FAIL: production preflight accepted missing paging configuration' >&2
  exit 1
fi
grep -q 'alertmanager_webhook_url' "$fixture/preflight.log"

# Plain-HTTP webhooks leak pages; they need an explicit test-only opt-in.
printf '%s\n' 'http://webhook:9090/alert' > "$ALERTMANAGER_WEBHOOK_URL_FILE"
if preflight >"$fixture/preflight.log" 2>&1; then
  echo 'FAIL: production preflight accepted an http:// webhook URL' >&2
  exit 1
fi
grep -q 'https://' "$fixture/preflight.log"
printf '%s\n' 'https://pager.example.test/alert' > "$ALERTMANAGER_WEBHOOK_URL_FILE"
preflight
printf '%s\n' 'http://webhook:9090/alert' > "$ALERTMANAGER_WEBHOOK_URL_FILE"
export ALERTMANAGER_ALLOW_INSECURE_WEBHOOK=1
preflight
cat > "$fixture/local.yml" <<'YAML'
route:
  receiver: local
receivers:
  - name: local
YAML
cat > "$fixture/local-compose.yml" <<YAML
services:
  alertmanager:
    volumes:
      - $fixture/local.yml:/etc/alertmanager/alertmanager.yml:ro
YAML
if preflight -f "$fixture/local-compose.yml" >"$fixture/preflight.log" 2>&1; then
  echo 'FAIL: production preflight accepted the local placeholder route' >&2
  exit 1
fi
grep -q 'on-call' "$fixture/preflight.log"

printf '%s\n' 'bad smtp configuration' > "$ALERTMANAGER_EMAIL_CONFIG_FILE"
if preflight >"$fixture/preflight.log" 2>&1; then
  echo 'FAIL: production preflight accepted invalid SMTP configuration' >&2
  exit 1
fi
grep -q 'Alertmanager configuration' "$fixture/preflight.log"
cat > "$ALERTMANAGER_EMAIL_CONFIG_FILE" <<'YAML'
- to: on-call@example.test
  from: societyos@example.test
  smarthost: smtp.example.test:587
  auth_username: societyos@example.test
  auth_password: synthetic-test-password
  require_tls: true
YAML
preflight
: > "$ALERTMANAGER_EMAIL_CONFIG_FILE"
compose up -d --wait --wait-timeout 45 webhook alertmanager
compose exec -T alertmanager /bin/amtool config routes test \
  --alertmanager.url=http://127.0.0.1:9093 --verify.receivers=local severity=warning
compose exec -T alertmanager /bin/amtool config routes test \
  --alertmanager.url=http://127.0.0.1:9093 --verify.receivers=on-call \
  alertname=SocietyOSApiDown severity=critical
sh infrastructure/scripts/alert-test-fire.sh "http://$(compose port alertmanager 9093)"
for attempt in $(seq 1 45); do
  if compose logs --no-color webhook | grep -q 'Synthetic page received'; then
    echo 'PASS: production paging preflight and synthetic webhook delivery'
    exit 0
  fi
  sleep 1
done
echo 'FAIL: webhook sink did not receive the synthetic page' >&2
exit 1
