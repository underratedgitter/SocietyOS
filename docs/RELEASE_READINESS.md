# SocietyOS v1 release readiness

Scope: the hosted multi-tenant application, the production Compose stack, and synthetic verification in local containers. The blueprint comparison uses sections 1, 8, 9, 10 and 11 of [the implementation blueprint](requirements/SocietyOS_Implementation_Blueprint.pdf). The audit used source and configuration review, isolated regression tests, and disposable service instances. It did not target live systems or use real tenant data.

## Blueprint comparison

| Blueprint | Status | Implementation and remaining work |
| --- | --- | --- |
| §1 Tenant foundation and MVP | Implemented | Society, building, flat and membership models, role and resource authorization, visitor invitations and QR/PIN passes, and admin, resident, guard and kiosk flows. The tenant-lifecycle suite covers onboarding, password rotation, flat boundaries and cross-society denial. See `apps/api/prisma/schema.prisma:196`, `apps/api/src/common/authz.service.ts:27`, `apps/api/src/visitors/visitor-passes.service.ts`, `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:56`, and `apps/web/app/kiosk/page.tsx`. |
| §1 Later modules | Implemented for current scope | Announcements, maintenance, payments, amenity bookings, polls (one editable ballot per resident; society, building or owner audiences) and the society expense ledger (resident category summaries, admin CSV export). See `apps/api/src/societies/polls.service.ts`, `apps/api/src/societies/expenses.service.ts` and `docs/MODULES.md`. Subscription billing is out of scope for launch. |
| §8 Identity, tenant isolation and credential controls | Implemented | Application-level tenant checks, stored password hashes, refresh rotation, secure cookies, keyed visitor credentials and atomic redemption. Mandatory TOTP for platform and society administrators. Generic OIDC sign-in with PKCE, verified email and explicit account linking. Administrators still need TOTP after OIDC. See `apps/api/src/auth/oidc-provider.ts` and `docs/OIDC.md`. PostgreSQL row-level security covers 38 tenant tables. The API connects as the non-owner `societyos_app` role, queries without a tenant context are denied, and 17 named bypasses are listed in `docs/RLS.md`. The full API e2e and browser suites pass as that role. See `apps/api/test/e2e/rls.e2e-spec.ts`. |
| §8 Transport, recovery and physical safety | Partial | Authenticated broker with topic ACLs and an opt-in TLS 1.2+ listener for remote devices, each with its own scoped identity. Nginx terminates TLS 1.2+ for HTTP ingress, and the production preflight checks the host name and certificate. Recovery was rehearsed against disposable PostgreSQL. Disk and backup encryption, external TLS certificates and emergency operation need deployment-specific evidence. See `infrastructure/docker/mosquitto/mosquitto.prod.conf`, `infrastructure/tests/mqtt-tls.sh` and `docs/DEPLOYMENT.md`. |
| §9 Stages 1–3, foundation through kiosk | Implemented | Tenant and visitor flows, guard verification, kiosk, the database-backed notification worker and OIDC sign-in. See `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts`, `apps/api/test/e2e/oidc.e2e-spec.ts` and `apps/web/e2e/workflows.spec.ts`. |
| §9 Stage 4, access engine and simulator | Implemented for simulation | Access decisions, signed commands, broker acknowledgements, gate state and simulated device flows are present. Verification with real sensors, obstructions and gate hardware is separate. See `apps/api/src/access/access-engine.service.ts:162`, `apps/api/src/devices/mqtt.service.ts:251`, and `apps/device-simulator/src/index.ts`. |
| §9 Stage 5, offline edge control | Implemented in software; needs site acceptance | The edge connector decides offline from an encrypted, bounded snapshot. Exits fail safe and entry fails secure. A 24-hour cache limit applies. Emergency open latches until a local reset. A durable journal replays each event once. A scripted demo against live containers passed. A qualified installer must accept the behaviour on site. See `apps/edge-connector/src/offline/` and `docs/EDGE_OFFLINE.md`. |
| §9 Stage 6, mobile and society modules | Implemented for current scope | The Expo app and current society modules exist. See `apps/mobile/App.tsx`, `apps/api/prisma/schema.prisma:679` and `apps/web/e2e/community.spec.ts`. |
| §9 Stage 7, physical hardware pilot | Missing evidence | Biometric event integration and command paths are present. The audit did not exercise real hardware or a pilot site. See `apps/api/src/devices/vendor/biometric-ingest.service.ts`. |
| §9 Stage 8, production hardening | Partial | Container hardening and the recovery drill were performed locally. Independent security testing, capacity evidence and deployment-specific checks remain open. See the production findings and audit coverage below. |
| §10 Tests, deployment and operations | Partial | Jest/Supertest, Playwright, MQTT integration, health checks and a local restore drill. Prometheus metrics on an internal port, alert rules, Alertmanager, Grafana and redacted JSON logs. k6 scenarios. A tag-triggered release workflow publishes scanned images with an SBOM and provenance. See `docker-compose.observability.yml`, `tests/load/`, `docs/CAPACITY.md` and `docs/RELEASE.md`. Production capacity results, managed PostgreSQL PITR, real paging and an independent penetration test have no release evidence. |
| §11 Build checklist and risks | Partial | The pnpm workspace, schema, local services, tenant administration and negative isolation tests exist. Hardware model/firmware, incident ownership, hosting and privacy decisions must be made for the actual deployment. See `pnpm-workspace.yaml`, `docker-compose.yml`, and `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:296`. |

## Production safety findings

Severity describes release impact. Confirmed means a regression test, configuration assertion, artifact inspection, or registry audit established the condition. The registry supplied advisory severity without numeric CVSS scores. Local production smoke testing covers synthetic identities only.

| ID | Severity | Location | Impact and reproduction | Fix and status |
| --- | --- | --- | --- | --- |
| PROD-01 | High | `apps/api/src/config/env.ts:151` | Unchanged example credentials or the development database password could reach production startup. Seven production fixture assertions reproduced configuration acceptance. | Reject known example and development values at validation, before image migrations or administrator bootstrap. Confirmed, fixed. |
| PROD-02 | High | `apps/api/src/config/env.ts:208`, `apps/api/src/devices/mqtt.service.ts:58` | Production allowed disabling application rate limits and MQTT certificate verification. Two new `env-config.spec.ts` cases failed before the fix. | Require both protections in production. The focused suite passed all 27 cases after the fix. Confirmed, fixed. |
| PROD-03 | Medium | `apps/api/Dockerfile:37`, `apps/api/prisma/seed.ts` | The baseline image shipped a seed containing demo accounts and device configuration. An image file-absence assertion and an explicit production execution of the seed reproduced the exposure and guard gap. | Exclude the seed from the image, block production execution and explicitly mount it for preview only. Confirmed, fixed. |
| PROD-04 | Medium | `docker-compose.prod.yml:162`, `apps/api/src/config/env.ts:146` | Standalone Nginx published plaintext HTTP on all host interfaces and production allowed HTTP origins. The normalized Compose port assertion and three origin tests reproduced both conditions. | Terminate TLS in the bundled Nginx (HTTP only redirects), require HTTPS production origins and preserve Secure cookies. Confirmed, fixed. |
| DEP-01 | High | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | `pnpm audit --json` reported Prisma's transitive `deepmerge-ts` advisory GHSA-ggr8-5vv4-36mx. | Override Prisma's dependency to 8.0.0. The subsequent audit returned zero high/critical advisories. Confirmed, fixed. |
| DEP-02 | High | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | The same audit reported Prisma's transitive `effect` advisory GHSA-7589-6fvf-x4pw. | Override Prisma's dependency to 3.22.1. The subsequent audit returned zero high/critical advisories. Confirmed, fixed. |
| PROD-05 | Medium | `infrastructure/scripts/generate-mqtt-credentials.sh:12` | Bootstrap accepted implicit demo topic IDs and overwrote existing ACLs when rerun. The isolated regression reproduced both issues, including ACL replacement after a failed credential generation. | Bootstrap the API before devices exist, require explicit IDs for optional device credentials, and refuse to overwrite existing credentials. Stage new files and publish them after successful generation. Confirmed, fixed. |
| DEP-03 | Moderate | `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `apps/mobile/package.json` | The post-fix full and production-filtered audits returned exit 1 for `glob` GHSA-3g3m-2fjr-6pw4 and `minimatch` GHSA-g3hv-75wg-m249. Paths included API build/test tooling and the mobile Expo toolchain. | Expo 58.0.26 within SDK 58, plus parent-scoped overrides to `glob` 14.0.6 and `minimatch` 11.0.9. Both audits now return 0 with no advisories. Confirmed, fixed. |
| PROD-06 | High | `docker-compose.prod.yml`, `apps/api/src/config/env.ts` | Every production service read the whole `.env.production` through `env_file`, so PostgreSQL and Mosquitto received the API's signing keys. `infrastructure/tests/production-secrets.sh` returned 1. | Per-service Docker secrets: `api_config` loaded through `DOTENV_CONFIG_PATH`, `postgres_password`, and `mqtt_health_options`. The assertion returns 0. A production-topology run with synthetic secrets reached healthy services, API readiness, first-admin bootstrap and a verified backup. Confirmed, fixed. |
| AUTH-01 | High | `apps/api/src/auth` | Privileged accounts signed in with a password alone. | TOTP required for platform and society administrators, with fail-closed limits: 5 attempts per 15 minutes and 20 per day per account. Confirmed, fixed. |
| CFG-01 | Medium | `apps/api/src/config/env.ts` | Production accepted connection URLs with any scheme, MQTT credentials embedded in the URL, and repeated-byte keys. | Validate schemes, require separate MQTT credentials, and reject repeated-character secrets. Confirmed, fixed. |
| OPS-01 | High when remote devices are enabled | `infrastructure/docker/mosquitto/mosquitto.prod.conf`, `docker-compose.mqtt-tls.yml` | The MQTT listener was plaintext, with no TLS endpoint for remote devices. | TLS 1.2+ listener on 8883, published only through an opt-in override bound to loopback by default. Per-device credentials and ACLs. `infrastructure/tests/mqtt-tls.sh` showed anonymous refusal, device topic isolation and plaintext network isolation against a live broker. Confirmed, fixed. |
| PRIV-01 | High | `apps/api/src/privacy/` | Data principals had no way to export or erase their personal data, and retention had no limit. | Self-service JSON export. Admin-approved erasure after a 7-day cooling-off period: evidence and financial records are anonymized, the rest deleted. Configurable retention sweeps. Privacy-notice acknowledgement at registration. See `docs/DATA_INVENTORY.md` and `apps/api/test/e2e/privacy.e2e-spec.ts`. Confirmed, fixed in software; legal review pending. |
| PRIV-02 | Medium | `apps/api/prisma/schema.prisma` (Announcement) | Erasing an administrator cascaded to every announcement they had posted, removing society notices for all residents. | Author set to NULL on delete. The privacy e2e spec asserts the notice survives. Confirmed, fixed. |
| AUTH-02 | Medium | `apps/api/src/auth/auth.controller.ts` | MFA verification allowed about 480 guesses a day per account to anyone holding the password. | Fail-closed cap of 20 attempts per account per 24-hour window, independent of IP and challenge. Confirmed, fixed. |

## Audit coverage

| Area | Evidence and limits |
| --- | --- |
| Access control and authentication | Application guards, scoped data access, temporary-password enforcement and cross-society negative tests. See `apps/api/src/auth/society-scope.guard.ts:25`, `apps/api/src/auth/jwt-auth.guard.ts:126` and `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:296`. PostgreSQL row-level security enforces tenant policies on 38 tables for the non-owner API role. The platform administrator invite table also requires a named bypass. See [RLS policies](RLS.md). |
| Injection and integrity | Reviewed DTO validation and the parameterized Prisma advisory lock. Existing idempotency and access engine tests cover result replay and atomic redemption. See `apps/api/src/main.ts`, `apps/api/src/visitors/idempotency.service.ts:11` and `apps/api/test/idempotency.spec.ts:169`. |
| XSS, CSRF and SSRF | Reviewed Nginx/browser headers, CORS, SameSite cookie settings and selected outbound notification endpoint checks. See `infrastructure/nginx/nginx.conf`, `apps/api/src/auth/auth.controller.ts:204` and `apps/api/src/notifications/web-push-endpoint.ts`. No exhaustive endpoint or browser security review. |
| Secrets, cryptography and rate limiting | Credential/signature, Redis outage, and production configuration tests cover rejection of development secrets, credential hashing, signed commands, revoked scope, and failure behavior. See `apps/api/test/credentials.spec.ts:21`, `apps/api/test/rate-limit.spec.ts:158` and `apps/api/test/security-audit.spec.ts`. |
| Configuration, components, logging and recovery | Reviewed production images and defaults, registry dependencies, audit event models and the recovery runbook. A local PostgreSQL fixture was backed up, changed, restored, then read back. Production disks, external log retention, alert delivery and offsite backup recovery remain unverified. |

## v1 boundaries

- This release hardens the existing hosted software. It excludes adding product modules, live deployment and independent penetration testing.
- Physical actuation, fire/emergency integration, manual override, obstruction sensing and safe offline behavior need acceptance on the actual site with qualified installers. A simulator run establishes software behavior only.
- Biometric and DPDP readiness requires a deployment-specific privacy and legal review, including collection, retention, access and deletion practices. Vendor firmware, SDK licensing, secure storage and real event behavior remain unverified.
- `/privacy` and `/terms` are drafts built from the data inventory, with `[PLACEHOLDER]` entity details and a visible legal-review banner. Counsel must settle the fiduciary/processor split, statutory retention minimums, parental consent for minors and the grievance officer before publication.
- Hosted infrastructure owners must validate actual ingress certificates, proxy trust, private remote device transport where applicable, and recovery and incident procedures before a live rollout. The local HTTPS smoke test used a generated certificate and the bundled Nginx.

## Verification record

The application workflow used Linux, Node 22.23.5, pnpm 12.15.0, `CI=true`, the environment from `.github/workflows/ci.yml`, and a fresh PostgreSQL database. The published service tags from the workflow were used. The MQTT service ran the workflow's anonymous test configuration separately from the authenticated production broker. The Linux container replaced the GitHub-hosted runner, so checkout, GitHub artifact upload and remote cache actions were outside local verification.

| Command or scenario | Exit | Evidence |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | Linux workspace install with the audited lockfile. |
| `pnpm --filter @societyos/api exec prisma generate` | 0 | Prisma v6.19.3 generated successfully with the scoped dependency overrides. |
| `pnpm --filter @societyos/api db:deploy` and `pnpm --filter @societyos/api db:seed` | 0 each | Fresh CI-only database migrated and seeded. |
| `pnpm lint` and `pnpm typecheck` | 0 each | Root lint and recursive TypeScript checks. |
| `pnpm test` | 0 | API 577 tests, mobile 45 and edge connector 59 (post-1.0 wave 2, macOS, CI environment). |
| `mosquitto_pub -h 127.0.0.1 -t ci-ready -m ping` | 0 | Executed inside the CI broker. |
| `pnpm --filter @societyos/api test:e2e` | 0 | 178 tests as the RLS app role (133 of them isolation checks), including MQTT, tenant lifecycle, MFA, OIDC, polls and expenses, and privacy rights. |
| `pnpm --filter @societyos/api build` and `pnpm --filter @societyos/web build` | 0 each | Compiled both applications on Linux. |
| `pnpm --filter @societyos/web exec playwright install --with-deps chromium` | 0 | Chromium and system dependencies installed. |
| `pnpm --filter @societyos/api start` and `pnpm --filter @societyos/web dev`, checked with `curl -fsS` | 0 each | API health and web login became ready. |
| `pnpm --filter @societyos/web test:e2e` | 0 | 24 Chromium tests, including polls, expenses and the draft legal pages. |
| `docker compose config -q` with the dev, prod and preview files | 0 each | Used the example for interpolation and `--no-env-resolution` for production-derived configurations. The normalized port assertion also returned 0. |
| `sh -n` on each operations script and `sh infrastructure/tests/mqtt-credentials.sh` | 0 each | The broker regressions were 1 before the fixes. Real credential generation for API-only and per-device setups also returned 0. |
| `docker build -f apps/api/Dockerfile .` and `docker build -f apps/web/Dockerfile .` | 0 each | The API image has migrations without its demo seed. A fixture-marker scan of the web image returned 0. |
| Production image startup with `.env.production.example` | 1, expected | Rejected the placeholder database password before attempting migrations. |
| Preview Compose startup and `exec -T api node_modules/.bin/tsx prisma/seed.ts` | 0 each | The same API image seeds only when the preview overlay mounts the fixture. The database assertion confirmed seeded societies. |
| `docker compose up -d --wait` for the isolated production topology | 0 | Tested with synthetic credentials and host ports unpublished. Database had zero users and societies after startup. Redis required authentication. The broker rejected an anonymous client (135) and accepted the scoped device health publish (0). A command-topic test produced an authorization denial verified by assertion (0). |
| `nginx -t` and local HTTPS ingress assertions | 0 each | Generated certificate, HTTPS health and security headers, allowed and foreign CORS origins, disabled mock payments, and Secure/HttpOnly/SameSite=Strict cookies. First admin bootstrap and the DB rotation/hash assertions returned 0. Repeating the same bootstrap returned 1 as expected. |
| `sh infrastructure/scripts/backup-postgres.sh` and `CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh <dump>` | 0 each | Ran against disposable PostgreSQL 17. The post-restore equality assertion returned 0. |
| `pnpm audit --json` and `pnpm audit --prod --json` | 0 each | No advisories after the DEP-03 remediation. |
| `sh infrastructure/tests/production-secrets.sh` | 0 | Was 1 before the Docker-secrets migration. |
| `shasum -a 256` on the four blueprint PDF paths | 0 | Both root PDFs matched their `docs/requirements` counterparts and the root copies were removed with approval. |

The focused production environment regressions returned 1 before the fixes and 0 afterward. The original security report is historical evidence of its own commands only. The current run independently exercised its tenant isolation, credential hashing, rate-limit and idempotency claims.

## Launch packs

Working documents for the launch blockers. Each is engineering-prepared; none replaces the professional or owner sign-off it names.

| Pack | Use |
| --- | --- |
| [Pilot runbook](PILOT_RUNBOOK.md) | Supervised pilot at one or two societies: entry and exit criteria, training, manual fallback |
| [Gate installer acceptance](GATE_INSTALLER_ACCEPTANCE.md) | Site acceptance sheet for edge offline control, for a qualified installer |
| [Penetration test scope](PENTEST_SCOPE.md) | Scope and rules of engagement for the independent pentest |
| [Pentest staging preparation](PENTEST_STAGING_PREP.md) | Isolated staging environment for the testers |
| [Production go-live checklist](PRODUCTION_GOLIVE.md) | Hosting, TLS, backups, restore, PITR, paging and rollback |
| [Legal review brief](legal/LEGAL_REVIEW_BRIEF.md) | DPDP Act 2023 questions for counsel |
