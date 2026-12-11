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
