# Deployment guide

This guide describes a single-host Docker Compose deployment with Nginx terminating
HTTPS. The pilot runs one API instance, one web instance, one PostgreSQL
primary, Redis and Mosquitto on a private Docker network.

For a multi-tenant SaaS rollout, replace the single host pieces with a managed
PostgreSQL, managed Redis, a per-device MQTT broker identity and an orchestrator
that can run more than one API replica (see [Scaling limits](#scaling-limits)).

## Topology

```text
Internet / society LAN
        |
        |  HTTPS :443 (HTTP :80 redirects)
   +----+--------------------------------------------------+
   | nginx (compose)                                       |
   |   /            -> web:3000  (Next.js standalone)      |
   |   /api/        -> api:4000  (NestJS)                  |
   |   /healthz     -> api:4000/api/v1/healthz             |
   +----+----------------+----------------+----------------+
        |                |                |
      api:4000         web:3000        (no host ports)
        |
   postgres:5432   redis:6379   mosquitto:1883
```

Nginx publishes ports 80 and 443. Observability UIs bind to loopback.
PostgreSQL, Redis and the MQTT plaintext listener are reachable only on the
Compose network. Remote controllers can use the [opt-in MQTT TLS listener](#remote-controllers).
Nginx forwards the peer address and its own request scheme to the API. The API
trusts that one hop (`trust proxy = 1`) for client IPs and secure-cookie decisions.

## Prerequisites

- A Linux host with Docker Engine 25+ and Docker Compose 2.24.4 or newer.
- 2 vCPU / 4 GB RAM minimum for the pilot; 4 vCPU / 8 GB recommended.
- A DNS name pointing at the host and a TLS certificate for it.
- Outbound access for image pulls, the alert webhook and SMTP if enabled.

## 1. Configure secrets

```bash
umask 077
mkdir -p infrastructure/docker/secrets infrastructure/docker/redis
chmod 700 infrastructure/docker/secrets infrastructure/docker/redis
```

Create these files on the Compose host from your secret manager. Compose mounts
each file read-only under `/run/secrets` in the service that needs it.

| Host path | Contents | Permissions on a rootful Linux host |
| --- | --- | --- |
| `infrastructure/docker/secrets/api_config` | API `KEY=value` settings from the table below, in dotenv syntax | `600`, UID/GID `10001:10001` for the API user |
| `infrastructure/docker/secrets/postgres_password` | PostgreSQL role password on one line | `600` |
| `infrastructure/docker/secrets/postgres_app_password` | Password of the non-owner `societyos_app` role on one line. Only `setup-postgres-app-role.sh` reads it; Compose does not mount it | `600` |
| `infrastructure/docker/secrets/mqtt_health_options` | Two lines, `-u societyos-api` and `-P <API MQTT password>` | `600` |
| `infrastructure/docker/secrets/mqtt_tls_cert` | Broker server certificate and intermediate chain in PEM, leaf first | `644` |
| `infrastructure/docker/secrets/mqtt_tls_key` | Broker's PEM server private key | `600`, UID/GID `1883:1883` for Mosquitto |
| `infrastructure/docker/secrets/nginx_tls_cert` | Public HTTPS certificate chain in PEM, leaf first | `644` |
| `infrastructure/docker/secrets/nginx_tls_key` | PEM private key for the public HTTPS certificate | `600`, owned by root |
| `infrastructure/docker/secrets/alertmanager_webhook_url` | One HTTPS [Alertmanager webhook URL](RELEASE.md#monitoring-and-paging) | `600`, UID/GID `65534:65534` for Alertmanager |
| `infrastructure/docker/redis/password` | Redis password on one line | `600` |

File-backed Compose secrets retain the source file's ownership and mode. After
writing the files, set the API owner with
`sudo chown 10001:10001 infrastructure/docker/secrets/api_config`. Keep the
directories private and all secret files in the secret manager. Use fresh,
high-entropy values for a new deployment.

Install both MQTT TLS files before starting or upgrading the broker. Use a
certificate whose subject alternative name matches the broker DNS name clients
use. On a rootful Linux host, run
`sudo chown 1883:1883 infrastructure/docker/secrets/mqtt_tls_key` and
`sudo chmod 600 infrastructure/docker/secrets/mqtt_tls_key`.

```bash
openssl rand -hex 32   # JWT_ACCESS_SECRET
openssl rand -hex 32   # CREDENTIAL_HMAC_KEY
openssl rand -base64 32 # DEVICE_SECRET_ENC_KEY (must decode to exactly 32 bytes)
openssl rand -hex 24   # POSTGRES_PASSWORD
openssl rand -hex 24   # societyos_app password (postgres_app_password)
openssl rand -hex 24   # Redis password
openssl rand -hex 24   # MQTT_API_PASSWORD
openssl rand -hex 24   # MQTT_DEVICE_PASSWORD
openssl rand -hex 32   # NOTIFICATION_WEBHOOK_SECRET
```

Rules enforced by the API at startup:

- `NODE_ENV=production` requires HTTPS for the web URL, public app URL and
  allowed browser origins. Secure cookies and rate limiting are mandatory.
- `JWT_ACCESS_SECRET` and `CREDENTIAL_HMAC_KEY` must be at least 32 characters
  and must not contain the development placeholders.
- `DEVICE_SECRET_ENC_KEY`, when set, must be 32 bytes of base64. If it is
  omitted the key is derived from `CREDENTIAL_HMAC_KEY`; set it explicitly so
  rotating the HMAC key does not make stored device secrets unreadable.

Match the password files to `DATABASE_URL` and `REDIS_URL` in `api_config`:
`postgres_password` belongs to the owner in `MIGRATION_DATABASE_URL`, and
`postgres_app_password` to the app role in `DATABASE_URL`.
Percent-encode URL credentials where needed. The API's `MQTT_USERNAME` and
`MQTT_PASSWORD` must match the broker account and the two lines in
`mqtt_health_options`.

With production rate limiting enabled, an authentication error blocks API
startup. If Redis fails after startup, `readyz` reports `redis: degraded`.
Authentication limits fail closed and gate verification uses per-process counters.

Losing `CREDENTIAL_HMAC_KEY` invalidates every issued credential hash. Losing
`DEVICE_SECRET_ENC_KEY` makes stored device command secrets unreadable.

### Migrate an existing `.env.production` deployment

1. Back up PostgreSQL and save the old configuration in your secret manager.
   Keep your existing volumes, DB role and database name.
2. Write the API settings to `api_config` from your existing values. Use the
   resolved values for any variables previously expanded by Compose. Preserve
   signing and encryption keys, provider credentials and connection URLs.
3. Write the existing `POSTGRES_PASSWORD` to `postgres_password` and export
   your existing `POSTGRES_USER` and `POSTGRES_DB` if they differ from
   `societyos`. Store those exports with your deployment configuration so
   future Compose runs use the same names. PostgreSQL's startup password file
   initializes new databases. Existing roles keep their current passwords.
4. Keep the Redis password and broker `passwd`/`acl` files. Create
   `mqtt_health_options` using the existing API MQTT username and password.
   Apply the file permissions above.
5. Pull the release images and recreate the services using the commands in step 3.
   Verify service health and keep the legacy file in secure backup storage.

### API settings in `api_config`

Compose sets `NODE_ENV=production`, `API_PORT=4000` and `ENABLE_SWAGGER=false`
directly on the API container.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string the API serves with. Use the non-owner app role (`postgresql://societyos_app:<password>@postgres:5432/societyos?schema=public`) so [row-level security](RLS.md) applies |
| `MIGRATION_DATABASE_URL` | recommended | Owner connection string used only by `prisma migrate deploy` at container start (`postgresql://societyos:<password>@postgres:5432/societyos?schema=public`). Must name the same host, database and schema as `DATABASE_URL`. If unset, migrations use `DATABASE_URL` and the API logs a warning: with an owner `DATABASE_URL`, tenant isolation is application-only |
| `DATABASE_CONNECTION_LIMIT` | no | Prisma connections per API process (1-500); default `10`. Size it so replicas × limit stays under PostgreSQL `max_connections`. A `connection_limit` already in `DATABASE_URL` wins |
| `DATABASE_POOL_TIMEOUT` | no | Seconds a query waits for a free pooled connection before failing (1-600); default `10`. A `pool_timeout` already in `DATABASE_URL` wins |
| `WEB_URL` | yes | Public HTTPS origin; used for CORS, cookies and links |
| `APP_BASE_URL` | no | Base URL in notifications; defaults to `WEB_URL` |
| `JWT_ACCESS_SECRET` | yes | Signs access tokens (32+ chars) |
| `JWT_ISSUER` / `JWT_AUDIENCE` | no | Token `iss`/`aud`; default `societyos-api` / `societyos-clients` |
| `CREDENTIAL_HMAC_KEY` | yes | Keyed hash for PIN/QR credentials (32+ chars) |
| `CREDENTIAL_HMAC_KEY_ID` | no | Key version stored with each hash; default `v1` |
| `DEVICE_SECRET_ENC_KEY` | recommended | Base64 32-byte key that encrypts device command secrets |
| `REDIS_URL` | yes (prod stack) | `redis://:<password>@redis:6379`; password must match `infrastructure/docker/redis/password`. Missing or invalid configuration blocks startup with production rate limiting enabled |
| `MQTT_URL` | no | Broker URL, e.g. `mqtt://mosquitto:1883`; devices degrade without it |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | with MQTT | Broker identity for the API |
| `MQTT_TLS_REJECT_UNAUTHORIZED` | no | Defaults to `true`. Production requires certificate verification |
| `COOKIE_SECURE` | no | Defaults to `true` in production; keep it true |
| `RATE_LIMIT_ENABLED` | no | Defaults to `true` |
| `ACCESS_BACKFILL_WINDOW_HOURS` | no | Maximum age of a manually backfilled access entry in hours. Use a positive integer. Defaults to `72` |
| `GUARD_GATE_OPEN_WINDOW_SECONDS` | no | Seconds after an allowed guard verification in which the same guard can issue one **Open gate** command at that access point. Defaults to `60` and accepts integers from `1` to `300` |
| `CORS_ORIGINS` | no | Extra comma-separated origins; `WEB_URL` is always allowed |
| `NOTIFICATION_WEBHOOK_URL` / `NOTIFICATION_WEBHOOK_SECRET` | no | Outbound notification delivery |
| `SMS_PROVIDER` / `TWILIO_*` / `MSG91_*` | no | Automated SMS delivery (`twilio`, `msg91`, or `mock`) |
| `EMAIL_PROVIDER` / `RESEND_API_KEY` / `EMAIL_FROM` | no | Transactional email such as resident password-set invites (`resend`, or `mock` which only logs) |
| `WHATSAPP_PROVIDER` / `WHATSAPP_*` | no | WhatsApp Business / Twilio WhatsApp delivery |
| `EXPO_ACCESS_TOKEN` / `WEB_PUSH_*` | no | Mobile Expo Push and Web Push notification delivery |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | no | Razorpay order creation, signature verification and webhook verification |
| `STRIPE_SECRET_KEY` / `STRIPE_PUBLISHABLE_KEY` / `STRIPE_WEBHOOK_SECRET` | no | Stripe payment intent creation & webhook processing |
| `DEVICE_HEALTH_RETENTION_DAYS` / `NOTIFICATION_RETENTION_DAYS` / `GATE_COMMAND_RETENTION_DAYS` / `SECURITY_ALERT_RETENTION_DAYS` / `AUDIT_LOG_RETENTION_DAYS` / `RETENTION_DELETE_BATCH_SIZE` | no | Age-based purge windows in days (defaults 30 / 90 / 180 / 365 / 365; `0` keeps forever) and rows per delete batch (1000). See [DATA_INVENTORY](DATA_INVENTORY.md) |
| `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_NAME` | no | Defaults for `dist/cli/bootstrap-admin.js` when flags are omitted |

Configure these outside the secret files.

| Variable | Where | Purpose |
| --- | --- | --- |
| `POSTGRES_USER` / `POSTGRES_DB` | Compose shell environment | Both default to `societyos`. Set custom values before running Compose and match them in `DATABASE_URL` |
| `NODE_EXTRA_CA_CERTS` | API container environment via a Compose override | For a private MQTT CA, mount the PEM bundle and set this to its container path so Node can load it at startup |
| `API_INTERNAL_URL` | web image build arg (compose sets `http://api:4000`) | Target of the Next.js `/api/v1` rewrite. Baked in at build time; changing it at runtime has no effect |
| `NGINX_PUBLIC_HOST` | Compose shell environment | Required. Set to the certificate DNS name without a scheme or port. This is the HTTP redirect target. The production preflight rejects an empty or `localhost` value |
| `NGINX_HTTP_DEVICE_PUSH` | Compose shell environment | `off` (default) or `on`. When `on`, port 80 serves only `/iclock/` and `/api/v1/device-api/push/` over plain HTTP for terminals that cannot use TLS; everything else still redirects. See [Terminate TLS](#4-terminate-tls) |
| `NGINX_HTTP_BIND` / `NGINX_HTTPS_BIND` | Compose shell environment | Host binds for Nginx, default `0.0.0.0:80` and `0.0.0.0:443` |
| `NGINX_TLS_CERT_FILE` / `NGINX_TLS_KEY_FILE` | Compose shell environment | Override the host paths for the HTTPS certificate chain and private key |
| `ALERTMANAGER_WEBHOOK_URL_FILE` / `ALERTMANAGER_EMAIL_CONFIG_FILE` | Compose shell environment | Override the webhook secret path and enable optional [SMTP settings](RELEASE.md#monitoring-and-paging) |
| `MQTT_TLS_CERT_FILE` / `MQTT_TLS_KEY_FILE` | Compose shell environment | Override the host paths for the broker's PEM certificate chain and server key |
| `MQTT_TLS_BIND` | Compose shell environment | Host IP and port when using `docker-compose.mqtt-tls.yml`. Defaults to `127.0.0.1:8883` |

## 2. Generate broker credentials

Mosquitto refuses to start without the mounted password and ACL files; create
them before the first `up`:

```bash
MQTT_API_PASSWORD='...' \
  sh infrastructure/scripts/generate-mqtt-credentials.sh
```

The script writes `infrastructure/docker/mosquitto/passwd` and `acl` with mode
`600`, owned by the broker's `mosquitto` user (uid 1883) so the broker can read
them after dropping root; both are git-ignored. Use `sudo` to copy them into
your secret manager. The ACL gives the API read/write on `society/#`
and gives devices access only to their own command, acknowledgement, event,
health and telemetry topics.

On a fresh install, this creates only the API identity so it can start before
any society or device exists. When the IDs are already known, bootstrap can also
create one device by passing `SOCIETY_ID`, `DEVICE_ID` and
`MQTT_DEVICE_PASSWORD`. To add controllers to an existing broker, repeat the
following for each controller with its own generated password.

```bash
MQTT_ADD_DEVICE=1 SOCIETY_ID='<society UUID>' DEVICE_ID='<device UUID>' \
  MQTT_DEVICE_PASSWORD="$device_password" \
  sh infrastructure/scripts/generate-mqtt-credentials.sh
```

Set `device_password` from your secret manager before running the command.
The default username is `device-<device UUID>`. Set `DEVICE_USERNAME` to
provide a custom username. The script rejects duplicate usernames and preserves
the existing identities. Keep the MQTT password separate from the controller's
HTTP token.

```text
user device-<device UUID>
topic read society/<society UUID>/device/<device UUID>/commands
topic write society/<society UUID>/device/<device UUID>/acknowledgements
topic write society/<society UUID>/device/<device UUID>/events
topic write society/<society UUID>/device/<device UUID>/health
topic write society/<society UUID>/device/<device UUID>/telemetry
```

After provisioning devices or renewing the certificate, recreate Mosquitto
with the same Compose files and bind settings used to start it. Run
`sos up -d --no-deps --force-recreate mosquitto`. Recreation picks up new
bind-mounted files and briefly disconnects clients.

### Remote controllers

The API and broker health check use authenticated MQTT on `1883` over the
private Compose bridge. This keeps the in-stack connection independent of TLS
hostname and CA configuration. Remote controllers use MQTT over TLS 1.2 or
newer on `8883`. Both listeners require credentials.

To publish the TLS port, add `-f docker-compose.mqtt-tls.yml` to the
[production Compose file list](RUNBOOK.md) before the digest override.
Export `MQTT_TLS_BIND` with the host IP reachable from the device network,
such as `192.0.2.10:8883`. Restrict ingress to controller networks and run
`sos up -d --no-deps --force-recreate mosquitto`.

Configure each controller with `mqtts://<broker DNS name>:8883`, its own
username and password, and the issuing CA bundle if the broker uses a private
CA. The TLS override defaults to a loopback bind. If the API also connects via
TLS, use an `mqtts://` URL that matches the certificate and mount the issuing CA
bundle read-only in the API container. Set `NODE_EXTRA_CA_CERTS` to that
container path before Node starts. Production requires certificate verification.

### Local TLS testing

Run `sh infrastructure/scripts/generate-mqtt-dev-certificates.sh` to generate a
seven-day CA and server certificate under
`infrastructure/docker/mosquitto/tls-dev/`. The server certificate covers
`localhost`, `mosquitto`, and the IPv4 and IPv6 loopback addresses. Point
`MQTT_TLS_CERT_FILE` and `MQTT_TLS_KEY_FILE` at `server.crt` and `server.key`,
respectively, and use the MQTT override with its loopback bind. On rootful
Linux, give UID/GID `1883:1883` ownership of the server key.

Set the device simulator's `MQTT_URL=mqtts://localhost:8883`, its own
`MQTT_USERNAME` and `MQTT_PASSWORD`, and `MQTT_CA_FILE` to the generated
`ca.crt`. Run `sh infrastructure/tests/mqtt-tls.sh` for configuration checks
and an isolated live broker test when Docker is running.

## 3. Deploy by digest

Set the host variables from sections 1 and 2, install the [HTTPS certificate](#4-terminate-tls),
and define [the production alias](RUNBOOK.md). Prepare the host's API and web
digest override as described in the [release guide](RELEASE.md#deploy-and-roll-back-by-digest).

Validate the production wiring, HTTPS host and certificate, and paging
configuration with the same overlays. Pass any additional host overlays before
the digest file. The preflight rejects an empty or `localhost` `NGINX_PUBLIC_HOST`,
an unreadable or mismatched certificate and key, a certificate that does not
cover the host, and a webhook URL that is not HTTPS. Reading the key may need
`sudo`. Continue only after preflight succeeds.

```bash
sh infrastructure/tests/production-secrets.sh -f /etc/societyos/compose.digest.yml
```

Create the API's database role before its first start. The script is
idempotent; it creates or updates `societyos_app` (`LOGIN`, `NOBYPASSRLS`, DML
only, no access to `_prisma_migrations`) and keeps the password out of process
arguments:

```bash
# Configure the backup secrets and build PostgreSQL first (section 5).
sos build postgres
sos up -d --wait postgres
COMPOSE_DISABLE_ENV_FILE=1 APP_DB_PASSWORD_FILE=infrastructure/docker/secrets/postgres_app_password \
  sh infrastructure/scripts/setup-postgres-app-role.sh
```

```bash
sos pull api web
sos up -d --no-build --wait
sos ps
sos logs api | grep 'RLS:'
```

The last command should print `RLS: enforced for database role "societyos_app"`.
To enable this on a deployment that predates it, follow the
[RLS rollout runbook](RLS.md#enable-on-an-existing-deployment).

The API and its Node CLI commands load `api_config` in the Compose stack.
The API image applies `prisma migrate deploy` on start as the owner in
`MIGRATION_DATABASE_URL`, then serves as the app role in `DATABASE_URL`. It never
runs `prisma migrate dev`. No seed
runs in production; demo accounts and fixture credentials must never be created
there. Create the first platform administrator explicitly:

```bash
bootstrap_password_file=$(mktemp)
openssl rand -base64 24 > "$bootstrap_password_file"
sos exec -T api \
  node dist/cli/bootstrap-admin.js --email ops@example.com --name "Operations" \
  < "$bootstrap_password_file"
```

Retrieve the temporary password from the private file through your secure
credential handoff. Change it at first sign-in and remove the file afterward.
The command creates the first account and its `PLATFORM_ADMIN_BOOTSTRAPPED`
audit entry in one transaction. It refuses to run once a platform administrator
exists. Enroll app TOTP at first sign-in, then use **Invite platform admin** in
the Platform Console to add a second administrator. See
[Invite a platform administrator](RUNBOOK.md#invite-a-platform-administrator).

Verify:

```bash
curl -fsS "https://$NGINX_PUBLIC_HOST/healthz"
curl -fsS "https://$NGINX_PUBLIC_HOST/api/v1/readyz"
```

`readyz` returns `503` when PostgreSQL is unreachable. `redis` and `mqtt`
report `degraded` rather than failing readiness, because both have documented
fallbacks.

## 4. Terminate TLS

Point DNS at the host and allow inbound TCP 80 and 443. Export
`NGINX_PUBLIC_HOST` as that DNS name and set `WEB_URL`, `APP_BASE_URL`, and the
browser origin settings in `api_config` to its HTTPS origin. Keep secure cookies
enabled. Install the certificate chain and private key at the paths in section 1.

Nginx redirects HTTP to the configured HTTPS hostname with a 308 that preserves
the path and query. It negotiates TLS 1.2 or 1.3 and adds HSTS
(`max-age=31536000; includeSubDomains`) on HTTPS responses.

### Migrate from a terminator-fronted deployment

Earlier releases published Nginx on `127.0.0.1:80` behind a TLS terminator, tunnel
or load balancer that forwarded plain HTTP. Nginx now terminates TLS itself and
does not read `X-Forwarded-For` or `X-Forwarded-Proto` from an upstream. Do
this before you recreate Nginx on such a host:

1. Remove the terminator from the path to Nginx, or point its public DNS name at
   the host directly. A same-host terminator must release ports 80 and 443; a
   tunnel or load balancer must stop forwarding HTTP to Nginx. If it only
   forwards TCP unchanged, Nginx sees the forwarder's address for every client
   and they share one per-IP rate limit.
2. Install the certificate and key at the paths in section 1, export
   `NGINX_PUBLIC_HOST`, and set `NGINX_HTTP_BIND` and `NGINX_HTTPS_BIND` if
   the defaults (`0.0.0.0:80` and `0.0.0.0:443`) are wrong for the host.
3. Run the [preflight](#3-deploy-by-digest), then recreate Nginx.

Skipping step 1 gives an endless 308 redirect between the terminator and Nginx,
a port clash on 80 or 443, and one shared rate limit for all users.

### HTTP-only terminals

Some ZKTeco ADMS terminals cannot use TLS and push events to `/iclock/` over
HTTP. Terminals that call `/api/v1/device-api/push/` may be in the same
position. By default these paths are redirected like everything else, which such
terminals do not follow. To serve only these two path prefixes over HTTP on
port 80, export `NGINX_HTTP_DEVICE_PUSH=on` and recreate Nginx. Other paths
keep the HTTPS redirect. The value must be exactly `on` or `off`: Nginx fails to
start on anything else, and the production preflight rejects it.

Cleartext carries the push token in the URL and the event data, including
attendance records and face pictures, so anyone on the network path can read or
replay it. Enable this only for terminals on a trusted, isolated network, bind
port 80 to that network with `NGINX_HTTP_BIND`, and prefer HTTPS-capable
terminals wherever possible.

### ACME issuance and renewal

Use an ACME client such as Certbot on the host. DNS-01 works with the HTTP
redirect in place. For manual issuance, run
`certbot certonly --manual --preferred-challenges dns -d "$NGINX_PUBLIC_HOST"`
and publish the requested TXT record. For unattended renewals, configure the
client with your DNS provider's plugin and credentials.

Use a deploy hook to install the renewed `fullchain.pem` and `privkey.pem` at
the mounted secret paths with the modes in section 1. After both files are in
place, use the deployment's full Compose file list and exported host settings
to run `sos up -d --no-deps --force-recreate --wait nginx`. Recreation remounts
files replaced during renewal. Verify the certificate over the public hostname
and run `sh infrastructure/nginx/assert-metrics-denied.sh "https://$NGINX_PUBLIC_HOST"`.

Run `sh infrastructure/tests/tls.sh` for an isolated HTTPS check with a
generated certificate.

## 5. Backups and restore

### Configure the offsite store

1. Provision an S3-compatible bucket and a dedicated prefix for each writable
   PostgreSQL cluster. Give the production backup credential list access within
   that prefix and object read, write, multipart abort and delete permissions.
   Use a separate read-only credential on the recovery host. Exclude the WAL-G
   prefixes (`basebackups_005/` and `wal_005/`) from bucket expiry rules so
   WAL-G can keep each retained base backup and its required WAL together.
   For a versioned bucket, set a separate lifecycle for noncurrent versions and
   incomplete multipart uploads.
2. On an offline recovery workstation, generate a dedicated RSA OpenPGP key
   with GnuPG. For example, use `gpg --quick-generate-key "$KEY_UID" rsa3072 encr 0`
   with a unique operator-chosen `KEY_UID`. Export the public key with
   `gpg --armor --export "$KEY_UID"` and install it as
   `infrastructure/docker/secrets/backup_public_key`. Escrow the private key
   and passphrase with the recovery custodians. Only the public key goes to the
   production host. Use a fresh S3 prefix and immediately take a full base
   backup when rotating the key. Keep the old key and prefix for their recovery
   window.
3. Install `infrastructure/docker/secrets/backup_s3_credentials` as mode `0600`
   on the production host. Use the AWS shared credentials file format with a
   `[default]` profile, `aws_access_key_id` and `aws_secret_access_key`. Export
   the following settings in the host's deploy environment.

   | Setting | Value |
   | --- | --- |
   | `BACKUP_S3_URI` | Required. For example, `s3://societyos-backups/site-a` |
   | `BACKUP_S3_ENDPOINT` | HTTPS endpoint for S3-compatible providers. Leave unset for AWS S3 |
   | `BACKUP_S3_REGION` | Bucket region, default `us-east-1` |
   | `BACKUP_S3_PATH_STYLE` | Set to `true` if required by the provider |

4. Build and recreate PostgreSQL during the deployment window. The image keeps
   PostgreSQL 17 on Alpine and pins WAL-G v3.0.9 with release checksums. It
   continues to use the existing `postgres_data` volume. Run the first full
   base backup as soon as PostgreSQL is healthy.

   ```bash
   export COMPOSE_FILE=docker-compose.prod.yml
   # Append every active overlay to COMPOSE_FILE, in deployment order, using ':'.
   docker compose --env-file /dev/null build postgres
   docker compose --env-file /dev/null up -d --wait postgres
   sh infrastructure/scripts/backup-postgres.sh --base
   sh infrastructure/scripts/backup-postgres.sh
   ```

   A new, empty PostgreSQL data directory refuses a prefix that already holds
   backups. Use a new prefix after any re-initialization (see the
   [runbook](RUNBOOK.md#after-a-re-initialization-or-disaster-recovery)).

   Use the same `COMPOSE_PROJECT_NAME` and ordered Compose files for deploys,
   backups and production restores. Export any overlay interpolation values
   in the shell. Run these commands from the repository root. Compose aborts
   if `BACKUP_S3_URI` is unset. The local preview overlay does not archive and
   needs no backup key or credentials. MinIO in the [integration test](../infrastructure/tests/backup-restore.sh)
   supplies disposable fixtures for a local rehearsal.

### Schedule and verify backups

The logical job streams a custom-format `pg_dump` into GnuPG and uploads only
ciphertext to `logical/` under the configured prefix. It prints the object key
and prunes matching objects older than `RETENTION_DAYS` (default 30) after a
successful upload. WAL-G encrypts base backups and WAL with the same public key.
The base job keeps `PITR_RETAIN_FULL` full backups (default 31, minimum 2) and
prunes WAL through WAL-G. Give the PostgreSQL container enough temporary disk
space for one encrypted dump. Install both entries in the deploy account's
crontab, with Docker on cron's `PATH` and writable log files. Set the same
Compose project, ordered files and overlay interpolation variables used for
deployment. The scripts run Compose with `--env-file /dev/null`, so cron must
set `BACKUP_S3_URI`, which `docker-compose.prod.yml` requires, and any
`BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION` and `BACKUP_S3_PATH_STYLE` values
used at deployment. Cron does not read your shell profile or the deploy
environment. The example schedules one of each per day in the host's timezone.

```cron
COMPOSE_FILE=docker-compose.prod.yml
BACKUP_S3_URI=s3://societyos-backups/site-a
# Only for S3-compatible providers or when the defaults do not fit:
BACKUP_S3_ENDPOINT=https://s3.example.com
BACKUP_S3_REGION=us-east-1
BACKUP_S3_PATH_STYLE=true
15 2 * * * cd /opt/societyos && /bin/sh infrastructure/scripts/backup-postgres.sh >> /var/log/societyos-logical-backup.log 2>&1
45 2 * * * cd /opt/societyos && /bin/sh infrastructure/scripts/backup-postgres.sh --base >> /var/log/societyos-base-backup.log 2>&1
```

#### Legacy plaintext dumps

Earlier releases of `backup-postgres.sh` wrote unencrypted `*.dump` files to
`$BACKUP_DIR` (default `./backups`) and pruned them there. The current jobs
never read, upload or prune that directory, so the old files stay on the host
as plaintext production data until you remove them. At cutover, on the host
that ran the old script:

1. Keep a legacy dump only if you still need it. Encrypt it to the backup
   public key and upload it with the rest of your retained backups, for example
   `gpg --batch --trust-model always --recipient "$KEY_UID" --output old.dump.gpg
   --encrypt old.dump`, then confirm that `gpg --list-packets old.dump.gpg`
   shows a public-key encrypted packet.
2. Delete the plaintext files, for example
   `find "$BACKUP_DIR" -name '*.dump' -type f -exec shred -u {} +`, and remove
   the old cron entry that ran the previous script. `shred` cannot reach
   copies on SSDs, copy-on-write filesystems or snapshots, so also expire host
   and volume snapshots that captured the directory.
3. Remove `BACKUP_DIR` from the deploy environment and confirm the directory is
   empty.

Take a logical backup before migrations. Run the [recovery drill](RUNBOOK.md#restore-and-disaster-recovery)
with the escrowed key before go-live and after backup or schema changes.
Keep configuration, application encryption keys and broker credentials in the
secret manager. Redis and Mosquitto data volumes are disposable.

## 6. Upgrades and rollback

Run the [production preflight](#3-deploy-by-digest) for the target release.
Follow the [digest rollout and rollback procedure](RELEASE.md#deploy-and-roll-back-by-digest)
with the same Compose files for every recreate.

Migrations are forward-only. Take a backup before an upgrade with a migration.
If a migration is incompatible with the previous image pair, restore the
pre-upgrade dump before starting the previous images.

To stop enforcing row-level security without a schema change, point
`DATABASE_URL` back at the owner and recreate the API. See
[RLS rollback](RLS.md#roll-back). For a production restore into a new cluster,
run `setup-postgres-app-role.sh` to create the app role before
following the [logical restore procedure](RUNBOOK.md#restore-a-logical-backup).

Some migrations create indexes with `CREATE INDEX CONCURRENTLY` so that busy tables
(`DeviceHealthLog`, `AuditLog`, `Notification`) are not write-locked. Each such migration holds
exactly one statement, because PostgreSQL rejects `CONCURRENTLY` inside a transaction. If a build is
interrupted it leaves an `INVALID` index and `IF NOT EXISTS` will skip it: find it with
`SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`, `DROP INDEX CONCURRENTLY` it and
re-run `prisma migrate deploy`.

## 7. Health and logs

- `GET /healthz` — liveness, no dependencies.
- `GET /api/v1/readyz` — PostgreSQL plus Redis/MQTT component status.
- `sos ps` — container health checks.
- `sos logs -f api web nginx` — service
  logs. The API logs one line per 5xx with the request ID; clients receive the
  same `x-request-id`, which is also the `requestId` in error responses.

Point your uptime monitor at `/healthz` and an alert at `/api/v1/readyz`
returning non-200. A `degraded` broker or Redis shows up in `readyz` and should
page only if gate verification is affected.

For offline-enabled gate readers, update the API before the edge connector so
its authenticated snapshot includes MQTT readiness. Monitor the connector's
health logs and the admin Security Alerts view for output, audit, clock and
offline replay faults. These alerts describe the controller's reports and API
replay results. See [Edge offline gate control](EDGE_OFFLINE.md) for alert names
and commissioning checks.

### Optional on-site edge hardware

Commission the local inputs and relays on a restricted hardware network before
enabling live actuation. Record fire-safety professional approval for each
entry configured to release on a fire alarm. Test the independent emergency
release and obstruction interlocks with the connector powered off.
[Edge hardware configuration and commissioning](EDGE_OFFLINE.md#built-in-hardware-adapters)

## Scaling limits

The pilot stack is deliberately single-instance:

- The maintenance sweep (`MaintenanceService`) runs in-process in every API
  replica. Its updates are idempotent, but move it to a queue with a
  distributed lock before running several replicas.
- MQTT subscriptions assume one API consumer. Multiple replicas would each
  receive acknowledgements; make ack handling idempotent or dedicate a worker.
- Production rate limiting requires Redis at startup. A later outage denies
  authentication requests and leaves per-process limits for gate verification.
- Sessions, idempotency records and passes live in PostgreSQL, so they are
  already shared.

For a wider rollout, also replace the shared `societyos-device` broker identity
with one credential per controller (see the operations runbook).

## Preview stack

To exercise the real images locally over HTTP, create the database, API and
MQTT secrets with throwaway credentials, then run the preview overlay.

```bash
export BACKUP_S3_URI=s3://preview-unused/preview
docker compose -f docker-compose.prod.yml -f docker-compose.preview.yml \
  up -d --build
docker compose -f docker-compose.prod.yml -f docker-compose.preview.yml \
  exec -T api node_modules/.bin/tsx prisma/seed.ts
```

Preview PostgreSQL runs stock PostgreSQL without WAL archiving, so it needs no backup key or S3 credentials, but Compose still requires `BACKUP_S3_URI` to be set to any placeholder. The overlay also sets `NODE_ENV=development`, lowers the HTTPS-only check and
mounts `apps/api/prisma/seed.ts` and `apps/api/src` for the preview seed. Never expose it publicly.
