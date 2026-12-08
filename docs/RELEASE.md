# Image releases

Use semantic versions. Increment patch for compatible fixes, minor for compatible features, and major for breaking changes. Create an annotated `vMAJOR.MINOR.PATCH` tag on a reviewed commit after its CI passes. Prerelease suffixes such as `-rc.1` are supported. Omit `+build` metadata because OCI tags cannot contain `+`. This workflow publishes API, web and edge-connector images for Linux amd64.

```sh
git tag -a v1.2.3 <reviewed-commit-sha> -m "Release v1.2.3"
git push origin refs/tags/v1.2.3
```

A tag push starts the [release workflow](../.github/workflows/release.yml). Its first job fails the release unless the `ci.yml` workflow has a successful run for the tagged commit, so wait for CI to finish before tagging (a re-run after CI passes is enough). The API image receives the tag as `APP_VERSION` and the commit as `APP_GIT_SHA`; `/api/v1/healthz` and Swagger report them, and fall back to the `package.json` version when unset. Re-run the existing run or use `gh workflow run release.yml --ref v1.2.3` for an existing tag. Keep release tags fixed and use a new patch tag for a release fix. The GitHub repository needs permission to publish to both GHCR packages. The workflow uses its repository-scoped token.

The workflow builds `ghcr.io/<owner>/societyos-api`, `ghcr.io/<owner>/societyos-web` and `ghcr.io/<owner>/societyos-edge-connector` with BuildKit SBOM and provenance attestations. It uploads by digest, then uses Trivy to scan all three digests. After every scan passes with zero critical findings, it assigns each image its version (for example, `1.2.3`) and full commit SHA. Take the three immutable references from the Actions job summary. Treat a run as releasable once all images and the job summary are present. The edge-connector image is for site controllers and is not part of the Compose stack; pull it by digest on the site host. CI builds and scans it on every pull request.

## Deploy and roll back by digest

Keep the two digests and their release tag in the deployment record. In a host-specific Compose override that is applied last, supply the two full references from the release job. The placeholders below each stand for a 64-character digest.

```yaml
services:
  api:
    image: ghcr.io/<owner>/societyos-api@sha256:<api-digest>
    build: !reset null
  web:
    image: ghcr.io/<owner>/societyos-web@sha256:<web-digest>
    build: !reset null
```

Follow the [deployment guide](DEPLOYMENT.md) for secrets and host setup. Add the host override last to the existing Compose file list and keep the production project name. Authenticate the deployment host for read access if the packages are private. Pull both images with `docker compose … pull api web`, then reconcile the existing stack with `docker compose … up -d --no-build --wait`. Verify the published health endpoint and the access flow before closing the release.

To roll back, restore the previous release's pair of digest references, pull both, and reconcile with the same command. The API applies database migrations at startup. Check schema compatibility with the previous API before changing the image pair. For a schema-incompatible rollback, follow the database recovery procedure in the [operations runbook](RUNBOOK.md).

## Monitoring and paging

Add `-f docker-compose.observability.yml` to the normal Compose invocation before any host-specific overrides. Prometheus scrapes the API on the private network at `api:9464`. Nginx denies both `/metrics` and `/api/v1/metrics`. From a host with a loopback preview running, `sh infrastructure/nginx/assert-metrics-denied.sh` verifies both denials and checks that the API health endpoint is available.

For remote triage, use an SSH tunnel to the host's loopback interfaces. Prometheus uses port 62900, Alertmanager uses 62903, and Grafana uses 62300. Grafana provisions the SocietyOS Operations dashboard and a Prometheus datasource. Change the Grafana administrator password at first login; keep all three ports loopback-bound.

The [alert rules](../infrastructure/observability/alerts.yml) monitor API and PostgreSQL availability, API errors and latency, gate failures, MQTT connectivity, the notification outbox, Redis degradation, and Alertmanager availability. Set `OBS_ALERTMANAGER_CONFIG` to the absolute path of a private, container-readable Alertmanager configuration outside Git before relying on outbound pages. The bundled configuration gives operators local alert visibility. In the private config, keep the local receiver and route critical alerts to the on-call integration. For example:

```yaml
route:
  receiver: local
  group_by: [alertname]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - receiver: on-call
      matchers: ['severity="critical"']
receivers:
  - name: local
  - name: on-call
    pagerduty_configs:
      - routing_key: "<integration key from the on-call service>"
        send_resolved: true
```

Validate the private configuration with `amtool check-config` and recreate Alertmanager with the override in place. Verify that a test page reaches the designated on-call recipient in an approved exercise. Monitoring runs on the same host as the stack. Host loss, disk usage, and backup freshness require separate host or external monitoring.

In the local rehearsal, stopping the preview API sent `SocietyOSApiDown` to Alertmanager. A separate critical alert reached a mock webhook on an isolated Docker network. Delivery to the production on-call integration still needs to be verified.
