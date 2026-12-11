# Image releases

Use semantic versions. Increment patch for compatible fixes, minor for compatible features, and major for breaking changes. Create an annotated `vMAJOR.MINOR.PATCH` tag on a reviewed commit after its CI passes. Prerelease suffixes such as `-rc.1` are supported. Omit `+build` metadata because OCI tags cannot contain `+`. This workflow publishes API, web and edge-connector images for Linux amd64.

```sh
git tag -a v1.2.3 <reviewed-commit-sha> -m "Release v1.2.3"
git push origin refs/tags/v1.2.3
```

A tag push starts the [release workflow](../.github/workflows/release.yml). Its first job fails the release unless the `ci.yml` workflow has a successful run for the tagged commit, so wait for CI to finish before tagging (a re-run after CI passes is enough). The API image receives the tag as `APP_VERSION` and the commit as `APP_GIT_SHA`; `/api/v1/healthz` and Swagger report them, and fall back to the `package.json` version when unset. Re-run the existing run or use `gh workflow run release.yml --ref v1.2.3` for an existing tag. Keep release tags fixed and use a new patch tag for a release fix. The GitHub repository needs permission to publish to both GHCR packages. The workflow uses its repository-scoped token.

The workflow builds `ghcr.io/<owner>/societyos-api`, `ghcr.io/<owner>/societyos-web` and `ghcr.io/<owner>/societyos-edge-connector` with BuildKit SBOM and provenance attestations. It uploads by digest, then uses Trivy to scan all three digests. After every scan passes with zero critical findings, it assigns each image its version (for example, `1.2.3`) and full commit SHA. Take the three immutable references from the Actions job summary. Treat a run as releasable once all images and the job summary are present. The edge-connector image is for site controllers and is not part of the Compose stack; pull it by digest on the site host. CI builds and scans it on every pull request.

## Deploy and roll back by digest

Keep the two digests and their release tag in the deployment record. In the host override `/etc/societyos/compose.digest.yml`, applied last, supply the two full references from the release job. The placeholders below each stand for a 64-character digest.

```yaml
services:
  api:
    image: ghcr.io/<owner>/societyos-api@sha256:<api-digest>
    build: !reset null
  web:
    image: ghcr.io/<owner>/societyos-web@sha256:<web-digest>
    build: !reset null
```

Follow the [deployment guide](DEPLOYMENT.md#3-deploy-by-digest) for host setup
and preflight. Authenticate the deployment host for read access if the packages
are private. Use the [production alias](RUNBOOK.md) to pull both images with
`sos pull api web` and reconcile the stack with `sos up -d --no-build --wait`.
Verify the public HTTPS health endpoint and the access flow before closing the
release.

To roll back, restore the previous release's pair of digest references, pull both, and reconcile with the same command. The API applies database migrations at startup. Check schema compatibility with the previous API before changing the image pair. For a schema-incompatible rollback, follow the database recovery procedure in the [operations runbook](RUNBOOK.md).

## Cutover to encrypted backups and PITR

The production PostgreSQL service now archives WAL with `archive_mode=on`. Before you recreate `postgres` with this release, make sure that:

- `BACKUP_S3_URI` is exported in the deploy environment (and set in the cron environment for the backup jobs). Compose refuses to start without it. Set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION` and `BACKUP_S3_PATH_STYLE` as the provider requires.
- The `backup_s3_credentials` and `backup_public_key` secret files exist under `infrastructure/docker/secrets/`, as described in [Backups and restore](DEPLOYMENT.md#5-backups-and-restore).
- The bucket is reachable from the host and the credential can write to the prefix.

With `archive_mode=on`, PostgreSQL keeps each WAL segment until it archives it. If the bucket, credentials or key are wrong or unreachable, archiving fails, `pg_wal` grows without limit, and the database stops when the volume fills. Monitor `pg_stat_archiver` on the host, for example:

```sh
docker compose --env-file /dev/null exec -T postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT failed_count, last_failed_time, last_archived_time FROM pg_stat_archiver"'
```

Alert when `failed_count` increases, when `last_failed_time` is later than `last_archived_time`, or when `last_archived_time` is older than your recovery point objective. Also watch `pg_wal` size and free disk on the `postgres_data` volume. After recreating `postgres`, confirm `last_archived_time` advances and take the first base backup before closing the release.

## Monitoring and paging

The production alias applies `docker-compose.observability.yml` before the
host digest override. Prometheus scrapes the API at `api:9464` on the private
network. Nginx denies both `/metrics` and `/api/v1/metrics`.

For remote triage, use an SSH tunnel to the host's loopback interfaces.
Prometheus uses port 62900, Alertmanager uses 62903, and Grafana uses 62300.
Grafana provisions the SocietyOS Operations dashboard and a Prometheus
datasource. Change the Grafana administrator password at first login.

The [alert rules](../infrastructure/observability/alerts.yml) monitor API and
database availability, errors and latency, gate failures, MQTT, the notification
outbox, Redis and Alertmanager. Warnings are visible in Alertmanager, and the
`on-call` receiver posts critical alerts as Alertmanager JSON to the URL in
the `alertmanager_webhook_url` Docker secret. Use a PagerDuty,
Opsgenie or Slack integration that accepts Alertmanager webhook payloads, or
point the secret at a compatible relay that translates the payload to the
provider's native format. The webhook URL must use HTTPS; the preflight rejects `http://`.

For optional email delivery alongside the webhook, set
`ALERTMANAGER_EMAIL_CONFIG_FILE` to a private YAML file containing an
Alertmanager `email_configs` list. For example:

```yaml
- to: on-call@example.com
  from: societyos@example.com
  smarthost: smtp.example.com:587
  auth_username: societyos@example.com
  auth_password: "<password from the secret manager>"
  require_tls: true
  send_resolved: true
```

Keep both files outside Git with mode `600` and owner `65534:65534` on a
rootful Linux host. Migrate from `OBS_ALERTMANAGER_CONFIG` by moving the
destination to the webhook secret and any SMTP settings to the optional
email secret. Run the [production preflight](DEPLOYMENT.md#3-deploy-by-digest)
after changing settings, then run
`sos up -d --no-deps --force-recreate --wait alertmanager` to remount them.

During an approved paging drill, run `sh infrastructure/scripts/alert-test-fire.sh`
on the host. The script submits a critical alert that expires after three
minutes. After the 30-second group wait, have the on-call recipient acknowledge
the drill ID through the configured channel. The script reports Alertmanager's
acceptance of the alert. Record the recipient's acknowledgment separately.
Monitoring runs on the same host as the stack. Host loss, disk usage, and
backup freshness require separate host or external monitoring.

## Upgrade notes: Nginx terminates TLS

Read these before recreating Nginx on an existing deployment. Each item is a
change in behaviour, not an opt-in.

**Reconfigure any TLS terminator, tunnel or load balancer first.** Nginx now
serves HTTPS on 443 with its own certificate and answers every HTTP request on
80 with a 308 redirect to `https://$NGINX_PUBLIC_HOST`. It publishes
`0.0.0.0:80` and `0.0.0.0:443` by default (it used to publish
`127.0.0.1:80`), and it no longer trusts `X-Forwarded-For` or
`X-Forwarded-Proto` from an upstream proxy (`set_real_ip_from` and the
forwarded-protocol map are gone). If a terminator still forwards plain HTTP to
Nginx:

- the terminator and Nginx loop on the 308 redirect and clients never load the page;
- a terminator on the same host cannot bind 80 or 443 while Docker holds them;
- Nginx sees the terminator's address for every request, so all users share one
  per-IP rate limit and the API logs the terminator as the client.

Follow [Migrate from a terminator-fronted deployment](DEPLOYMENT.md#migrate-from-a-terminator-fronted-deployment)
before you deploy. There is no proxy mode.

**HTTP-only terminals stop delivering.** `NGINX_HTTP_DEVICE_PUSH` defaults to
`off`, so `/iclock/` (ZKTeco ADMS) and `/api/v1/device-api/push/` are
redirected with the rest of HTTP traffic, and terminals that cannot use TLS do
not follow the redirect. Their events are lost until you move them to HTTPS or
export `NGINX_HTTP_DEVICE_PUSH=on` and recreate Nginx (see
[HTTP-only terminals](DEPLOYMENT.md#http-only-terminals) for the exposure). The
value must be exactly `on` or `off`; any other value stops Nginx at startup
and the container restarts in a loop. The production preflight rejects it.

**Alertmanager fails closed.** It starts only when the `alertmanager_webhook_url`
secret holds a single `https://` URL, and it exits at startup otherwise, so the
alerting path never silently drops pages. `OBS_ALERTMANAGER_CONFIG` is no
longer read; see [Monitoring and paging](#monitoring-and-paging) for the
migration. Create the secret file before you recreate the stack.

**The preflight always loads the observability overlay.**
`infrastructure/tests/production-secrets.sh` now combines
`docker-compose.prod.yml` with `docker-compose.observability.yml` and checks
the Alertmanager secret wiring, whether or not you ran observability before.
Hosts without the overlay need the webhook secret file for the preflight to
pass, and the production alias must include the overlay (see the
[runbook](RUNBOOK.md)).
