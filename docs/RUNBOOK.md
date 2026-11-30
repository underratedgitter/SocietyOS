# Operations runbook

On-call procedures for the single-host pilot deployment. Commands assume the
repository root on the host and the production compose file:

```bash
alias sos='docker compose -f docker-compose.prod.yml'
```

Keep the [Compose secret files](DEPLOYMENT.md#1-configure-secrets) and generated
broker credentials in the secret manager;
never paste their values into an incident channel.

## First five minutes

1. Confirm the symptom scope: all users, one society, one gate, or one device.
2. Check container health and readiness:

   ```bash
   sos ps
   curl -fsS http://localhost/healthz
   curl -fsS http://localhost/api/v1/readyz | jq
   sos logs --since=15m api web nginx
   ```

3. Read the `components` object in `readyz`:
   - `database: down` → API returns `503`; all writes fail. Go to
     [PostgreSQL unavailable](#postgresql-unavailable).
   - `redis: degraded` → authentication limits fail closed. Gate verification
     continues with per-process limits.
   - `mqtt: degraded` → guard and kiosk verification still work. A guard's
     **Open gate** action and native device actuation return
     `CONTROLLER_UNAVAILABLE`. Guards with an allowed decision can use the
     site's manual opening procedure. Offline-enabled edge readers apply local
     policy when their next snapshot reports MQTT down.
4. Correlate a failing request by `x-request-id` from the browser response with
   the API log line and the `requestId` in the error envelope.
5. Record the timeline in the incident ticket. Do not restart containers before
   capturing logs if the failure may be data-related.

The API returns errors as `{ code, message, requestId, details? }`. Use `code`
for decisions; `message` is safe to show to users.

## Service is down

```bash
sos ps
sos up -d
sos logs --tail=200 api
```

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `api` restarting, log says `Invalid configuration: ...` | Missing, unreadable or invalid `infrastructure/docker/secrets/api_config` | Check file ownership (`10001:10001`), mode (`600`) and the named setting, then run `sos up -d --force-recreate api` |
| `api` restarting, `P1001`/`P1000` | PostgreSQL not ready or wrong `DATABASE_URL` | Check `sos logs postgres`; verify credentials |
| `api` restarts after a deploy | Failed migration | Read the migration error; restore the pre-deploy dump if irreversible |
| `nginx` unhealthy | API or web unhealthy | `sos ps`; Nginx depends on both being healthy |
| `web` unhealthy | Build/runtime error or `API_INTERNAL_URL` wrong | `sos logs web`; confirm `http://api:4000` |

Startup is intentionally strict: the API refuses to run in production with
placeholder secrets or an `http://` `WEB_URL`.

## PostgreSQL unavailable

1. Check the container and disk:

   ```bash
   sos ps postgres
   sos logs --tail=100 postgres
   df -h /var/lib/docker
   ```

2. If the volume is full, free space and restart. Do not delete
   `postgres_data`.
3. If the database is corrupted, restore the most recent verified dump:

   ```bash
   CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh backups/societyos-<stamp>.dump
   ```

4. After recovery, run `curl -fsS http://localhost/api/v1/readyz`, sign in, and
   check the access log shows new events. Audit gaps are expected between the
   last backup and the incident; note the window in the ticket.

Data loss boundary: passes, access events, audit logs and sessions created after
the dump are lost. Redis contents are expendable.

### Record entries after an outage

During an outage, use the site's approved manual process to record entries on
paper. Capture the time of each entry and assign it a unique paper-log
reference. Keep names, pass codes, and other personal information out of that
reference. After recovery, open **Record outage entry** in the Guard Console and enter
the actual local time and paper-log reference. Correct the workstation time
zone first if it differs from the site's time zone. Society administrators and guards can also
use `POST /api/v1/societies/<societyId>/access-events/backfill` with an
offset-qualified `occurredAt`, the `logReference`, and a UUID `requestId` reused
for retries.

Entries more than two minutes in the future and entries older than
`ACCESS_BACKFILL_WINDOW_HOURS` (72 hours by default) are rejected. An entry up to
two minutes ahead, which workstation clock skew can cause, is recorded at the
server time. Verify the backfilled row in **Entry log** and its
`ACCESS_EVENT_BACKFILLED` audit entry. The record includes the operator, actual
entry time, and import time. Backfill only paper entries missing from the
ledger. The operation leaves gates and pass counts untouched.

## Gate does not open

Work from the outside in:

1. **Did the API authorize the credential?** Guard console → *Entry log* shows
   the decision and `reasonCode`. Denials are expected for expired, revoked,
   exhausted or wrong-gate passes.
2. **Did the guard press Open gate?** Verification in the guard console (and
   in kiosk mode, which uses the same endpoint) only records the decision and
   never opens the gate; only a guard sees the Open gate button, in the
   console and on the kiosk, and administrators do not. The same guard can issue
   one command at the verified gate within 60 seconds by default. Check the
   `GUARD_GATE_OPEN` audit action for the attempt outcome and the command ID if
   one was issued. Unauthenticated and rate-limited attempts are written to the
   API log, not the audit trail. The API limits attempts to 20 per minute per
   signed-in user or per IP for unauthenticated requests. A `503
   CONTROLLER_UNAVAILABLE` happens before any command is created and can be
   retried; a `502 GATE_COMMAND_DISPATCH_FAILED` means delivery is uncertain,
   so the gate must be opened manually.
3. **Is the controller online?** Guard actuation needs an active native
   controller assigned to that gate, a command signing credential, a heartbeat
   in the last two minutes and a connected broker. If the console reports that
   the controller is unavailable, follow the site's manual opening procedure.
4. **Is the broker up?**

   ```bash
   sos ps mosquitto
   sos logs --tail=100 mosquitto
   curl -fsS http://localhost/api/v1/readyz | jq '.components.mqtt'
   ```

5. Guard console → *Gate commands* (or admin *Gates & devices*) shows `ISSUED`,
   `ACKNOWLEDGED`, `EXECUTED`, `FAILED` or `EXPIRED`. Issuing a command uses the
   verification's open opportunity even if MQTT delivery later fails. Visitor
   pass uses are counted at authorization. Check the current command status and
   confirm physical gate position at the site.
6. If commands remain `ISSUED`, check the device firmware, its broker
   credentials and the topic ACL. With the shared device identity, confirm the
   controller uses `societyos-device`.

Never hand-open a gate by publishing an MQTT message. Commands must carry the
per-device HMAC signature and are validated against the command row.

## Broker outage or credential mismatch

The API reconnects every 3 seconds. Mosquitto refuses connections when the
password file or ACL is missing, unreadable or out of sync with
`MQTT_USERNAME`/`MQTT_PASSWORD`.

If HTTPS stays up, check the edge health log for `edgeState: OFFLINE`, and verify
that the reader follows the configured local policy and replay continues. Check
for `ONLINE` after broker recovery and pending replay. Inspect Security Alerts for
`EDGE_LOCAL_AUDIT_ERROR`, `EDGE_LOCAL_OUTPUT_ERROR`, `EDGE_CLOCK_ERROR` and
`EDGE_OFFLINE_EVENTS_REJECTED`. Check the controller logs and retained journal
events for details. The API throttles warnings to one per controller and fault
type per hour. See [Edge offline gate control](EDGE_OFFLINE.md).

```bash
sos logs mosquitto | grep -i 'denied\|not authorised\|error'
```

To rotate broker credentials:

1. Use `mosquitto_passwd` without `-c` to update only the affected username in
   the existing password file. Preserve the ACL, uid 1883 and mode 600. The
   bootstrap script is for first-time setup.
2. If rotating `societyos-api`, update `MQTT_PASSWORD` in
   `infrastructure/docker/secrets/api_config` and the `-P` line in
   `infrastructure/docker/secrets/mqtt_health_options`. Preserve their
   permissions. If rotating a controller, update only that device.
3. Restart the affected services:

   ```bash
   sos up -d --force-recreate mosquitto api
   ```

4. Confirm the API and affected controller reconnect. Rotate the device's HTTP
   token separately if it was also compromised.

The bundled broker is plaintext inside the compose network. Devices on an
untrusted network must reach it through a TLS terminator or a certificate-enabled
listener; otherwise an attacker on that network can replay broker credentials.

## Device lost, stolen or suspected compromised

Rotate the API credential and disable the device. Both actions are audited.

- **Admin console** → *Gates & devices* → device row → **Rotate**, then
  **Disable**.
- **API**, if the console is unavailable:

  ```bash
  curl -X POST https://ops.example.com/api/v1/devices/<deviceId>/rotate-credential \
    -H 'Content-Type: application/json' -b cookies.txt
  curl -X POST https://ops.example.com/api/v1/devices/<deviceId>/disable \
    -H 'Content-Type: application/json' -b cookies.txt
  ```

Rotation revokes the previous token and command secret immediately and expires
pending commands. Disabling prevents device authentication and expires pending
commands; re-enabling is an explicit admin action.

After rotating, update the controller before re-enabling. If the controller
cannot be recovered, remove it from service and provision a replacement with a
new `deviceUid`.

Also check the broker ACL if the device used the shared `societyos-device`
identity: a stolen device password is valid for every controller. Rotate the
device broker password and update all remaining controllers, or move to
per-device broker identities (recommended before a wider rollout).

## Visitor credential exposed

1. Identify the pass in the resident or admin console (visitor name, flat,
   window).
2. Revoke it. Residents can revoke their own passes; admins can revoke any pass
   in the society. Revocation is immediate and recorded in the audit log.
3. If the PIN was shared broadly, review access events for that pass and the
   gate for unexpected entries.
4. Never reissue the same PIN. A new pass gets a fresh random credential.

Rate limits (per device, per credential and per guard) and security alerts for
repeated failures are the detection layer. If alerts are missing for an
incident, check that `RATE_LIMIT_ENABLED` is not disabled and that Redis is
reachable.

## Stuck or flapping gate

- Use the guard console *Gate commands* view to see the last command result.
- A command stuck in `ISSUED` past `expiresAt` is marked `EXPIRED` by the
  maintenance sweep within 15 seconds.
- `FAILED` acknowledgements include the device-reported state; inspect
  `gateStateAtExec` and the device health log.
- If the physical barrier is stuck open, dispatch staff and power-cycle the
  controller according to its hardware manual. Do not disable the device while
  the gate is physically open unless staff are present.
- If the controller reports `FAULT`, disable it to stop accepting credentials at
  that gate and route visitors to another access point.

### Edge hardware hold or obstruction

- Check the edge connector log for hardware input communication loss, fire hold
  acknowledgment failure, and relay close errors. Match the logged point to
  the installed wiring and confirm physical gate position on site.
- Fire input loss can assert a durable hold. After site staff confirm it is
  safe to reset, restore communications and confirm the fire contact is
  normal. Use the authenticated local reset. A 503 can indicate a fire input
  that is still unsafe to reset or an obstruction that is deferring relay
  release. Keep the physical interlocks in service and confirm the result at
  the gate. [Edge local reset and input settings](EDGE_OFFLINE.md#built-in-hardware-adapters)

## Redis outage

Redis backs rate limiting. Production startup requires a successful Redis
connection. If an established connection fails, the API retries it.
Authentication requests fail closed during the outage, while gate verification
uses per-process limits.

- Expect weaker cross-replica gate limits if you run more than one API instance.
- Do not restart the API just for Redis. Restart Redis when convenient:

  ```bash
  sos restart redis
  ```

- Redis data is disposable; `redis_data` can be recreated if corrupted.
- `redis: degraded` with `NOAUTH`/`WRONGPASS` in `sos logs api` means the password
  in `api_config`'s `REDIS_URL` differs from `infrastructure/docker/redis/password`.
  To rotate, write a new password to the file, update `REDIS_URL` to match, then
  `sos up -d --force-recreate redis api`.

## Administrator two-step verification

Platform administrators and users with an active society administrator role
must complete two-step verification. Existing privileged sessions require a
fresh sign-in after the migration, as do sessions promoted to an admin role.

1. Sign in on the website. At first sign-in, scan the QR code in a TOTP
   authenticator or enter the setup key manually. The authenticator uses SHA-1,
   six digits and a 30-second period.
2. Enter the current code. Save the ten one-time recovery codes in a password
   manager before continuing. The setup screen is their only display.
3. If prompted, change your temporary password before opening the admin
   console. On later sign-ins, use a new authenticator code or one unused
   recovery code. Keep the server and authenticator clocks synchronized.

The setup or verification challenge expires after five minutes. Redis enforces
verification limits in production: 20 attempts per IP and 5 per account every
15 minutes, and 20 per account in a 24-hour window that starts at the first
attempt. Successful attempts do not count. An account that hits the daily cap
is locked out of verification until that window expires. Repeated `MFA_VERIFY_FAILED` audit entries for one account
mean its password is likely known to someone else: rotate it and investigate.
If a code was already accepted, wait for the next one. Complete administrator sign-in on the website when using a mobile
device.

### Review resident registrations

In the Society Admin Console, open **Residents** and review **Pending resident
registrations**. Check the applicant and requested flat before approving.
Approval activates their resident account and links the requested flat. For an
older request showing **No flat on file**, approve after verifying the resident,
then assign their flat from the resident directory. Rejection requires a reason
and disables the pending membership. The API audits both decisions and queues a
notice through configured SMS or the notification webhook for email delivery.

### Invite a platform administrator

1. Sign in as an enrolled platform administrator. In the Platform Console,
   open **Invite platform admin** and enter the new administrator's name, unused
   email address, and a fresh code from your authenticator app.
2. Share the link privately with the intended recipient. It expires after
   24 hours and can be used once. Issuing a new invite for the same address
   invalidates the earlier link. Use a new authenticator code for each invite.
3. The recipient opens the link, chooses a password, then signs in to enroll
   app TOTP. Platform privileges become available after enrollment. Have them
   store their one-time recovery codes securely.
4. Verify the `PLATFORM_ADMIN_INVITE_CREATED` and
   `PLATFORM_ADMIN_INVITE_ACCEPTED` audit events.

### Reset an administrator's MFA

1. Verify the account holder's identity using your established support process.
   If they still have a recovery code, they can sign in with it.
2. Have a second platform administrator sign in with MFA and send
   `POST /api/v1/auth/mfa/reset/<target-user-uuid>` using their authenticated
   session. Run this in the browser console on the signed-in SocietyOS site
   and replace the placeholder with the verified UUID.

   ```js
   await fetch('/api/v1/auth/mfa/reset/<target-user-uuid>', { method: 'POST' })
     .then((response) => response.status)
   ```

3. Confirm HTTP 200 and an `MFA_ADMIN_RESET` audit entry with the acting
   administrator and target user. Reset revokes active sessions, pending
   challenges and all previous recovery codes for that user.
4. Ask the account holder to sign in again and enroll a new authenticator.

Self-reset is blocked. A sole platform administrator who loses both the
authenticator and all recovery codes needs an incident escalation. The
bootstrap command is first-admin-only. Keep recovery codes accessible to their
owner. If the deployment has additional platform administrators, keep their
MFA enrollment and recovery codes current.

TOTP keys use the application's AES-256-GCM encryption key
(`DEVICE_SECRET_ENC_KEY`, or the configured credential key fallback).
Preserve that key with database backups. Recovery codes are stored as hashes
and can still be used if the authenticator encryption key is lost. Audit events
also record enrollment, failed code verification and recovery-code use without
including the code or key.

## Restore and disaster recovery

1. Provision the host and check out the same revision.
2. Restore `api_config`, `postgres_password` and `mqtt_health_options` to
   `infrastructure/docker/secrets/`. Restore `infrastructure/docker/redis/password`
   and Mosquitto's `passwd` and `acl` from the same backup. Apply the
   [deployment permissions](DEPLOYMENT.md#1-configure-secrets) and restore any
   custom `POSTGRES_USER` and `POSTGRES_DB` settings for Compose. If the backup
   predates Docker secrets, follow the [configuration migration steps](DEPLOYMENT.md#migrate-an-existing-envproduction-deployment).
3. Start PostgreSQL and wait until it is healthy. Set `DUMP` to the verified
   archive. The restore script restarts the application services and their
   dependencies after the database transaction commits. Start the proxy last.

   ```bash
   sos up -d --wait postgres
   CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh "$DUMP"
   sos up -d --wait
   ```

   If the database transaction fails, it rolls back and leaves `api` and
   `web` stopped.
4. Verify `/healthz`, `/api/v1/readyz`, sign-in, one pass issuance and one
   guard verification.
5. Reissue device credentials if `DEVICE_SECRET_ENC_KEY` was lost; stored device
   command secrets cannot be decrypted without it.

Recovery targets for the pilot: RPO 24 hours (nightly dump), RTO 2 hours.

## Routine checks

Daily:

- `sos ps` shows all services healthy.
- `/api/v1/readyz` returns `200` and no component `down`.
- Nightly backup exists and `pg_restore --list` reads it.
- No unresolved `CRITICAL` security alerts in the admin console.

Weekly:

- Rehearse a restore into a scratch database.
- Review audit log for unexpected role changes, device provisioning or
  credential rotation.
- Check disk usage for `postgres_data`, Docker images and backups.

Monthly:

- Rotate broker passwords and the notification webhook secret.
- Review admin and guard accounts; disable leavers.
- Apply host and image security updates in a maintenance window.

## Escalation evidence to capture

- Incident start/end in UTC and affected societies, gates and devices.
- `x-request-id` values for failing requests.
- `sos ps` output and relevant `sos logs --since=...` excerpts.
- `readyz` output, and query results for the affected `AccessEvent`,
  `GateCommand`, `AuditLog` and `SecurityAlert` rows.
- Whether any credential, device token or broker password may have leaked, and
  which rotations were performed.
