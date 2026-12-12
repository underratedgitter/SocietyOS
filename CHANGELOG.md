# Changelog

All notable changes to SocietyOS are recorded here. The project follows
[Semantic Versioning](https://semver.org/) and the format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- `pnpm dev:setup` sets up a local environment in one command, and `pnpm preflight` checks Node,
  pnpm, the Docker daemon, busy ports and env files with a fix for each problem. The API now says
  how to create `apps/api/.env` when `DATABASE_URL` is missing. It also creates the non-owner
  `societyos_app` role for row-level security.
- The web login page shows an "API unreachable" state with a Retry button when the API cannot be
  reached, instead of failing silently or blaming the credentials.

- Residents created by a CSV import can now sign in. Approving one queues an invite (email, and
  SMS when they have a phone) with a single-use link that expires after 48 hours.
  `POST /auth/set-password` redeems it, and administrators can send a fresh link with
  `POST /societies/:id/residents/:userId/resend-invite`. The link opens the web page
  `/set-password`.

### Changed

- API unit tests no longer read a local `apps/api/.env`, so `pnpm test` passes on a clean clone.
- Upgrade notes for the Nginx TLS and Alertmanager changes (terminator reconfiguration, HTTP-only
  terminals, fail-closed paging, preflight overlay) are in `docs/RELEASE.md`.
- The EMAIL channel of the notification outbox now sends through Resend when
  `EMAIL_PROVIDER=resend` (with `RESEND_API_KEY` and `EMAIL_FROM`). The default `mock`
  provider only logs, as before.

- The notification outbox delivers each channel in its own lane with bounded
  concurrency and an 8 second send timeout, so a hanging provider no longer stalls
  the queue.
- Pass exhaustion in the maintenance sweep is one set-based `UPDATE`; the society
  overview reads its counters in one query.
- The Prisma pool is explicit and configurable with `DATABASE_CONNECTION_LIMIT`
  and `DATABASE_POOL_TIMEOUT` (see the deployment guide).
- `GET /societies/:id/residents` and `/flats` accept `limit` and `cursor` and then
  return `{ items, nextCursor }`; without them the response is unchanged.
- Poll ballots are counted once per flat instead of once per voter; a migration
  assigns existing ballots to flats and deletes none.
- Failed sign-ins lock out per address and account, with an account-wide ceiling of
  20 attempts per 15 minutes, instead of locking the account after five attempts
  from anywhere.
- ESLint now runs the typescript-eslint recommended and React hooks rules.

### Fixed

- The edge connector no longer rejects a valid SQL source whose cursor column ends in
  `offset`, `limit` or `fetch` (for example `ts_offset`) with a misleading ORDER BY error.
- The edge connector now honours an emergency reset when the hold was applied but its first
  journal write failed; before, the reset returned success and the exits stayed held open.
- Withdrawing biometric consent for a society where the user has no consent or biometric
  identity no longer writes an audit row into that society.
- Patched the `ws`, `node-forge`, `terser` and `minimatch` dependency advisories reported by
  `pnpm audit` (`ws` on the API's MQTT client path; the others are mobile and test tooling).
- Guards and residents no longer see the reporter's email on maintenance tickets.
- Removing a resident from their last flat, or the stale-biometrics sweep, now evicts
  the gate's cached templates so deleted templates stop matching immediately.
- PIN verification now limits wrong guesses per gate device or guard (20 per 15 minutes); the
  old limit only counted repeats of the same value, so walking through PINs was unrestricted.
- Registering a relative, issuing a relative quick pass and removing a relative now write audit rows.
- A resident can no longer add an existing account that is not a member of the society to their flat;
  they get 409 `ACCOUNT_NOT_IN_SOCIETY` and an administrator must add it.
- The guard console no longer animates the barrier open for a denied credential, and the
  emergency hold and release now go to every gate of the society, not only the first.

### Added

- Bulk onboarding from CSV: an admin *Import* tab with a downloadable template, and
  `POST /societies/:societyId/import/preview` and `/commit`. The preview reports row
  errors, warnings and would-create/skip counts; the commit is a single transaction
  that is safe to re-run. Residents are created as pending registrations with no
  password and no notification, and the audit entry records counts only.
- Administrator approval for self-registered residents: the Residents tab shows the
  requested flat and can approve (links the flat and activates the membership) or
  reject (disables it), with both decisions audit-logged.
- PostgreSQL row-level security across 38 tenant tables, with the API connecting
  as the non-owner `societyos_app` role. Queries without a tenant context are
  denied; named bypasses are documented in `docs/RLS.md`.
- DPDP Act 2023 data-principal rights: self-service personal data export,
  erasure after a seven-day cooling-off period, configurable retention sweeps,
  privacy-notice acknowledgement and an engineering data inventory.
- Offline edge gate control with an encrypted, bounded credential snapshot,
  fail-safe exits, fail-secure entry, a latched emergency egress and a durable
  journal that replays each event once.
- TOTP two-step verification for platform and society administrators, with
  fail-closed attempt limits, recovery codes and re-enrollment.
- Generic OIDC sign-in with PKCE, verified email and explicit account linking.
  Administrators still complete TOTP after an OIDC sign-in.
- Community polls with society, building and owners-only audiences, live or
  closing-time results, early close and audited deletion.
- Society expense ledger with category totals, maintenance-income reporting,
  net balance and CSV export in integer paise.
- Prometheus metrics, alert rules, Alertmanager, Grafana dashboards, redacted
  JSON logs and k6 preview load scenarios.
- Per-service production secrets: API configuration, database password and
  broker health credentials are mounted separately instead of sharing one env
  file with every container.
- Documentation set for supervised pilots, production go-live, independent
  penetration testing and physical gate acceptance.

### Changed

- Rebuilt the README as a screenshot-led product guide and added
  `docs/README.md` as a documentation index.
- Added mobile app screenshots to the README and enabled the existing Expo web
  preview target with `react-dom` and `react-native-web`.
- Added `pnpm docs:check`, a dependency-free Markdown link checker, to CI so a
  broken relative link fails the build.
- Reworked the contributing guide around the public test surface, tenant-safety
  rules and review checklist.
- Documented the separate `apps/api/.env` required by the Prisma CLI and API
  runtime; the previous single-file setup could not apply migrations.
- Updated the security model, architecture boundaries and module guide to match
  row-level security, biometric ingestion, OIDC and the current module set.

### Fixed

- The edge-connector image now builds on the same Node 22 Alpine base as the API
  (it was Node 26), is built and Trivy-scanned in CI, and is published with the
  API and web images, with SBOM and provenance, by the release workflow.

- `/healthz` and Swagger no longer hardcode version `1.0.0`. They report `APP_VERSION`
  (set from the release tag) or the `package.json` version, and `/healthz` adds the
  `gitSha` when `APP_GIT_SHA` is set. The release workflow now fails unless CI
  succeeded for the tagged commit.

- Self-registration without a relationship now records FAMILY, matching the
  registration response, instead of OWNER. Approving and rejecting a pending
  resident are atomic: a registration another administrator already decided
  returns 409 `NOT_PENDING_APPROVAL`. The Residents tab shows the requested
  relationship.
- Limited `POST /auth/change-password` to five attempts per user per 15
  minutes, failing closed when the rate-limit store is unavailable.
- Hikvision ISAPI and Dahua HTTP push-URL tokens are no longer accepted as
  bearer tokens on the native device API (`/device-api/*`, `/access/verify`),
  which exposed edge-sync credential and biometric hashes.
- Residents can no longer reactivate a disabled, pending or invited society
  membership by adding that person as a household member; only a society
  administrator can (409 `MEMBERSHIP_NOT_ACTIVE`).
- Moved bcrypt login verification off the API event loop so concurrent sign-ins
  no longer stall unrelated requests.
- Ran a fresh maintenance pass for sweeps requested while another pass was
  already in progress.
- Preserved society announcements when their author is erased; the author is now
  set to `NULL` instead of cascading the delete.
- Kept the migration history private when the application role predates the
  row-level security migration.
- The 15-second notification credential scrub no longer scans the whole
  `Notification` table: a partial index covers only rows that still carry a PIN
  or pass link (sent and failed rows are already scrubbed by the outbox drain).
- `DeviceHealthLog`, `AuditLog`, `GateCommand`, `SecurityAlert` and `Notification` rows no
  longer grow forever. The maintenance sweep deletes them past
  `DEVICE_HEALTH_RETENTION_DAYS` (30), `NOTIFICATION_RETENTION_DAYS` (90),
  `GATE_COMMAND_RETENTION_DAYS` (180), `SECURITY_ALERT_RETENTION_DAYS` (365) and
  `AUDIT_LOG_RETENTION_DAYS` (365; `0` keeps forever) in bounded batches
  (`RETENTION_DELETE_BATCH_SIZE`), backed by new concurrently-built indexes.
- Unexpected errors and 5xx responses are now always logged with the request id
  and a secret-redacted stack in production (previously silent), and the client
  always receives the generic `INTERNAL_ERROR` body instead of the raw message.

## 1.0.0

### Security

- Isolated API unit tests from the HTTP cookie and payment settings used by CI
  integration tests.
- Hardened production startup against example credentials and insecure origins.
- Restricted the production HTTP proxy's default host bind to loopback.
- Prevented broker bootstrap from replacing existing device credentials.
- Patched high-severity Prisma configuration dependencies.

### Changed

- Excluded demo seed data from container builds and blocked the seed in
  production.
- Added workspace linting to CI.

### Verified

- PostgreSQL backup and restore, with the remaining deployment checks recorded in
  `docs/RELEASE_READINESS.md`.
