# SocietyOS Personal Data Inventory (DPDP Act 2023 Engineering Reference)

> **Engineering reference only — not legal advice.** Open questions requiring legal counsel review are listed at the end of this document.

This document maps every model in [`apps/api/prisma/schema.prisma`](../apps/api/prisma/schema.prisma) to the individuals it identifies, the processing purpose, configured retention rules, and erasure/anonymization behaviour.

## Retention & Cooling-Off Configuration (Environment Variables)

| Env Variable | Default | Validated Range | Purpose |
| --- | --- | --- | --- |
| `VISITOR_RETENTION_DAYS` | `180` | `1..36500` | Days after pass expiry/revocation before `Visitor` PII is anonymized and expired `VisitorPass` rows are purged. |
| `CREDENTIAL_RETENTION_DAYS` | `30` | `>= 1` | Days after pass expiry, exhaustion, or revocation before `VisitorPassCredential` hashes are deleted. |
| `EVENT_RETENTION_DAYS` | `365` | `1..36500` | Days before `DeviceEvent` payloads are anonymized and `AccessEvent` rows are rolled up into `AccessEventDailyTotal` and purged (along with `BiometricEventReceipt`). |
| `EXPIRED_SESSION_RETENTION_DAYS` | `7` | `0..36500` | Days after session expiry or revocation before `Session` rows are purged. |
| `EXPIRED_IDEMPOTENCY_RETENTION_DAYS` | `0` | `0..36500` | Days after `IdempotencyRecord.expiresAt` before cached response rows are purged. |
| `DEVICE_HEALTH_RETENTION_DAYS` | `30` | `0..36500` | Days before `DeviceHealthLog` heartbeat rows are deleted. `0` keeps them forever. |
| `NOTIFICATION_RETENTION_DAYS` | `90` | `0..36500` | Days before `Notification` rows that are `SENT` or `FAILED` are deleted. `PENDING` rows are never purged. `0` keeps them forever. |
| `GATE_COMMAND_RETENTION_DAYS` | `180` | `0..36500` | Days (from `issuedAt`) before finished `GateCommand` rows are deleted; `ISSUED` and `ACKNOWLEDGED` rows are never purged. `0` keeps them forever. |
| `SECURITY_ALERT_RETENTION_DAYS` | `365` | `0..36500` | Days before `SecurityAlert` rows are deleted, resolved or not. `0` keeps them forever. |
| `AUDIT_LOG_RETENTION_DAYS` | `365` | `0..36500` | Days before `AuditLog` rows are deleted. `0` keeps them forever; set it if counsel requires a longer or unlimited audit trail. |
| `RETENTION_DELETE_BATCH_SIZE` | `1000` | `100..10000` | Rows per `DELETE` for the five age-based purges above. Each 15-second sweep runs at most 10 batches per table, so a large backlog drains gradually instead of in one statement. |
| `ERASURE_COOLING_OFF_DAYS` | `7` | `0..36500` | Cooling-off period after a `User` submits an `ErasureRequest` before an admin can execute it. |

The five age-based purges run in the maintenance sweep under the `MAINTENANCE_SWEEP` row-level-security bypass ([RLS](RLS.md#bypass-inventory)). Each deletes by an indexed timestamp in `LIMIT`ed batches (`FOR UPDATE SKIP LOCKED`, so replicas can share the work), and one table failing does not stop the others. Indexes are created `CONCURRENTLY` by their own migrations; see [Upgrades](DEPLOYMENT.md#6-upgrades-and-rollback).

---

## Models Holding Personal Data

| Prisma Model | Who It Identifies | Personal / Sensitive Fields | Processing Purpose | Retention Need | Erasure / Retention Behaviour |
| --- | --- | --- | --- | --- | --- |
| `User` | Residents, guards, society admins, platform admins | `id`, `name`, `email`, `phone`, `passwordHash`, `mfaSecret`, `mfaRecoveryHashes`, `mfaEnrollmentId`, `mfaLastStep` | Account identity, authentication, MFA, society access | Active account lifecycle | Hard-deleted on executed `ErasureRequest` (after cooling-off & admin approval). Secrets/hashes are never exported. |
| `Session` | Authenticated users | `userId`, `refreshTokenHash`, `userAgent`, `mfaEnrollmentId` | Session management, refresh rotation, immediate revocation | `EXPIRED_SESSION_RETENTION_DAYS` (default `7` days after expiry/revocation) | Deleted immediately on erasure (cascades from `User`, revoking all tokens at once); purged by retention sweep after cutoff. |
| `SocietyMembership` | Residents, guards, society admins | `societyId`, `userId`, `role`, `status` | Tenant-scoped authorization and membership status | Active membership / account lifecycle | Deleted on user erasure (cascade). |
| `ResidentFlatMembership` | Residents | `flatId`, `userId`, `relationship`, `endedAt` | Maps residents to flats (`OWNER`, `TENANT`, `FAMILY`) for pass & poll eligibility | Occupancy history until account erasure | Deleted on user erasure (cascade); ending all flats in a society triggers immediate biometric removal. |
| `Visitor` | Guests, relatives, delivery/cab/maintenance visitors | `id`, `societyId`, `name` (may encode vehicle/relation), `phone`, `category` | Visitor directory and gate pass issuance | `VISITOR_RETENTION_DAYS` (default `180` days after last pass expiry) | Retention job anonymizes `name = 'ANONYMIZED_VISITOR'`, `phone = null` when no pass exists within window. Erasure anonymizes (`name = '[Erased]'`, `phone = null`) visitors exclusively hosted by the erased user. |
| `VisitorPass` | Host resident and linked visitor | `hostUserId`, `visitorId`, `revokedBy`, `category`, `validFrom`, `validUntil` | Time-bounded gate access pass lifecycle | `VISITOR_RETENTION_DAYS` (default `180` days after expiry/revocation) | Erasure deletes unused pending/draft/active passes (`usedCount = 0`), revokes used active passes, and sets `hostUserId = null`, `revokedBy = null`. Retention job unlinks `AccessEvent.passId`, deletes `VisitorPassUse`, and deletes passes past cutoff. |
| `VisitorPassCredential` | Visitors / host passes | `credentialHash`, `keyId` (HMAC-SHA256 of PIN/QR) | Gate verification without storing plaintext PINs/QRs | `CREDENTIAL_RETENTION_DAYS` (default `30` days after pass end) | Deleted immediately for all passes of an erased user; purged by retention job after 30 days. Never exported. |
| `VisitorApproval` | Approving resident/admin | `decidedById`, `decision`, `reason` | Audit of visitor pass approval/rejection | Tied to parent `VisitorPass` (`VISITOR_RETENTION_DAYS`) | Erasure sets `decidedById = null`, `reason = null`. Cascade-deleted when parent `VisitorPass` is purged. |
| `VisitorPassUse` | Visitors/hosts via pass redemption | `passId`, `redemptionId`, `deviceId`, `accessPointId`, `usedAt` | Single/multi-use enforcement and replay prevention | Tied to parent `VisitorPass` (`VISITOR_RETENTION_DAYS`) | Deleted when parent `VisitorPass` is purged past `VISITOR_RETENTION_DAYS`. |
| `BiometricTemplate` | Consented residents | `userId`, `societyId`, `type`, `templateHash`, `encryptedTemplate` (AES-256-GCM), `algorithm`, `consentGivenAt`, `lawfulBasis`, `consentText`, `enrolledBy` | Gate biometric verification under DPDP Section 6 explicit consent (`BiometricsService`) | Active membership + unwithdrawn consent only | Deleted immediately on consent withdrawal, end of society residence, or user erasure; `enrolledBy` set to `null` when enrolling admin is erased. Hashes/ciphertext never exported. |
| `BiometricIdentity` | Consented residents using vendor readers | `societyId`, `userId`, `deviceUserId`, `revokedAt` | Maps a resident to a numeric/alphanumeric user ID on ZKTeco/Hikvision/Dahua/Suprema/Matrix terminals | Active membership + unwithdrawn consent only | Deleted immediately on consent withdrawal, flat removal, or erasure, with `deviceUserId` moved to `RetiredBiometricIdentity` and `DELETE_USER` queued to terminals. |
| `RetiredBiometricIdentity` | None (person link deleted) | `societyId`, `deviceUserId` (terminal-local ID only) | Prevents re-allocating a retired terminal ID to another person while an offline reader may still hold a template | Permanent non-reissue reservation per society | Holds no person link (`userId` removed); checked by `BiometricIdentityService` to forbid reuse. |
| `BiometricEventReceipt` | Residents indirectly via `deviceUserId` / `accessEventId` | `deviceId`, `dedupeKey`, `accessEventId`, `createdAt` | Idempotent deduplication of vendor terminal punch replays | `EVENT_RETENTION_DAYS` (default `365` days) | Purged by retention sweep after `EVENT_RETENTION_DAYS`. |
| `DeviceSyncCommand` | Residents temporarily during sync | `deviceId`, `kind`, `payload` (may carry `deviceUserId` and truncated display name `<= 24` chars) | Queues `UPSERT_USER` / `DELETE_USER` / `OPEN_DOOR` commands to vendor terminals | Operational queue | On biometric removal/erasure, pending/sent commands for that `deviceUserId` are deleted and `DELETE_USER` (no name) is queued. |
| `DeviceEvent` | Residents/actors if present in `payload` | `deviceId`, `accessPointId`, `type`, `payload`, `anonymizedAt`, `occurredAt` | Controller telemetry, tamper, sensor, and command acks | `EVENT_RETENTION_DAYS` (default `365` days) | Erasure scrubs `payload = {}` and sets `anonymizedAt` for events matching the user. Retention sweep anonymizes all events older than `EVENT_RETENTION_DAYS`. |
| `AccessEvent` | Residents, visitors, guards (who opened/tried a gate) | `societyId`, `accessPointId`, `deviceId`, `passId`, `decision`, `reasonCode`, `requestId`, `meta` (`userId`, `userName`, `actorUserId`, `flatNumber`, `deviceUserId`) | Physical perimeter security audit trail | `EVENT_RETENTION_DAYS` (default `365` days); aggregate counts kept in `AccessEventDailyTotal` | Erasure preserves the event record for security integrity but sets `passId = null`, `requestId = null`, `meta = { "subject": "[Erased]" }`. Retention sweep aggregates daily totals into `AccessEventDailyTotal` and deletes rows older than `EVENT_RETENTION_DAYS`. |
| `AuditLog` | Any authenticated actor or target user | `societyId`, `actorUserId`, `actorRole`, `action`, `entityType`, `entityId`, `meta` | Tamper-evident security & administrative accountability | Retained in anonymized form for `AUDIT_LOG_RETENTION_DAYS` (default `365` days; `0` keeps forever) | Erasure preserves the audit row while setting `actorUserId = null`, tombstoning `entityId = '[Erased]'` where it references the user, and replacing `meta` with `{ "subject": "[Erased]" }`. |
| `SecurityAlert` | Guards, residents, or devices in `detail` | `societyId`, `severity`, `type`, `detail` | Security incident alerting (e.g., stale biometric terminal user, unsettled payment) | `SECURITY_ALERT_RETENTION_DAYS` (default `365` days; `0` keeps forever) | Erasure replaces `detail` with `{ "subject": "[Erased]" }` for alerts referencing the user or their `deviceUserId`. |
| `Notification` | Residents, visitors | `userId`, `channel`, `template`, `payload` (recipient email/phone, pass metadata), `lastError` | Transactional delivery outbox (push/SMS/email/WhatsApp) | Active delivery; PIN/`passUrl` scrubbed after `24` hours; sent/failed rows deleted after `NOTIFICATION_RETENTION_DAYS` (default `90`) | Deleted on user erasure (matching `userId`, `email`, `phone`, or hosted `passId`). Maintenance scrubs `pin` and `passUrl` after 24 hours. `payload` omitted from export. |
| `IdempotencyRecord` | API callers | `key` (includes `userId`), `endpoint`, `responseBody` (may include issued pass metadata), `expiresAt` | Safe request retries without duplicate side effects | `EXPIRED_IDEMPOTENCY_RETENTION_DAYS` (default `0` days past `expiresAt`) | Deleted on user erasure (matching `userId` key segment or hosted `passId`); purged by retention sweep past `expiresAt`. |
| `Announcement` | Authoring admin/staff | `societyId`, `authorId`, `title`, `content`, `category` | Society circulars and emergency notices | Society lifetime | Kept when the author is erased; `authorId` is set to NULL so the notice stays visible. |
| `MaintenanceTicket` | Reporting resident & assigned staff | `societyId`, `flatId`, `createdById`, `title`, `description`, `assignedStaff` | Helpdesk repair and service requests | Society lifetime | Kept when the author is erased; `authorId` is set to NULL so the notice stays visible. |
| `AmenityBooking` | Booking resident | `societyId`, `flatId`, `bookedById`, `amenityName`, `slotStart`, `slotEnd` | Clubhouse/facility reservations | Account lifecycle | Deleted when booker `User` is deleted (cascade). |
| `MaintenanceInvoice` | Paying resident | `societyId`, `flatId`, `paidById`, `paymentReference`, `gatewayOrderId`, `gatewayPaymentId`, `description` | Society dues billing and payment reconciliation | Financial/accounting retention (kept anonymized) | Erasure keeps invoice amounts/dates/status for society accounting and sets `paidById = null`, `description = null`, `paymentReference = '[Erased]'`, `gatewayOrderId = null`, `gatewayPaymentId = null`. |
| `SocietyExpense` | Occasionally an individual vendor/payee | `societyId`, `category`, `amountMinor`, `expenseDate`, `vendor`, `notes`, `receiptReference` | Society expense ledger | Financial/accounting retention (kept anonymized) | Erasure redacts `vendor = '[Erased]'` when matching the user's name/email/phone and clears `notes` and `receiptReference` for expenses attributable to the user. |
| `PollVote` | Voting resident | `pollId`, `userId`, `choices` | Community poll ballots (one vote per resident enforced by partial unique index `WHERE user_id IS NOT NULL`) | Open/scheduled polls: active vote; Closed polls: anonymized tally | On erasure: ballots on `OPEN` or `SCHEDULED` polls are deleted; ballots on `CLOSED` polls keep `choices` with `userId = null` so published results stay intact. |
| `PushDeviceToken` | Mobile/web push subscribers | `userId`, `token`, `platform`, `deviceName`, `endpoint`, `p256dh`, `auth` | Push notifications for visitor arrival & alerts | Active device registration | Hard-deleted on user erasure (cascade). Push secrets (`token`, `endpoint`, `p256dh`, `auth`) never exported. |
| `OidcIdentity` | Users who linked a single sign-on provider | `userId`, `issuer`, `subject`, `email` | Sign in through the configured OIDC provider | While linked | Hard-deleted on unlink or user erasure (cascade). Included in the user's own export. |
| `PrivacyAcknowledgement` | Registering residents | `userId`, `societyId`, `version`, `acceptedAt` | Proof of privacy notice acknowledgement at sign-up | Account lifecycle | Exported under consents; deleted on user erasure (cascade). |
| `BiometricConsent` | Residents enrolling biometrics | `societyId`, `userId`, `version`, `grantedAt`, `withdrawnAt` | Proof of DPDP Section 6 explicit consent and withdrawal timestamp | Account lifecycle | Exported under consents; withdrawal sets `withdrawnAt` and deletes templates/identities; deleted on user erasure (cascade). |
| `ErasureRequest` | Users requesting account deletion | `id`, `userId` (nullable), `societyId`, `requestedAt`, `eligibleAt`, `approvedAt`, `completedAt` | Tracks cooling-off, admin approval, and idempotent execution | Request lifecycle (`completedAt` kept as non-PII receipt with `userId = null`) | On completion, `User` deletion sets `userId = null` while preserving `id` and timestamps as an idempotency receipt. |

---

## Structural / Aggregate Models (No Direct Personal Data)

| Prisma Model | Purpose | Notes |
| --- | --- | --- |
| `Society` | Tenant metadata (`name`, `slug`, `timezone`, `settings`) | Organizational entity, not an individual's personal data. |
| `Building` | Building/wing names within a society | Structural hierarchy. |
| `Flat` | Flat/unit numbers within a building | Structural unit; linked to people only via `ResidentFlatMembership`. |
| `VisitorPassAccessPoint` | Maps a `VisitorPass` to allowed `AccessPoint`s | Join table (cascade-deleted with `VisitorPass`). |
| `AccessPoint` | Physical gates/doors (`name`, `type`, `location`) | Hardware configuration. |
| `Device` | Gate controllers / biometric readers (`deviceUid`, `protocol`, `pushAllowedIps`) | Infrastructure configuration. |
| `DeviceCredential` | Hashed device bearer token and encrypted MQTT command secret | Device-only secret; never exported to users. |
| `DeviceAccessPoint` | Maps a `Device` to `AccessPoint`s | Join table. |
| `GateCommand` | Signed `OPEN`/`CLOSE`/`STOP` commands sent to gate controllers | Hardware actuation log (`nonce`, timestamps, `gateStateAtExec`). Deleted after `GATE_COMMAND_RETENTION_DAYS` (default `180`). |
| `DeviceHealthLog` | Online status, uptime, RSSI telemetry | Hardware diagnostics. Deleted after `DEVICE_HEALTH_RETENTION_DAYS` (default `30`). |
| `Poll` | Poll question, options, audience, and open/close timestamps | Structural poll definition. |
| `AccessEventDailyTotal` | Daily aggregate count by `(societyId, day, decision)` | Non-identifying aggregate retained when raw `AccessEvent` rows age past `EVENT_RETENTION_DAYS`. |

---

## Existing DPDP Engineering Baseline & Gaps Closed

- `apps/api/src/devices/biometrics.service.ts` and `apps/api/test/biometrics-dpdp.spec.ts` established SHA-256 template hashing / AES-256-GCM encrypted storage, synthetic template rejection, tenant-isolated verification, and `anonymizeExpiredVisitorData`.
- This implementation closes the remaining software gaps:
  1. Explicit `BiometricConsent` & `PrivacyAcknowledgement` persistence and enforcement at registration, enrollment, terminal ID assignment, and verification.
  2. Authenticated personal data JSON export (`POST /api/v1/privacy/me/export` and society-admin resident export `POST /api/v1/privacy/societies/:societyId/residents/:userId/export`), excluding secrets, hashes, and other people's data.
  3. Profile self-correction (`PATCH /api/v1/privacy/me/profile`).
  4. Cooling-off + admin-approved atomic/idempotent erasure (`POST /api/v1/privacy/me/erasure`, approve/execute endpoints), with `PollVote` anonymization on closed polls, tombstoning for security/financial tables, terminal ID retirement (`RetiredBiometricIdentity`), and last-platform-admin protection.
  5. Configurable retention sweeps in `MaintenanceService` across visitors/passes, device/access events, sessions, idempotency records, and stale/withdrawn biometrics.

## Open Questions for Legal Counsel

1. **Data Fiduciary vs. Data Processor allocation:** Whether each Residential Society (RWA / Cooperative Housing Society) is the sole **Data Fiduciary** and the Platform Operator is its **Data Processor** (Section 2(i)/(k), DPDP Act 2023), or whether the Platform Operator acts as an independent/joint Data Fiduciary for cross-society `User` accounts, `Session` logs, and platform-wide security telemetry.
2. **Statutory retention overrides:** Confirmation of exact minimum retention periods under Indian cooperative society by-laws, income-tax/GST accounting rules (`MaintenanceInvoice`, `SocietyExpense`), and local police/housing-society visitor register guidelines (`AccessEvent`, `VisitorPass`) before lowering defaults in production.
3. **Consent age / verifiable parental consent:** Whether minors' data (e.g., `FAMILY` flat members or child relatives) can be entered by an adult `OWNER` or requires additional Section 9 parental verification workflows.
4. **Grievance Officer & Board escalation SLA:** Legal sign-off on Grievance Officer identity, contact channel, and turnaround timelines in `/privacy` and `/terms`.
