# SocietyOS v1 release readiness

Scope: the hosted multi-tenant application, the production Compose stack, and synthetic verification in local containers. The blueprint comparison uses sections 1, 8, 9, 10 and 11 of [the implementation blueprint](requirements/SocietyOS_Implementation_Blueprint.pdf). The audit used source and configuration review, isolated regression tests, and disposable service instances. It did not target live systems or use real tenant data.

## Blueprint comparison

| Blueprint | Status | Implementation and remaining work |
| --- | --- | --- |
| §1 Tenant foundation and MVP | Implemented | Society, building, flat and membership models, role and resource authorization, visitor invitations and QR/PIN passes, and admin, resident, guard and kiosk flows. The tenant-lifecycle suite covers onboarding, password rotation, flat boundaries and cross-society denial. See `apps/api/prisma/schema.prisma:196`, `apps/api/src/common/authz.service.ts:27`, `apps/api/src/visitors/visitor-passes.service.ts`, `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:56`, and `apps/web/app/kiosk/page.tsx`. |
| §1 Later modules | Partial | The existing schema and surfaces cover announcements, maintenance, payments and amenity bookings. The full later blueprint scope, including polls and broader expense tracking, remains outside this release. See `apps/api/prisma/schema.prisma:679` and `apps/api/src/payments/payments.service.ts`. |
| §8 Identity, tenant isolation and credential controls | Partial | Application-level tenant checks, stored password hashes, refresh rotation, secure cookies, keyed visitor credentials and atomic redemption are implemented. OIDC, privileged MFA and PostgreSQL row-level security are missing. See `apps/api/src/auth/auth.service.ts:61`, `apps/api/src/auth/auth.controller.ts:204`, `apps/api/src/visitors/credentials.service.ts:17`, and `apps/api/src/access/access-engine.service.ts:162`. |
| §8 Transport, recovery and physical safety | Partial | The private broker uses authentication and topic ACLs. The production HTTP ingress requires a TLS terminator and remote device links require a TLS endpoint. Recovery was rehearsed against disposable PostgreSQL. Disk and backup encryption, external TLS, and emergency operation require deployment-specific evidence. See `infrastructure/docker/mosquitto/mosquitto.prod.conf:1`, `docker-compose.prod.yml`, `docs/DEPLOYMENT.md`, and `docs/RUNBOOK.md`. |
| §9 Stages 1–3, foundation through kiosk | Partial | Tenant and visitor flows, guard verification, kiosk and the database-backed notification worker exist. Stage 1's OIDC requirement is missing. See `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:123`, `apps/api/src/notifications/notifications.service.ts:63`, and `apps/web/e2e/workflows.spec.ts`. |
| §9 Stage 4, access engine and simulator | Implemented for simulation | Access decisions, signed commands, broker acknowledgements, gate state and simulated device flows are present. Verification with real sensors, obstructions and gate hardware is separate. See `apps/api/src/access/access-engine.service.ts:162`, `apps/api/src/devices/mqtt.service.ts:251`, and `apps/device-simulator/src/index.ts`. |
| §9 Stage 5, offline edge control | Partial | The edge connector reads and synchronizes supported vendor data. A complete, independently operating offline gate controller with demonstrated bounded policy and emergency egress remains open. See `apps/edge-connector/src/runner.ts`. |
| §9 Stage 6, mobile and society modules | Implemented for current scope | The Expo app and current society modules exist. See `apps/mobile/App.tsx`, `apps/api/prisma/schema.prisma:679` and `apps/web/e2e/community.spec.ts`. |
| §9 Stage 7, physical hardware pilot | Missing evidence | Biometric event integration and command paths are present. The audit did not exercise real hardware or a pilot site. See `apps/api/src/devices/vendor/biometric-ingest.service.ts`. |
| §9 Stage 8, production hardening | Partial | Container hardening and the recovery drill were performed locally. Independent security testing, capacity evidence and deployment-specific checks remain open. See the production findings and audit coverage below. |
| §10 Tests, deployment and operations | Partial | Jest/Supertest, Playwright, MQTT integration, documented health checks and a local restore drill cover software verification. Managed PostgreSQL PITR, k6 capacity results, paging and retention in a real environment, and an independent penetration test have no release evidence. See `.github/workflows/ci.yml`, `apps/api/test/e2e`, `apps/web/e2e`, and `infrastructure/scripts/restore-postgres.sh`. |
| §11 Build checklist and risks | Partial | The pnpm workspace, schema, local services, tenant administration and negative isolation tests exist. Hardware model/firmware, incident ownership, hosting and privacy decisions must be made for the actual deployment. See `pnpm-workspace.yaml`, `docker-compose.yml`, and `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:296`. |

## Production safety findings

Severity describes release impact. Confirmed means a regression test, configuration assertion, artifact inspection, or registry audit established the condition. The registry supplied advisory severity without numeric CVSS scores. Local production smoke testing covers synthetic identities only.

| ID | Severity | Location | Impact and reproduction | Fix and status |
| --- | --- | --- | --- | --- |
| PROD-01 | High | `apps/api/src/config/env.ts:151` | Unchanged example credentials or the development database password could reach production startup. Seven production fixture assertions reproduced configuration acceptance. | Reject known example and development values at validation, before image migrations or administrator bootstrap. Confirmed, fixed. |
| PROD-02 | High | `apps/api/src/config/env.ts:208`, `apps/api/src/devices/mqtt.service.ts:58` | Production allowed disabling application rate limits and MQTT certificate verification. Two new `env-config.spec.ts` cases failed before the fix. | Require both protections in production. The focused suite passed all 27 cases after the fix. Confirmed, fixed. |
| PROD-03 | Medium | `apps/api/Dockerfile:37`, `apps/api/prisma/seed.ts` | The baseline image shipped a seed containing demo accounts and device configuration. An image file-absence assertion and an explicit production execution of the seed reproduced the exposure and guard gap. | Exclude the seed from the image, block production execution and explicitly mount it for preview only. Confirmed, fixed. |
| PROD-04 | Medium | `docker-compose.prod.yml:162`, `apps/api/src/config/env.ts:146` | Standalone Nginx published plaintext HTTP on all host interfaces and production allowed HTTP origins. The normalized Compose port assertion and three origin tests reproduced both conditions. | Default HTTP to a loopback bind behind the TLS terminator, require HTTPS production origins and preserve Secure cookies. Confirmed, fixed. |
| DEP-01 | High | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | `pnpm audit --json` reported Prisma's transitive `deepmerge-ts` advisory GHSA-ggr8-5vv4-36mx. | Override Prisma's dependency to 8.0.0. The subsequent audit returned zero high/critical advisories. Confirmed, fixed. |
| DEP-02 | High | `pnpm-lock.yaml`, `pnpm-workspace.yaml` | The same audit reported Prisma's transitive `effect` advisory GHSA-7589-6fvf-x4pw. | Override Prisma's dependency to 3.22.1. The subsequent audit returned zero high/critical advisories. Confirmed, fixed. |
| PROD-05 | Medium | `infrastructure/scripts/generate-mqtt-credentials.sh:12` | Bootstrap accepted implicit demo topic IDs and overwrote existing ACLs when rerun. The isolated regression reproduced both issues, including ACL replacement after a failed credential generation. | Bootstrap the API before devices exist, require explicit IDs for optional device credentials, and refuse to overwrite existing credentials. Stage new files and publish them after successful generation. Confirmed, fixed. |
| DEP-03 | Moderate | `pnpm-lock.yaml` | The post-fix full and production-filtered audits returned exit 1 for `glob` GHSA-3g3m-2fjr-6pw4 and `minimatch` GHSA-g3hv-75wg-m249. Paths include API build/test tooling and the mobile Expo toolchain. | Resolve through compatible toolchain updates. Confirmed package presence. Runtime reachability was not established. |
| OPS-01 | High when remote devices are enabled | `infrastructure/docker/mosquitto/mosquitto.prod.conf:7`, `docs/DEPLOYMENT.md:150` | The default MQTT listener is plaintext on the private Docker network. The local configuration provides no TLS endpoint for remote devices. | Supply and verify a TLS endpoint with individual device identities before connecting remote devices. Confirmed configuration gap, deployment-dependent. |

## Audit coverage

| Area | Evidence and limits |
| --- | --- |
| Access control and authentication | Application guards, scoped data access, temporary-password enforcement and cross-society negative tests. See `apps/api/src/auth/society-scope.guard.ts:25`, `apps/api/src/auth/jwt-auth.guard.ts:126` and `apps/api/test/e2e/tenant-lifecycle.e2e-spec.ts:296`. No database RLS policy found. |
| Injection and integrity | Reviewed DTO validation and the parameterized Prisma advisory lock. Existing idempotency and access engine tests cover result replay and atomic redemption. See `apps/api/src/main.ts`, `apps/api/src/visitors/idempotency.service.ts:11` and `apps/api/test/idempotency.spec.ts:169`. |
| XSS, CSRF and SSRF | Reviewed Nginx/browser headers, CORS, SameSite cookie settings and selected outbound notification endpoint checks. See `infrastructure/nginx/nginx.conf`, `apps/api/src/auth/auth.controller.ts:204` and `apps/api/src/notifications/web-push-endpoint.ts`. No exhaustive endpoint or browser security review. |
| Secrets, cryptography and rate limiting | Credential/signature, Redis outage, and production configuration tests cover rejection of development secrets, credential hashing, signed commands, revoked scope, and failure behavior. See `apps/api/test/credentials.spec.ts:21`, `apps/api/test/rate-limit.spec.ts:158` and `apps/api/test/security-audit.spec.ts`. |
| Configuration, components, logging and recovery | Reviewed production images and defaults, registry dependencies, audit event models and the recovery runbook. A local PostgreSQL fixture was backed up, changed, restored, then read back. Production disks, external log retention, alert delivery and offsite backup recovery remain unverified. |

## v1 boundaries

- This release hardens the existing hosted software. It excludes adding product modules, live deployment and independent penetration testing.
- Physical actuation, fire/emergency integration, manual override, obstruction sensing and safe offline behavior need acceptance on the actual site with qualified installers. A simulator run establishes software behavior only.
- Biometric and DPDP readiness requires a deployment-specific privacy and legal review, including collection, retention, access and deletion practices. Vendor firmware, SDK licensing, secure storage and real event behavior remain unverified.
- Hosted infrastructure owners must validate actual ingress certificates, proxy trust, private remote device transport where applicable, and recovery and incident procedures before a live rollout. The local HTTPS smoke test used a generated certificate and an isolated terminator.

## Verification record

The application workflow used Linux, Node 22.23.5, pnpm 12.15.0, `CI=true`, the environment from `.github/workflows/ci.yml`, and a fresh PostgreSQL database. The published service tags from the workflow were used. The MQTT service ran the workflow's anonymous test configuration separately from the authenticated production broker. The Linux container replaced the GitHub-hosted runner, so checkout, GitHub artifact upload and remote cache actions were outside local verification.

| Command or scenario | Exit | Evidence |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | Linux workspace install with the audited lockfile. |
| `pnpm --filter @societyos/api exec prisma generate` | 0 | Prisma v6.19.3 generated successfully with the scoped dependency overrides. |
| `pnpm --filter @societyos/api db:deploy` and `pnpm --filter @societyos/api db:seed` | 0 each | Fresh CI-only database migrated and seeded. |
| `pnpm lint` and `pnpm typecheck` | 0 each | Root lint and recursive TypeScript checks. |
| `pnpm test` | 0 | API 447 tests across 30 suites, mobile 44 tests and edge connector 46 tests. |
| `mosquitto_pub -h 127.0.0.1 -t ci-ready -m ping` | 0 | Executed inside the CI broker. |
| `pnpm --filter @societyos/api test:e2e` | 0 | 32 tests across five suites, including MQTT and tenant lifecycle. |
| `pnpm --filter @societyos/api build` and `pnpm --filter @societyos/web build` | 0 each | Compiled both applications on Linux. |
| `pnpm --filter @societyos/web exec playwright install --with-deps chromium` | 0 | Chromium and system dependencies installed. |
| `pnpm --filter @societyos/api start` and `pnpm --filter @societyos/web dev`, checked with `curl -fsS` | 0 each | API health and web login became ready. |
| `pnpm --filter @societyos/web test:e2e` | 0 | 17 Chromium tests. |
| `docker compose config -q` with the dev, prod and preview files | 0 each | Used the example for interpolation and `--no-env-resolution` for production-derived configurations. The normalized port assertion also returned 0. |
| `sh -n` on each operations script and `sh infrastructure/tests/mqtt-credentials.sh` | 0 each | The broker regressions were 1 before the fixes. Real credential generation for API-only and per-device setups also returned 0. |
| `docker build -f apps/api/Dockerfile .` and `docker build -f apps/web/Dockerfile .` | 0 each | The API image has migrations without its demo seed. A fixture-marker scan of the web image returned 0. |
| Production image startup with `.env.production.example` | 1, expected | Rejected the placeholder database password before attempting migrations. |
| Preview Compose startup and `exec -T api node_modules/.bin/tsx prisma/seed.ts` | 0 each | The same API image seeds only when the preview overlay mounts the fixture. The database assertion confirmed seeded societies. |
| `docker compose up -d --wait` for the isolated production topology | 0 | Tested with synthetic credentials and host ports unpublished. Database had zero users and societies after startup. Redis required authentication. The broker rejected an anonymous client (135) and accepted the scoped device health publish (0). A command-topic test produced an authorization denial verified by assertion (0). |
| `nginx -t` and local HTTPS ingress assertions | 0 each | Generated certificate, HTTPS health and security headers, allowed and foreign CORS origins, disabled mock payments, and Secure/HttpOnly/SameSite=Strict cookies. First admin bootstrap and the DB rotation/hash assertions returned 0. Repeating the same bootstrap returned 1 as expected. |
| `sh infrastructure/scripts/backup-postgres.sh` and `CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh <dump>` | 0 each | Ran against disposable PostgreSQL 17. The post-restore equality assertion returned 0. |
| `pnpm audit --json` and `pnpm audit --prod --json` | 1 each | Each returned zero high or critical advisories and two moderate advisories after remediation. |
| `shasum -a 256` on the four blueprint PDF paths | 0 | Both root PDFs matched their `docs/requirements` counterparts and the root copies were removed with approval. |

The focused production environment regressions returned 1 before the fixes and 0 afterward. The original security report is historical evidence of its own commands only. The current run independently exercised its tenant isolation, credential hashing, rate-limit and idempotency claims.
