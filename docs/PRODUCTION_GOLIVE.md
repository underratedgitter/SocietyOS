# Production go-live checklist (single-host hosting)

Scope: hosting, TLS, secrets, backups, restore, PITR, alert paging, logs and rollback for the Docker Compose pilot topology in [DEPLOYMENT.md](DEPLOYMENT.md). It does not replace [RUNBOOK.md](RUNBOOK.md), [RELEASE.md](RELEASE.md), [EDGE_OFFLINE.md](EDGE_OFFLINE.md) (site acceptance by a qualified installer) or the legal/privacy review in [RELEASE_READINESS.md](RELEASE_READINESS.md).

Status as of 2026-11-30: written from a static read of the repo. Nothing here was executed against a live host. Commands marked **[verify]** are standard tooling behaviour that this repo does not test; run them on a staging host first. Anything the repo cannot know is **[TO FILL]**. Items needing a person or professional are tagged with an owner role (role names are placeholders).

## 0. Decisions to make before starting

| # | Decision | Recommendation | Owner | Value |
| --- | --- | --- | --- | --- |
| D1 | Hosting provider, region, host type | Single VM, region close to the societies; data-residency needs are a legal question (see A1) | Founder / Infra | [TO FILL] |
| D2 | TLS terminator | Same-host reverse proxy or managed LB/tunnel (DEPLOYMENT.md:322-328). No terminator config ships in the repo | Infra | [TO FILL] |
| D3 | Public hostnames | One for the web/API (`WEB_URL`); a second for MQTT only if remote controllers connect (DEPLOYMENT.md:226-247) | Infra | [TO FILL] |
| D4 | Secret manager | Required by DEPLOYMENT.md:55,71,392; none chosen in the repo | Infra | [TO FILL] |
| D5 | Offsite backup target and encryption tool | Any object store or second host; encryption tool of your choice (example in 8.3) | Infra | [TO FILL] |
| D6 | Recovery targets | Pilot documented as RPO 24 h, RTO 2 h (RUNBOOK.md:306). Accept explicitly or fund PITR (section 10) | Founder | [TO FILL] |
| D7 | Paging provider and on-call roster | RELEASE.md:50-56 shows a PagerDuty-shaped receiver as an example only | Founder / Ops lead | [TO FILL] |
| D8 | Log retention period | See section 11; the repo gives no figure | Founder / Counsel | [TO FILL] |

Product decision (2026-11-30): alert paging uses a generic webhook plus email receiver (see "Planned fixes in flight" in section 15). D7 therefore asks for the webhook target and email recipients, not a paging vendor.

## 1. Host and sizing

Facts from the repo:

- DEPLOYMENT.md:42-43: Docker Engine 25+ with the Compose plugin; 2 vCPU / 4 GB minimum, 4 vCPU / 8 GB recommended.
- Compose limits (docker-compose.prod.yml) add up to **5.0 CPU / 2,944 MB**: postgres 1.0/1g (:24-28), redis 0.5/384m (:63-67), mosquitto 0.5/128m (:81-85), api 1.5/768m (:115-119), web 1.0/512m (:147-151), nginx 0.5/128m (:172-176). The observability overlay (Prometheus, Alertmanager, Grafana) has **no limits** (docker-compose.observability.yml).
- There is no production-hardware capacity evidence (RELEASE_READINESS.md:19; CAPACITY.md:85). The only load run was on a laptop and exited 99 before the bcrypt change.

Checklist:

- [ ] Choose the 4 vCPU / 8 GB tier if observability runs on the same host (2 vCPU / 4 GB leaves about 1 GB for OS, Docker and three unlimited containers). Record the final size: [TO FILL].
- [ ] Disk budget [TO FILL]: `postgres_data` + `redis_data` (AOF) + Prometheus (capped 2 GB, observability.yml:14) + container logs (6 services x up to 50 MB, prod.yml:3-9) + local backups (retention x dump size, measure after the first dump) + images. Put `/var/lib/docker` and the backup directory on separate volumes if the provider allows, so a full backup disk cannot stop PostgreSQL.
- [ ] Encrypt the data disk (provider volume encryption or LUKS). Secret files, `postgres_data` and local dumps are plaintext on the host disk (DEPLOYMENT.md:55-72). RELEASE_READINESS.md:12 lists disk encryption as needing deployment evidence. Evidence: [TO FILL].
- [ ] Enable NTP/chrony. TOTP for admins needs synchronized clocks (RUNBOOK.md:236-237); the repo has no NTP step. Evidence: `timedatectl status` output.
- [ ] `systemctl enable docker` so `restart: unless-stopped` services return after reboot (every service in prod.yml). Reboot the host once and confirm all services reach healthy. [verify]
- [ ] Host firewall / security group: allow 443 (and 8883 only from controller networks); SSH from known addresses only; keep 80 closed publicly (nginx binds `127.0.0.1:80` by default, prod.yml:169). Docker-published ports can bypass host firewall rules such as ufw, so filter at the provider firewall or in the `DOCKER-USER` chain and confirm with an external port scan. [verify]
- [ ] Unattended OS security updates plus a monthly maintenance window (RUNBOOK.md:328).

## 2. DNS

- [ ] Create A/AAAA for the web hostname (D3) pointing at the host or terminator. Lower TTL ahead of cutover [TO FILL].
- [ ] If remote controllers use MQTT TLS, create the broker hostname; the broker certificate SAN must match it (DEPLOYMENT.md:74-77).
- [ ] Evidence: `dig +short <hostname>` from two networks.

## 3. HTTPS (web/API)

Compose nginx serves HTTP only (nginx.conf:65-67). The API refuses non-HTTPS origins in production (DEPLOYMENT.md:94).

- [ ] Put a terminator in front (D2). Illustrative same-host Caddy config (not in the repo, untested): a site block for the hostname with `reverse_proxy 127.0.0.1:8080`. Because the terminator needs public 80/443 for certificate issuance and redirect, move nginx off port 80 with `NGINX_HTTP_BIND=127.0.0.1:8080` (DEPLOYMENT.md:333-335). DEPLOYMENT.md:328 says "proxying to 127.0.0.1:80", which would collide with a terminator that also listens on 80 (suspected, check with `ss -ltnp`).
- [ ] `WEB_URL` in `api_config` (written in section 4) is the public `https://` origin (DEPLOYMENT.md:143). Checks that need a running stack are in section 5a.
- [ ] Real client IP: nginx trusts X-Forwarded-For from all RFC1918 ranges and loopback (nginx.conf:46-51). If an external terminator reaches nginx on a private IP, narrow `set_real_ip_from` to the terminator address (DEPLOYMENT.md:341-343); this is a deployer-side edit to nginx.conf. Per-IP rate limiting (nginx.conf:60, 117) depends on it. Verify in section 5a.
- [ ] Certificate renewal is automated by the terminator, or a calendar owner exists: [TO FILL]. Add an external certificate-expiry check (section 7.4); no rule in alerts.yml covers it.
- [ ] Broker certificate (separate from the web certificate): install `mqtt_tls_cert` (chain, leaf first) and `mqtt_tls_key` (`1883:1883`, mode 600) before first start (DEPLOYMENT.md:74-78). Renewal is manual: copy files, then `up -d --no-deps --force-recreate mosquitto` (DEPLOYMENT.md:220-224). Calendar owner and renewal date: [TO FILL]. Skipping this section is only valid if no remote controllers are used; the secret files are still required for compose to start (prod.yml:78,198-201).

## 4. Secrets (Docker file-backed secrets)

Per DEPLOYMENT.md:47-114 and docker-compose.prod.yml:191-204. Do not read or paste values into tickets.

- [ ] `umask 077`; create `infrastructure/docker/secrets/` and `infrastructure/docker/redis/` mode 700.
- [ ] Generate each value with the `openssl rand` commands at DEPLOYMENT.md:81-89 and store the originals in the secret manager (D4).
- [ ] Files present with the right owner and mode: `api_config` (600, `10001:10001` — matches apps/api/Dockerfile:27-28), `postgres_password`, `postgres_app_password` (script-only), `mqtt_health_options`, `mqtt_tls_cert` (644), `mqtt_tls_key` (600, `1883:1883`), `redis/password` (600).
- [ ] `api_config` has: HTTPS `WEB_URL`; `DATABASE_URL` as `societyos_app`; `MIGRATION_DATABASE_URL` as owner; explicit `DEVICE_SECRET_ENC_KEY`; `REDIS_URL` and MQTT credentials matching their files (DEPLOYMENT.md:102-107,141-153).
- [ ] Back up `CREDENTIAL_HMAC_KEY` and `DEVICE_SECRET_ENC_KEY` with the database backups; losing them invalidates credentials, device secrets and (for the encryption key) stored TOTP secrets (DEPLOYMENT.md:113-114; RUNBOOK.md:273-276). Back up Mosquitto `passwd` and `acl` too (git-ignored host files, .gitignore:17-18; RUNBOOK.md:284-285).
- [ ] Preflight: `sh infrastructure/tests/production-secrets.sh` (needs `jq`; asserts no `env_file` and the secret wiring) and `docker compose -f docker-compose.prod.yml config -q`.
- [ ] Generate broker credentials: `MQTT_API_PASSWORD=... sh infrastructure/scripts/generate-mqtt-credentials.sh` (DEPLOYMENT.md:176-209).
- [ ] Record who can read the secret manager and who holds the break-glass copy: [TO FILL].

## 5. Bring the stack up

Pick **one** deployment method and use it for upgrades and rollback too (see gap G9). Recommended: image digests from the tag-triggered release workflow (RELEASE.md:14-30), because prod.yml builds api and web locally (:99-101,136-141) and has no `image:` key for them.

- [ ] Define the compose file list once and record it in the deploy record: `-f docker-compose.prod.yml [-f docker-compose.mqtt-tls.yml] -f docker-compose.observability.yml -f <host override with digests>`. Use the **same list for every** `up`, `restart` and `--force-recreate`. RUNBOOK.md:7 defines `sos` with the prod file only, so `sos up -d --force-recreate api` (RUNBOOK.md:138,222) would drop `OBSERVABILITY_ENABLED` and the digest override. Redefine the alias on the host to carry the full list.
- [ ] `up -d postgres`, then `APP_DB_PASSWORD_FILE=infrastructure/docker/secrets/postgres_app_password sh infrastructure/scripts/setup-postgres-app-role.sh` (DEPLOYMENT.md:271-275).
- [ ] `pull api web` then `up -d --no-build --wait` (RELEASE.md:28).
- [ ] `logs api | grep 'RLS:'` prints `RLS: enforced for database role "societyos_app"` (DEPLOYMENT.md:281-284).
- [ ] Bootstrap the first platform admin with the documented stdin flow (DEPLOYMENT.md:293-307); enrol MFA and store recovery codes (RUNBOOK.md:230-234). No seed in production.
- [ ] Optionally publish MQTT TLS (DEPLOYMENT.md:233-240) with `MQTT_TLS_BIND` set to the host IP reachable from controllers; restrict ingress to controller networks.
- [ ] `sos ps` all healthy; `/healthz` 200; `/api/v1/readyz` 200 with no component `down` (DEPLOYMENT.md:309-318).

## 5a. Verify HTTPS and ingress (after the stack is up)

- [ ] Verify over the public name: `curl -fsS https://<host>/healthz` and `/api/v1/readyz`; confirm `Secure; HttpOnly; SameSite=Strict` cookies and HSTS on a login response (RELEASE_READINESS.md:85 describes the local equivalent).
- [ ] `sh infrastructure/nginx/assert-metrics-denied.sh http://127.0.0.1:<nginx bind port>` returns 403/404 for `/metrics` and `/api/v1/metrics` (script default port is 62080, so pass the URL). Repeat through the public hostname with curl: both must be 404.
- [ ] Real client IP: `/api/` access log lines show real client IPs, not the terminator's (DEPLOYMENT.md:344-346); read them with `docker compose <files> logs nginx`.

If the terminator is on the same host and nginx moved to `127.0.0.1:8080`, every `http://localhost/...` command in RUNBOOK.md (lines 21-22, 78, 102) and DEPLOYMENT.md:312-313 needs that port.

## 6. Observability overlay

DEPLOYMENT.md does not mention the overlay at all; the procedure is in RELEASE.md:32-60.

- [ ] Add `-f docker-compose.observability.yml`; Prometheus 127.0.0.1:62900, Alertmanager 127.0.0.1:62903, Grafana 127.0.0.1:62300 (observability.yml:16,31,44). Keep loopback-bound; reach them by SSH tunnel (RELEASE.md:36).
- [ ] Change the Grafana admin password at first login; compose sets none (observability.yml:40-42, RELEASE.md:36).
- [ ] Prometheus targets `societyos-api` (api:9464), `prometheus`, `alertmanager` are all `UP` (prometheus.yml:13-22). Rules loaded (alerts.yml: 9 rules).

## 7. Alert routing that pages a human

The shipped Alertmanager config has one receiver, `local`, with no integration (alertmanager.yml:10-11), so **nothing leaves the host by default**. RELEASE.md:60 states delivery to a production on-call integration is unverified, and RELEASE_READINESS.md:19 lists real paging as having no evidence.

### 7.1 Configure

- [ ] Create the private config outside Git, based on RELEASE.md:40-56: route `severity="critical"` to the on-call receiver and keep `local` as the default. Store the integration key in the secret manager. Point `OBS_ALERTMANAGER_CONFIG` at its absolute path (observability.yml:33). The file must be readable by the container user (RELEASE.md:38 "container-readable"); check `logs alertmanager` for permission errors. [verify]
- [ ] Decide whether `warning` alerts (latency, outbox, Redis; alerts.yml:26,50,58) page, ticket or only show locally. With the example route they only reach `local`. Decision: [TO FILL].
- [ ] Validate: `docker compose <files> exec alertmanager amtool check-config /etc/alertmanager/alertmanager.yml` [verify]; recreate Alertmanager; confirm `up{job="alertmanager"}` is 1.
- [ ] On-call roster, escalation (primary, secondary) and acknowledge-within target: [TO FILL] (Ops lead). Link RUNBOOK.md "First five minutes" from the page text.

### 7.2 Test-fire (required evidence, use template B)

1. Announce the exercise to the on-call person; real pager integrations will really ring.
2. Synthetic alert through the real route: `docker compose <files> exec alertmanager amtool alert add TestPage severity=critical --annotation=summary="TEST PAGE, ignore" --alertmanager.url=http://127.0.0.1:9093` [verify]. Expect delivery after `group_wait` (30 s in the shipped route; use the value in your private config). Record the send time and the time the named human received and acknowledged it.
3. Let it resolve and confirm the resolved notification arrives if `send_resolved` is enabled. amtool has no resolve command; give the test alert an end time with `--end=<RFC3339 time>` on `alert add` or wait out the resolve timeout. [verify]
4. End-to-end rule path: in a window before go-live, stop the API (`stop api`) for more than 1 minute; `SocietyOSApiDown` fires after `for: 1m` (alerts.yml:5-7) and must page. Restart the API and confirm it resolves. (The local rehearsal is described at RELEASE.md:60.)
5. Repeat after every change to the private config and after rotating the integration key.

### 7.3 Known blind spots (cover them outside the stack)

Monitoring runs on the same host (RELEASE.md:58). Prometheus evaluates every rule, including `SocietyOSAlertmanagerDown` (alerts.yml:67-72), so a dead host, dead Prometheus or full disk pages nobody. alerts.yml has no rules for web/nginx down, disk, backup freshness, certificate expiry or host metrics, and prometheus.yml has no node/container exporter target.

- [ ] External uptime check on `https://<host>/healthz` and a second alert path on `/api/v1/readyz` non-200 (DEPLOYMENT.md:440-442). Tool and owner: [TO FILL]. Evidence: a forced failure produced a page.
- [ ] Dead-man's-switch/heartbeat: an always-firing rule or a heartbeat pinged by cron after each successful backup, which pages when it stops. Not in the repo; [TO FILL].
- [ ] Disk usage and backup-age alert from the host or provider monitoring [TO FILL].
- [ ] Certificate expiry check for web and broker certificates [TO FILL].

## 8. Backups, encryption and offsite copy

What the script does: custom-format `pg_dump` to a `.partial` file, `pg_restore --list` check, rename, mode 600, then prune by age; a failed dump never prunes (backup-postgres.sh:44-65). It does **not** encrypt or copy offsite (backup-postgres.sh:8-9,68) and does not capture secrets, Mosquitto files or Redis (Redis is disposable, DEPLOYMENT.md:393).

### 8.1 Schedule

- [ ] Cron or systemd timer per DEPLOYMENT.md:385-389. Set `RETENTION_DAYS` explicitly: the script default is 14 (backup-postgres.sh:15) but the documented example uses 30. Chosen value: [TO FILL].
- [ ] Set `BACKUP_DIR` outside the repo tree and, ideally, on a separate volume. The default is `<repo>/backups` (backup-postgres.sh:14; git-ignored at .gitignore:24).
- [ ] Take a manual backup and record its filename in the deploy record **before every upgrade** (section 12).
- [ ] If 24 h RPO is not acceptable (D6), shorten the interval as the cheapest interim measure; this is a cron change only.

### 8.2 Offsite and encrypted

- [ ] Copy each dump offsite after the script succeeds; the target must be a different failure domain from the host and its provider account if possible [TO FILL]. Use a credential that can write but not delete, or enable versioning/immutability on the target [TO FILL].
- [ ] Encrypt before upload with a key that is **not** stored on the backup host. Keep the decryption key in the secret manager plus a sealed break-glass copy held by a second person. Without it the offsite copy is unrecoverable. Key custodians: [TO FILL].
- [ ] Offsite retention period: [TO FILL]. Backups retain personal data that a data principal may later have erased (PRIV-01 erasure, RELEASE_READINESS.md:40); how long backups may keep it is a question for counsel (action A2), not decided here.
- [ ] Verify each offsite object by download and decrypt in the drill (section 9), not only by upload success.

### 8.3 Illustrative wrapper (not in the repo, untested; replace tools to match D5)

```sh
set -eu
BACKUP_DIR=/var/backups/societyos RETENTION_DAYS=30 sh infrastructure/scripts/backup-postgres.sh
f=$(ls -1t /var/backups/societyos/*.dump | head -n 1)
age -r "$AGE_RECIPIENT" -o "$f.age" "$f"            # example tool; public key only on this host
sha256sum "$f.age" > "$f.age.sha256"
# upload "$f.age" and "$f.age.sha256" with your offsite tool, then ping the heartbeat (section 7.3)
```

## 9. Restore drill (go-live gate)

Why a procedure is needed: RUNBOOK.md:319 says to rehearse a restore "into a scratch database", but `restore-postgres.sh` always targets the live `POSTGRES_DB` of the compose `postgres` service, stops `api`/`web`, and drops and recreates objects (restore-postgres.sh:40-51). Never run it against production as a drill. The only local rehearsal evidence is against disposable PostgreSQL 17 (RELEASE_READINESS.md:86); offsite recovery is unverified (RELEASE_READINESS.md:52).

### 9.1 Drill A: data check in a scratch database (weekly/after schema changes; no downtime)

Run on the production host; it adds some load to the 1 GB-limited PostgreSQL container, so use a quiet period.

1. Fetch the newest object from **offsite**, verify the checksum, decrypt, and confirm `pg_restore --list` reads it. Time each step.
2. `docker compose <files> exec -T postgres createdb -U <owner> societyos_drill`
3. `docker compose <files> exec -T postgres pg_restore -U <owner> -d societyos_drill --no-owner --single-transaction --exit-on-error < <dump>` (flags mirror restore-postgres.sh:49-51 without `--clean`; the role `societyos_app` already exists in this cluster). [verify]
4. Compare against production: row counts for the tables you choose (at least `User`, `AuditLog`, `AccessEvent`, `GateCommand` per prisma/schema.prisma:154,515,555,578 plus `_prisma_migrations`) and the newest `createdAt`; the difference must be explained by activity since the dump.
5. `docker compose <files> exec -T postgres dropdb -U <owner> societyos_drill`; remove the decrypted plaintext and the decryption private key from the host.

### 9.2 Drill B: full disaster recovery on a fresh host (once before go-live, then at least every [TO FILL] months)

Purpose: prove RTO and that the backup plus the secret manager alone are enough.

1. Provision a new host (same size) and check out the same release revision/digests.
2. Restore secrets from the secret manager and Mosquitto `passwd`/`acl` with the documented permissions (RUNBOOK.md:282-288). Use throwaway hostnames and certificates; do not point production DNS at it.
   **Prevent real messages:** the restored database can hold pending notification outbox rows and `api_config` carries live SMS, WhatsApp, push, webhook and payment credentials (DEPLOYMENT.md:157-162). Before starting the API, (a) block outbound traffic from the drill host except image pulls, and (b) use a drill copy of `api_config` with the optional outbound provider and webhook keys removed, keeping `JWT_ACCESS_SECRET`, `CREDENTIAL_HMAC_KEY`, `DEVICE_SECRET_ENC_KEY`, database, Redis and MQTT settings. Never expose the drill host publicly.
3. `up -d --wait postgres`; run `setup-postgres-app-role.sh` first (DEPLOYMENT.md:421-422); then `CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh <dump>` (RUNBOOK.md:293-297).
4. Bring the full stack up with the same compose file list used in production (see G9; the script itself restarts `api web` with a single file, restore-postgres.sh:26,56).
5. Pass criteria: `logs api | grep 'RLS:'` shows enforcement; `/healthz` and `readyz` 200; sign-in as an MFA-enrolled admin works (proves `DEVICE_SECRET_ENC_KEY` and the TOTP data survived); one pass issued and one guard verification succeeds (RUNBOOK.md:301-302), against a synthetic test society/flat, never a real resident.
6. Record elapsed time from "start of step 1" to "step 5 passed" against the 2 h RTO (RUNBOOK.md:306) and the age of the dump against the RPO.
7. Destroy the drill host and its copies of the dump and secrets.

### 9.3 Evidence template A: restore drill

Copy into the deploy record or ticket. Each row needs a PASS/FAIL and evidence (command output, screenshot, ticket link). Do not paste secret values or personal data.

```text
RESTORE DRILL RECORD
Date (UTC): ____   Operator: ____   Reviewer (second person): ____
Drill type: [ ] A scratch DB   [ ] B fresh-host DR   Release/digests: ____
Dump file: ____   Source: [ ] local  [ ] offsite   Dump timestamp (UTC): ____
Encrypted copy checksum matches: [ ] PASS [ ] FAIL   Evidence: ____
Decryption with escrowed key (not the backup host's key): [ ] PASS [ ] FAIL
pg_restore --list reads the archive: [ ] PASS [ ] FAIL
Restore completed without error (single transaction): [ ] PASS [ ] FAIL
Row counts / latest createdAt vs source (tables: ____): [ ] PASS [ ] FAIL  Differences explained: ____
_prisma_migrations matches expected last migration: [ ] PASS [ ] FAIL
RLS enforced log line present (drill B): [ ] PASS [ ] FAIL [ ] N/A
healthz / readyz 200 (drill B): [ ] PASS [ ] FAIL [ ] N/A
MFA admin sign-in works (key material intact): [ ] PASS [ ] FAIL [ ] N/A
Pass issuance + guard verification on a synthetic flat (drill B): [ ] PASS [ ] FAIL [ ] N/A
Outbound delivery blocked on drill host, outbound keys removed from drill api_config (drill B): [ ] PASS [ ] FAIL [ ] N/A
Elapsed time start to verified: ____ min   RTO target 120 min: [ ] PASS [ ] FAIL
Data age (dump age at drill start): ____ h   RPO target 24 h: [ ] PASS [ ] FAIL
Drill artefacts destroyed (host, plaintext dump, secrets): [ ] done  Evidence: ____
Issues found / follow-up tickets: ____
Overall: [ ] PASS [ ] FAIL        Signed: ____ (operator)  ____ (reviewer)
```

## 10. PITR

Not implemented. The postgres service has no WAL archiving or recovery settings (docker-compose.prod.yml:12-36), the only recovery path is the nightly dump (RUNBOOK.md:306, "Data loss boundary" RUNBOOK.md:82-83), and RELEASE_READINESS.md:19 lists managed PITR as having no evidence. Choose one, record it as D6:

| Option | What changes | Cost/risk |
| --- | --- | --- |
| P0 Accept dump-only | Nothing. Add more frequent dumps (8.1). Owner signs the RPO | Data since the last dump is lost (passes, access events, audit rows, sessions) |
| P1 Managed PostgreSQL with PITR | Point `DATABASE_URL`/`MIGRATION_DATABASE_URL` at the managed instance; `setup-postgres-app-role.sh` has a direct mode (PGHOST, script header lines 20-24). DEPLOYMENT.md:8-10 suggests managed PostgreSQL for larger rollouts | `backup-postgres.sh` and `restore-postgres.sh` call `docker compose exec postgres` and will not work against it; new runbook needed. Provider choice [TO FILL] |
| P2 Self-managed WAL archiving | Add archive configuration and a base-backup tool to the postgres service, encrypted offsite archive | Not in the repo; design, secrets and drill are all new work. Tool [TO FILL] |

If P1 or P2: a PITR drill must restore to a chosen timestamp T, show a marker row written before T present and one written after T absent, and record the elapsed time. Add it to template A as an extra row. Until then do not claim PITR to customers.

## 11. Log retention

What exists:

- Compose json-file logging with 10 MB x 5 files per service on the six core services (docker-compose.prod.yml:3-9, applied at :23,:62,:80,:114,:146,:171), host-local, no shipping.
- The three observability containers have no logging block (docker-compose.observability.yml), so Docker's default unbounded json-file applies to them.
- Nginx writes `/var/log/nginx/access.log` with `request_id` and a redacted device-token path (nginx.conf:17-25). In the official image these files are normally symlinks to stdout/stderr, so they land in `docker logs`; confirm with `exec nginx ls -l /var/log/nginx`. [verify]
- Audit records live in PostgreSQL (`AuditLog`, `SecurityAlert`) and are covered by backups; the API's configurable data retention is in DATA_INVENTORY.md:7-15.
- Prometheus keeps 15 d / 2 GB (observability.yml:13-14).

Checklist:

- [ ] Decide the required retention for security and access logs [TO FILL] (Founder, with counsel for any statutory minimum; not decided in this repo).
- [ ] Ship container logs to storage off the host, or raise rotation limits to fit the decision. The default (about 50 MB per service) can rotate out within hours on a busy system; an incident older than that is unrecoverable from logs. Tool and destination: [TO FILL].
- [ ] Add a bounded `logging:` block to the observability services in your host override, or set the Docker daemon default log options. [verify]
- [ ] Confirm secrets are not in logs: sample the API and nginx logs for tokens, PINs and authorization headers (the device push path is redacted by design, nginx.conf:17-20).
- [ ] Access to logs limited to named staff; note this in the privacy review (A2).

## 12. Upgrade and rollback

Facts: migrations are forward-only and run at API start (DEPLOYMENT.md:288-291,414-417); RELEASE.md:30 says to check schema compatibility before reverting images; the RLS enforcement switch can be reverted by pointing `DATABASE_URL` back at the owner (RLS.md:290-293).

Upgrade:

- [ ] Take and verify a backup; record its filename and the currently deployed digests (API, web, release tag) in the deploy record.
- [ ] Update the host override with the new digests; `pull api web`; `up -d --no-build --wait`; check `readyz`, the RLS log line and one pass plus one guard verification.

Rollback decision:

| Situation | Action |
| --- | --- |
| New release has no migration, or migration is backward compatible | Restore the previous digest pair in the override, `pull`, `up -d --no-build --wait` (RELEASE.md:30) |
| Migration incompatible with the old API, or faulty | Stop `api` and `web`; restore the pre-upgrade dump with `restore-postgres.sh`; then start the previous digest pair using the full compose file list; note the data-loss window in the ticket (RUNBOOK.md:78-83). Do not hand-edit the schema (DEPLOYMENT.md:416-417) |
| Tenant isolation problem only | Revert `DATABASE_URL` to the owner and recreate the API (RLS.md:290-293); this weakens isolation, so treat it as temporary |
| Bad certificate or DNS change | Revert the terminator configuration or record; not covered by the repo |

- [ ] Rehearse one full upgrade and rollback on staging or before go-live, using two real release tags. If only one tag exists, say so: [TO FILL].
- [ ] Keep the previous two digest pairs in the deploy record and make sure the registry keeps them (private packages need read credentials on the host, RELEASE.md:28).

## 13. Go / no-go sign-off

| Gate | Evidence | Done |
| --- | --- | --- |
| Host sized, disk encrypted, NTP on, reboot test, firewall scan | Section 1 records | [ ] |
| HTTPS on the public name, cookies and HSTS correct, metrics 404 | Sections 3 and 5a | [ ] |
| Secrets in secret manager; preflight scripts pass | Section 4 | [ ] |
| Stack healthy; RLS enforced; first admin with MFA | Section 5 | [ ] |
| Alert test-fire passed with a human acknowledgement (template B) | Section 7 | [ ] |
| External uptime/heartbeat path tested | Section 7.3 | [ ] |
| Encrypted offsite backup exists and restores (template A, drill B) | Sections 8-9 | [ ] |
| RPO/RTO or PITR decision signed | Section 10 | [ ] |
| Log retention decided and implemented | Section 11 | [ ] |
| Rollback rehearsed | Section 12 | [ ] |
| Items A1-A6 (section 16) closed or consciously accepted | Section 16 | [ ] |

## 14. Evidence template B: alert test-fire

```text
ALERT TEST-FIRE RECORD
Date (UTC): ____   Operator: ____   On-call recipient (named human): ____
Config file location (not its contents): ____   amtool check-config: [ ] PASS [ ] FAIL
Routing: critical -> ____ ; warning -> ____ (or local only)

Test 1: synthetic critical alert (TestPage)
  Sent (UTC): ____   Received on device/channel: ____ (UTC) ____   Latency: ____ s
  Acknowledged by human (UTC): ____   Result: [ ] PASS [ ] FAIL   Evidence (screenshot/incident link): ____
  Resolved notification received: [ ] PASS [ ] FAIL [ ] N/A

Test 2: SocietyOSApiDown end-to-end (API stopped > 1 min, then restarted)
  API stopped (UTC): ____   Alert fired in Alertmanager (UTC): ____   Page received (UTC): ____
  Acknowledged (UTC): ____   Resolved after restart (UTC): ____   Result: [ ] PASS [ ] FAIL

Test 3: external monitor (host or Prometheus unreachable path)
  Method used to fail it: ____   Page received (UTC): ____   Result: [ ] PASS [ ] FAIL

Test 4: dead-man's-switch / backup heartbeat stops -> page: [ ] PASS [ ] FAIL [ ] N/A
Escalation to secondary tested: [ ] PASS [ ] FAIL
Integration key rotated/stored in secret manager: [ ] done
Issues / follow-ups: ____
Overall: [ ] PASS [ ] FAIL     Signed: ____ (operator)  ____ (on-call recipient)
```

## 15. Gaps between the docs and the infrastructure files

Severity is a release-impact judgement from a static read. Confirmed means visible in the cited lines; suspected means it needs a check on a host.

| ID | Sev | Docs say | Files do | Evidence | Status |
| --- | --- | --- | --- | --- | --- |
| G1 | High | TLS via LB, tunnel, Caddy or Nginx with certs (DEPLOYMENT.md:322-328; snippet :348-366) | No terminator or certificate config ships. Only an HTTP nginx server; compose publishes only `80` on loopback | nginx.conf:65-67; docker-compose.prod.yml:168-169 | Confirmed |
| G2 | Med | Terminator "proxying to 127.0.0.1:80" (DEPLOYMENT.md:328) | A same-host terminator that also needs port 80 cannot bind it while Docker holds `127.0.0.1:80` | prod.yml:169; DEPLOYMENT.md:333-335 | Suspected |
| G3 | High | Copy dumps to encrypted off-host storage (DEPLOYMENT.md:390-391) | Script writes a plaintext local dump only; no encryption, upload, secrets or Mosquitto file backup | backup-postgres.sh:8-9,55-68 | Confirmed |
| G4 | Low | Cron example uses `RETENTION_DAYS=30` (DEPLOYMENT.md:375,388) | Script default is 14; default dir is inside the repo tree | backup-postgres.sh:14-15 | Confirmed |
| G5 | High | Weekly rehearsal "into a scratch database" (RUNBOOK.md:319) | Restore script has no target option; it stops api/web and restores into the live DB | restore-postgres.sh:40-56 | Confirmed |
| G6 | Low | Restore script "restarts the application services and their dependencies" (RUNBOOK.md:290-291) | Runs only `up -d api web` with a single compose file | restore-postgres.sh:26,56 | Confirmed |
| G7 | Low | Header advises a fresh backup before restoring | Not enforced; no backup is taken | restore-postgres.sh:7-8 | Confirmed |
| G8 | High | RPO 24 h from a nightly dump (RUNBOOK.md:306); managed PITR missing evidence (RELEASE_READINESS.md:19) | No WAL archiving or PITR configuration anywhere | docker-compose.prod.yml:12-36 | Confirmed |
| G9 | High | `sos` alias is the prod file only (RUNBOOK.md:7); DEPLOYMENT.md:406-429 rolls back via local rebuild and retags; RELEASE.md:14-30 rolls back via digest override | api/web have only `build:` (no `image:`), so the retags in DEPLOYMENT.md:427-428 are referenced by nothing. Running `sos up -d --force-recreate api` or the restore script (`-f $COMPOSE_FILE`, a single path) with only the prod file would recreate api/web from a local build and without `OBSERVABILITY_ENABLED` when overlays are in use | prod.yml:99-101,136-141; observability.yml:2-5; restore-postgres.sh:56; RUNBOOK.md:138,222 | Confirmed for the file contents; runtime effect suspected. Workaround to test: write `docker compose <all files> config` to one file and set `COMPOSE_FILE` to it for the scripts [verify] |
| G10 | High | Alertmanager "route critical alerts to on-call" (RELEASE.md:38) | Shipped receiver has no integration; nothing is delivered until a private config is mounted | alertmanager.yml:10-11; observability.yml:33 | Confirmed |
| G11 | Med | Observability overlay documented only in RELEASE.md | DEPLOYMENT.md (go-live guide) never references it; its monitoring section says only to point an uptime monitor at `/healthz` | DEPLOYMENT.md:431-442 | Confirmed |
| G12 | High | Host loss, disk and backup freshness need separate monitoring (RELEASE.md:58) | No such rule, exporter, dead-man's-switch or external check ships. `SocietyOSAlertmanagerDown` is evaluated by the same Prometheus | alerts.yml:67-72; prometheus.yml:13-22 | Confirmed |
| G13 | Med | Logs bounded to avoid filling the disk (prod.yml:3-4 comment) | Observability services have no logging limit; no log shipping or stated retention period for any service | docker-compose.observability.yml:7-49 | Confirmed |
| G14 | Low | Change the Grafana password at first login (RELEASE.md:36) | Compose sets no admin password; loopback bind is the only control | observability.yml:40-44 | Confirmed |
| G15 | Med | Broker certificate renewal: recreate Mosquitto (DEPLOYMENT.md:220-224) | No automation or expiry alert; the broker cert is a separate secret from the web cert | prod.yml:198-201; mosquitto.prod.conf:11-14 | Confirmed |
| G16 | Med | Nginx trusts X-Forwarded-For from all private ranges; narrow it (DEPLOYMENT.md:341-343) | Default is not narrowed. With the default loopback bind only local processes reach nginx; if `NGINX_HTTP_BIND` is a private non-loopback IP, other hosts on that network can spoof client IPs and dodge the per-IP limit | nginx.conf:46-51,60 | Confirmed |
| G17 | Low | Check health at `http://localhost` (DEPLOYMENT.md:312-313; RUNBOOK.md:21) | Proves nginx only, not the public HTTPS path or the terminator; the port in these commands must follow `NGINX_HTTP_BIND` | n/a | Confirmed |
| G18 | Med | Admin MFA needs synchronized clocks (RUNBOOK.md:236-237) | No NTP step in DEPLOYMENT.md | DEPLOYMENT.md:40-46 | Confirmed |
| G19 | Med | Disk and backup encryption "need deployment-specific evidence" (RELEASE_READINESS.md:12) | Secret files, `postgres_data` and dumps are plaintext on the host disk | DEPLOYMENT.md:55-72; backup-postgres.sh:44-46 | Confirmed |
| G20 | Low | Docs size 2 vCPU / 4 GB minimum (DEPLOYMENT.md:43) | Container limits sum to 5.0 CPU / 2,944 MB before observability; no production capacity evidence | prod.yml limits; CAPACITY.md:85 | Confirmed |

### Planned fixes in flight (2026-11-30)

Status: **in progress, not merged**. Nothing below is fixed or verified. Keep every gap open until the branch is merged and the evidence this document asks for has been collected.

| Branch | Intended to address | Gaps and sections affected |
| --- | --- | --- |
| `fix/infra-tls-alerting` | TLS; Alertmanager webhook and email receiver built from secrets; preflight that fails on a placeholder receiver; alert test-fire script; `sos` alias overlay handling | G1, G2 (re-check once the terminator config lands), G9, G10; sections 3, 5, 5a, 7 and template B |
| `fix/infra-backups-pitr` | Encrypted offsite backups; WAL archiving for PITR; restore into a scratch database | G3, G5, G8, and the backup half of G19 (host disk and secret-file encryption are not in this branch list); sections 8, 9, 10 |

Gaps with no in-flight branch named: G4, G6, G7, G11 to G18 and G20. G12 (host loss, disk and backup freshness monitoring) in particular stays open. G4, G6 and G7 concern the backup and restore scripts, so re-check them when the backups branch merges.

When a branch merges: re-read the affected sections against the merged files, replace the **[verify]** and illustrative-wrapper text (8.3) with the shipped commands, and still run drills A and B and template B on a real host. A passing branch test is not go-live evidence.

**Product decision (recorded 2026-11-30):** paging is a generic webhook plus email receiver, not a vendor-specific integration. This narrows D7 to choosing the webhook target and the email recipients; provider, roster and escalation remain **[TO FILL]**.

## 16. Human actions that cannot be done from the repo

| ID | Action | Owner |
| --- | --- | --- |
| A1 | Pick host/provider/region and confirm any data-residency or hosting terms for personal and biometric data with counsel (no conclusion drawn here) | Founder, Counsel |
| A2 | Decide backup and log retention against DPDP erasure and statutory minimums; counsel also owns the pending legal review in RELEASE_READINESS.md:59 | Counsel, Founder |
| A3 | Choose and contract the paging service, set the roster and escalation, and run template B with a named human | Ops lead |
| A4 | Provision the secret manager and offsite store, appoint two backup-key custodians, run drills A and B (template A) | Infra |
| A5 | Decide PITR option P0/P1/P2 and sign the RPO/RTO | Founder |
| A6 | Independent penetration test and production-hardware capacity run (no release evidence yet, RELEASE_READINESS.md:19); site acceptance of gate behaviour by a qualified installer (EDGE_OFFLINE.md:3) | Founder, Installer |
