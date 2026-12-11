# PostgreSQL row-level security

SocietyOS isolates tenants in two layers. The application layer
(`AuthzService`, `SocietyScopeGuard`, `FlatScopeGuard` and the services'
`where: { societyId }` filters) decides what a caller may do. Underneath it,
PostgreSQL row-level security (RLS) makes the database refuse rows of any other
society. A query that forgets its tenant filter then returns nothing, and a
write aimed at another society fails.

RLS is defence in depth. It does not replace the application checks, and it
does not defend against SQL injection (see [Limits](#limits)).

## Design

### Roles

| Role | Used by | RLS |
| --- | --- | --- |
| Owner, e.g. `societyos` (`MIGRATION_DATABASE_URL`) | `prisma migrate deploy`, the demo seed, backups and restores, operators | Not subject to RLS. It owns the tables and `FORCE ROW LEVEL SECURITY` is not set |
| App role `societyos_app` (`DATABASE_URL`) | The API, its timers and workers, and `bootstrap-admin` | Subject to every policy: `NOSUPERUSER`, `NOBYPASSRLS`, owns nothing |

`infrastructure/scripts/setup-postgres-app-role.sh` creates or updates the app
role. It is idempotent. It grants `CONNECT` on the database, `USAGE` on the
schema and `SELECT, INSERT, UPDATE, DELETE` on the tables and sequences, plus
default privileges for tables that later migrations create. It revokes
everything on `_prisma_migrations`, and the RLS migration repeats that revoke for
deployments where the role existed before the first migration. No DDL is granted.

The database role is the rollout switch. Because the owner bypasses RLS, a
deployment whose `DATABASE_URL` still names the owner runs exactly as before.
At startup the API logs which mode it is in:

- `RLS: enforced for database role "societyos_app"` means policies apply.
- `RLS: connected as "societyos", which owns the tables or bypasses RLS` means
  tenant isolation is application-only.

In production, config validation (`apps/api/src/config/env.ts`) also warns when
`MIGRATION_DATABASE_URL` is unset or uses the same role as `DATABASE_URL`. It
refuses to start when the two URLs name different hosts, databases or schemas.

### Tenant context

Every request gets an `AsyncLocalStorage` context from `RlsContextMiddleware`.
Code that learns the tenant binds it:

- `SocietyScopeGuard` and `AuthzService.society()` bind the `:societyId` route
  parameter before they check membership.
- `FlatScopeGuard` and `AuthzService.flat()`, `.building()` and `.device()`
  resolve the row's society ([`TENANT_RESOLVE`](#bypass-inventory)) and bind it.
- `DeviceAuthGuard`, `PushDeviceGuard`, the ZKTeco ADMS controller and the MQTT
  ingest (which uses the society in the topic) bind the device's society.
- The payments controller and webhooks, the public flat directory and public
  registration bind the society they name.
- `JwtAuthGuard` records `app.user_id`.

A request is bound once. Binding a second, different society throws
`CROSS_TENANT_CONTEXT` (403), and `runWithSociety()` refuses to switch inside a
scoped request.

`PrismaService` (`apps/api/src/common/prisma.service.ts`) turns the context into
transaction-local settings with
`set_config('app.society_id' | 'app.user_id' | 'app.bypass_rls', value, true)`:

| Call | What runs |
| --- | --- |
| Standalone model or raw query | `$transaction([set_config, query])` |
| Batch `$transaction([...])` | `set_config` prepended to the batch |
| Interactive `$transaction(fn)` | `set_config` as the first statement inside the transaction |

Without context, nothing is added. The policies then match no row (deny by
default), and the API logs `RLS: <Model> query ran without tenant context` once
per model.

**Why a wrapper around the client, and not a client extension or a
request-scoped transaction.** `PrismaService` keeps its `PrismaClient` type, so
no service, guard or test changes how it calls Prisma. The wrapper also leaves
existing transaction semantics alone:

- A query issued with `this.prisma` inside a `$transaction` callback still runs
  on its own connection, exactly as before.
- Isolation levels and timeouts pass through unchanged.
- `pg_advisory_xact_lock` keeps working. Polls, bootstrap, idempotency, pass
  caps, invoices, erasure and device sync all take their advisory locks inside
  interactive transactions, after `set_config` and under the same context.

`set_config(..., true)` is local to the transaction, so a pooled connection
never carries a tenant into the next query. A request-wide transaction would
have held a connection for the whole request and changed every service's
locking and error behaviour. A Prisma `$extends` extension cannot wrap an
interactive transaction and changes the client type everywhere.

The cost is one `BEGIN`, a `SELECT set_config(...)` and a `COMMIT` around each
standalone query that runs with a context.

The context is read when a query or transaction is created. Prisma's fluent
relation API (`findUnique(...).relation()`) is not wrapped, and the code does
not use it.

### Policies

Migration `20261201100000_postgres_rls` enables RLS on every tenant table and
adds one `tenant_isolation` policy per table, built from three helpers:

- `societyos_rls_bypass()` is true when `app.bypass_rls = 'on'`.
- `societyos_rls_societies()` returns the societies in scope: `app.society_id`
  as a `uuid[]`, or `NULL` when it is empty or unset.
- `societyos_rls_society()` returns the single society in scope, or `NULL`
  unless exactly one is set.

Reads (`USING`) match `societyos_rls_bypass() OR society = ANY
(societyos_rls_societies())`. Writes (`WITH CHECK`) match
`societyos_rls_bypass() OR society = societyos_rls_society()`. With no context
both are `NULL`, so nothing is visible and nothing can be written.

Tables without a society column reach it through a parent with `EXISTS`:

| Table | Path |
| --- | --- |
| `Flat` | `Building.societyId` |
| `ResidentFlatMembership` | `Flat` then `Building` |
| `VisitorPassAccessPoint`, `VisitorApproval`, `VisitorPassUse` | `VisitorPass.societyId` |
| `VisitorPassCredential` | `VisitorPass.societyId`, and its own optional `societyId` must match when set |
| `DeviceCredential`, `DeviceAccessPoint`, `GateCommand`, `DeviceEvent`, `DeviceHealthLog`, `BiometricEventReceipt`, `DeviceSyncCommand` | `Device.societyId` |
| `poll_votes` | `polls.society_id` |

Rows whose society is `NULL` are visible only under a bypass. These are
platform-level `AuditLog`, `SecurityAlert` and `Notification` rows, and erasure
requests of platform administrators. PostgreSQL checks `INSERT ... RETURNING`,
which Prisma's `create` uses, against the read policy too. Code that writes such
rows therefore runs inside a bypass (sign-in, session, privacy, bootstrap).
The platform-only `PlatformAdminInvite` table also requires an explicit RLS
bypass for every operation. It sits outside the 38 tenant tables.

The existing tenant-integrity triggers (`20261030162000_tenant_integrity`) run
as the app role, so their parent lookups are filtered too. A row pointing at
another society's parent is still rejected, now because the parent is
invisible.

### Member-society scope

Two user-wide listings span every society the caller belongs to:
`GET /visitor-passes` without `societyId`, and `GET /societies`. They run under
`runWithMemberSocieties()`, which sets `app.society_id` to a comma-separated list
of the caller's active member societies. The list comes from the caller's own
memberships, the `MEMBER_SOCIETIES` lookup. Such a scope can read rows of those
societies only. It cannot insert or update, because writes need exactly one
society in scope. Policies would still allow a `DELETE` of those societies' rows; by convention the two listings only read.

## Covered tables

All 38 tenant tables are protected:

- **`Society`**, by its `id`.
- **Their own `societyId`:** `SocietyMembership`, `Building`, `Visitor`,
  `VisitorPass`, `AccessPoint`, `Device`, `BiometricIdentity`, `AccessEvent`,
  `AuditLog`, `SecurityAlert`, `Notification`, `ErasureRequest`,
  `PrivacyAcknowledgement`, `BiometricConsent`, `RetiredBiometricIdentity` and
  `AccessEventDailyTotal`.
- **Their own `society_id`:** `announcements`, `maintenance_tickets`,
  `amenity_bookings`, `maintenance_invoices`, `biometric_templates`, `polls` and
  `society_expenses`.
- **Through a parent:** the 15 tables in the [parent-path table](#policies),
  including `VisitorPassCredential`.

### Excluded tables

| Table | Why it stays unprotected | How it avoids leaking tenant data |
| --- | --- | --- |
| `User` | Global identity; sign-in must find a user before any society is known | No tenant columns. Society data is reached only through protected tables (`SocietyMembership`, `ResidentFlatMembership`) |
| `PasswordSetToken` | A password-set invite is redeemed by its token before any society is known | Holds only the user id, a SHA-256 digest of a 256-bit secret and timestamps |
| `Session` | Refresh tokens are validated before a society is known | Holds only the user id, token hash and user agent |
| `OidcIdentity` | Provider subject links are global | Holds issuer, subject, email and user id |
| `push_device_tokens` | A user's device tokens are global and are looked up by user | Holds only user-owned device tokens |
| `IdempotencyRecord` | Keyed lookups made before and during tenant work | Keys are namespaced by actor and society (`community:<society>:<user>:<key>`, `access-verify:<device or user>:<request>`, `visitor-passes:<user>:<key>`), so a key cannot be guessed across tenants. Replayed pass responses omit credentials |
| `_prisma_migrations` | Migration history | The app role has no privileges on it |

The e2e suite asserts that this allow-list is exact and that none of these
tables has a society column.

## Bypass inventory

Every bypass sets `app.bypass_rls = 'on'` for one scope and names a reason.
Each site carries one of these grep-able markers:
`runWithRlsBypass('REASON'`, `@RlsBypass('REASON')` (a method decorator), or
`// RLS_BYPASS: REASON` in the CLI.

```sh
grep -rnE "runWithRlsBypass\(|@RlsBypass\(|RLS_BYPASS:" apps/api/src
```

`apps/api/test/rls-inventory.spec.ts` fails when a reason in the code is missing
here, when a reason listed here is gone from the code, or when `app.bypass_rls`
is set anywhere else.

| Reason | Sites | Why it crosses tenants | Proved by |
| --- | --- | --- | --- |
| `AUTH_SIGN_IN` | `auth.service.ts` `login`, `loginWithOidc`, `verifyMfa`; `oidc.controller.ts` callback failure audit | No society is known before sign-in. Reads the user's memberships in every society and writes society-less audit rows | `rls.e2e-spec.ts` (password sign-in), `mfa` (MFA verify), `oidc` (OIDC sign-in). The callback-failure audit is not asserted |
| `AUTH_SESSION` | `jwt-auth.guard.ts` session check; `auth.service.ts` `refresh`, `changePassword`, `me`; `oidc.controller.ts` link and unlink | Validates the session and its active roles across societies. Lists the user's own memberships. Writes society-less account audit rows | `rls.e2e-spec.ts` (`/auth/me`), every authenticated e2e test (session check), `auth` (refresh, change password). OIDC link and unlink are not exercised end to end |
| `MEMBER_SOCIETIES` | `tenant-scope.ts` `activeMemberships` | Reads the caller's own active memberships to build the member-society scope | `rls.e2e-spec.ts` |
| `TENANT_RESOLVE` | `tenant-scope.ts` `ownerSocietyId` (flat, building, device, gate command); `visitor-passes.service.ts` `loadPassOr404`; `access.controller.ts` and `guard-gate-open.http.ts` (access-point lookups); `payments.service.ts` `scopeToInvoice` | The route names a row, not a society. Reads that one row (or its society id) to bind the request, and the caller then authorizes there. Inside an already-scoped request nothing is resolved | `rls.e2e-spec.ts` (passes, flats, Razorpay webhook), `access-flow`, `device-lifecycle`, `device-protocol` |
| `GUARD_GATE_OPEN_AUDIT` | `guard-gate-open.http.ts` `GuardGateOpenFilter` | Writes the audit row for an authenticated attempt that fails before authorization binds a society, attributed to the access point's society when it resolves. Unauthenticated and rate-limited attempts are logged, not audited | `device-protocol` |
| `PLATFORM_CREATE_SOCIETY` | `societies.service.ts` `createSociety` | Platform administrators create a society, its admin user and membership | `tenant-lifecycle` |
| `PLATFORM_SOCIETY_DIRECTORY` | `societies.service.ts` `listMine` (platform admins only) | Platform administrators list every society | `rls.e2e-spec.ts` |
| `PASSWORD_SET` | `auth.service.ts` `setPasswordWithToken` | A resident redeeming a password-set invite is not signed in and names no society. Reads the invite, updates the global user row and writes a society-less audit row | `password-set-invite` (unit test; not covered by the e2e suite) |
| `PLATFORM_MFA_RESET` | `auth.service.ts` `resetMfa` | A platform administrator resets another user's MFA | `mfa` |
| `PLATFORM_ADMIN_INVITE` | `platform-admin-invites.service.ts` `issue`, `accept` | Issues or redeems a platform-wide invite and writes its society-less audit row | `admin-workflows.e2e-spec.ts`, `rls.e2e-spec.ts` |
| `BOOTSTRAP_ADMIN` | `cli/bootstrap-admin.ts` | Creates the first platform administrator and its society-less audit row, outside Nest | `bootstrap-admin` (the CLI runs as the app role against a policy-protected `AuditLog`) |
| `MAINTENANCE_SWEEP` | `maintenance.service.ts` `sweep` | Expiry and retention run over every society | `rls.e2e-spec.ts`, `privacy` |
| `NOTIFICATION_OUTBOX_DRAIN` | `notifications.service.ts` `drain` | The outbox dispatcher delivers for every society | `rls.e2e-spec.ts` |
| `OUTBOX_METRICS` | `health.controller.ts` `readyz`; `main.ts` outbox-depth metric | Counts pending and failed notifications across societies. Counts only | `rls.e2e-spec.ts` (`readyz`). The `main.ts` metric runs only with `OBSERVABILITY_ENABLED` and is not asserted |
| `PRIVACY_EXPORT` | `privacy.service.ts` `export` (self-export) | A subject's data spans every society they belong to. An admin's offline export runs in that society instead | `rls.e2e-spec.ts`, `privacy` |
| `PRIVACY_ERASURE` | `privacy.service.ts` `getErasureStatus`, `requestErasure`, `reviewErasure` | Erasure removes the subject's rows in every society and checks platform-wide administrators | `rls.e2e-spec.ts`, `privacy` |
| `PRIVACY_PROFILE` | `privacy.service.ts` `correctProfile` | Updates the global user row and writes a society-less audit row | `privacy` (`PATCH /privacy/me/profile`) |
| `DEVICE_AUTH` | `device-auth.guard.ts`; `vendor/push-device.guard.ts`; `zkteco-adms.controller.ts` `authenticate` | Finds the device by its token or serial before its society is known, then binds that society | `rls.e2e-spec.ts` (bearer token, Hikvision push, ZKTeco handshake), `device-protocol`, `device-lifecycle` |
| `BIOMETRIC_TEMPLATE_PRELOAD` | `biometrics.service.ts` `onModuleInit` | Loads every society's consented templates into the in-process matcher at boot | `rls.e2e-spec.ts` |
| `PUBLIC_SOCIETY_DIRECTORY` | `registration.service.ts` `listPublicSocieties` | The public registration directory lists societies (id, name, slug, timezone) | `rls.e2e-spec.ts` |

These paths need no bypass:

- The public flat directory and public self-registration bind the society they
  name.
- The edge-sync, offline-sync and event endpoints (`device-api`) run in the
  authenticated device's society.
- MQTT ingest runs in the society named in the topic, and its device lookup
  also filters by that society.
- Payment webhooks bind the invoice's society through `TENANT_RESOLVE`.

## Adding a tenant table

1. Give the table a `societyId` (or `society_id`) column, or a required foreign
   key to a protected parent.
2. In the same migration, enable RLS and add the policy:

   ```sql
   ALTER TABLE "Thing" ENABLE ROW LEVEL SECURITY;
   CREATE POLICY tenant_isolation ON "Thing" FOR ALL
     USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
     WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());
   ```

   For a child table, use `EXISTS (SELECT 1 FROM "Parent" p WHERE p.id = "Thing"."parentId"
   AND p."societyId" = ...)` with the same two helpers, as the migration does.
3. Don't grant anything by hand. The app role's default privileges cover tables
   that the owner creates. Re-run the role script if the migration ran as a
   different role.
4. Add the table to `CASES` in `apps/api/test/e2e/rls.e2e-spec.ts`, and add a
   fixture row for both tenants in `seedTenant`. The coverage test fails until
   you do.
5. Make sure every code path that touches the table runs with a tenant: under a
   scope guard, `AuthzService`, `runWithSociety`, or an inventoried bypass.

A genuinely global table goes in `GLOBAL_TABLES` in the e2e suite and in
[Excluded tables](#excluded-tables), with the reason it cannot leak tenant data.

A new cross-tenant path should use `runWithRlsBypass('NEW_REASON', ...)` or
`@RlsBypass('NEW_REASON')`, and needs a row in the
[bypass inventory](#bypass-inventory). The inventory test enforces that row.

## Runbook

### Enable on an existing deployment

1. **Back up** PostgreSQL (`infrastructure/scripts/backup-postgres.sh`).
2. **Deploy this release unchanged.** `api_config` still has `DATABASE_URL` set
   to the owner and no `MIGRATION_DATABASE_URL`. The migration adds the
   policies, but the API still connects as the owner, so behaviour does not
   change. The API logs that RLS is not enforced.
3. **Create the app role.** Write its password to
   `infrastructure/docker/secrets/postgres_app_password` (one line, mode `600`)
   and run:

   ```sh
   APP_DB_PASSWORD_FILE=infrastructure/docker/secrets/postgres_app_password \
     sh infrastructure/scripts/setup-postgres-app-role.sh
   ```

4. **Switch the API.** In `api_config`, set `MIGRATION_DATABASE_URL` to the old
   owner URL and `DATABASE_URL` to the app role, for example
   `postgresql://societyos_app:<password>@postgres:5432/societyos?schema=public`.
   Percent-encode the password if needed.
5. **Recreate the API.** Run `docker compose -f docker-compose.prod.yml up -d
   --force-recreate api`, then check:
   - The log shows `RLS: enforced for database role "societyos_app"`.
   - `/api/v1/readyz` is healthy.
   - A sign-in and a society page work.
   - The logs show no `RLS: ... without tenant context` lines.

For a fresh deployment, start `postgres` first
(`docker compose -f docker-compose.prod.yml up -d postgres`), run step 3, write
`api_config` with both URLs, then start the stack. The role script works on an
empty database, and its default privileges cover the tables that the first
migration creates.

### Roll back

- **Stop enforcing (seconds, no data change).** Set `DATABASE_URL` back to the
  owner URL, then recreate the API. The policies stay in place but no longer
  apply, because the owner bypasses them. You can leave
  `MIGRATION_DATABASE_URL` set.
- **Remove the policies (rarely needed).** As the owner, run:

  ```sql
  DO $$ DECLARE t record; BEGIN
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND c.relrowsecurity LOOP
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t.relname);
      EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t.relname);
    END LOOP;
  END $$;
  DROP FUNCTION IF EXISTS societyos_rls_society(), societyos_rls_societies(), societyos_rls_bypass();
  ```

  Leave the `20261201100000_postgres_rls` row in `_prisma_migrations`. Deleting
  it would re-apply the migration on the next start.
- **Older images.** An image from before this release ignores
  `MIGRATION_DATABASE_URL` and migrates with `DATABASE_URL`. Point
  `DATABASE_URL` back at the owner before you roll the image back.

### Backups and restores

`pg_dump` includes policies, the helper functions and the grants to
`societyos_app`. Run the role script before a
[production restore](RUNBOOK.md#restore-a-logical-backup) into a fresh cluster
so `pg_restore` can apply the grants. The default scratch
restore skips ownership and grants and omits the app role. Backups and
production restores run as the owner with full access to the rows.

### Rotate the app role password

Write the new password to `postgres_app_password` and re-run the role script.
Update `DATABASE_URL` in `api_config` to match, then recreate the API. The role
script runs `ALTER ROLE ... PASSWORD`, and existing connections keep working
until the API restarts.

## Testing

- `apps/api/test/e2e/rls.e2e-spec.ts` runs as the app role. It writes A and B
  fixtures in every protected table as the owner, then checks:
  - Under A, B's rows cannot be read, updated or deleted.
  - Under A, a copy of a B row cannot be inserted, and the member-society scope
    cannot insert one either.
  - With no context, reads return nothing and writes fail.
  - Under B and under a bypass, B's rows are reachable (the positive controls).
  - The catalog has no table outside the allow-list without a policy.
  - A reused pooled connection keeps no tenant.
  - `PrismaService` sets the context for raw, model, batch and interactive
    queries.
  - The bypass and tenant-resolution paths behave as documented.
- The whole API e2e suite and the web Playwright suite run with `DATABASE_URL`
  set to the app role in CI (`.github/workflows/ci.yml`). Their fixtures use
  `createOwnerPrisma()` (`MIGRATION_DATABASE_URL`). Endpoints always run as the
  app role.
- `apps/api/test/rls-context.spec.ts` unit-tests the context and the Prisma
  wrapper. `apps/api/test/rls-inventory.spec.ts` keeps this inventory in step
  with the code.

## Limits

- **A setting, not a role, controls the bypass.** The app role can set
  `app.bypass_rls` itself. RLS therefore guards against queries that forget a
  tenant filter or carry the wrong one. It does not guard against SQL injection,
  which could set the variable. Every raw query in the code is
  parameterized (tagged templates or `$1` placeholders). Moving the bypass to a separate role would
  close the injection gap, at the cost of a second connection pool.
- **The owner is never filtered.** Migrations, the seed, backups and operator
  sessions see every row.
- **Context is read when a query is created.** A transaction that binds a tenant
  inside its own callback keeps the settings it started with. Bind the tenant
  before you open the transaction.
