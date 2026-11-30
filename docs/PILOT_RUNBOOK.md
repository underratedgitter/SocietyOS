# Pilot runbook: supervised pilot at 1-2 societies

Scope: a supervised pilot at one or two societies in which the guard console is the manual fallback. It does not replace [RUNBOOK.md](RUNBOOK.md), [DEPLOYMENT.md](DEPLOYMENT.md) or [EDGE_OFFLINE.md](EDGE_OFFLINE.md); it links to them rather than copying them. Product status and open gaps are in [RELEASE_READINESS.md](RELEASE_READINESS.md).

Conventions: `[TO FILL]` marks a value this repository cannot supply. Rows marked **ACTION** need a named human or professional. Nothing here is a legal conclusion or a test result. Companion documents referenced by path (they are maintained separately; check they exist and are current before relying on them):

| Blocker | Companion document |
| --- | --- |
| Legal | [docs/legal/LEGAL_REVIEW_BRIEF.md](legal/LEGAL_REVIEW_BRIEF.md) |
| Hosting | [docs/PRODUCTION_GOLIVE.md](PRODUCTION_GOLIVE.md) |
| Hardware | [docs/GATE_INSTALLER_ACCEPTANCE.md](GATE_INSTALLER_ACCEPTANCE.md) |
| Pentest | [docs/PENTEST_SCOPE.md](PENTEST_SCOPE.md) |

## 0. Facts the procedures depend on

Verified in code on the date of writing; re-check if the code changes.

| Fact | Source |
| --- | --- |
| Guard console verification (`POST /api/v1/access/manual-verify`) records the decision but **does not actuate the gate**: the `GUARD_CONSOLE` path returns `commandId: ''`. The guard must open the barrier by hand. | `apps/api/src/access/access-engine.service.ts` (GUARD_CONSOLE branch), `apps/api/src/access/access.controller.ts` |
| The console's "Open pulse" and barrier animation are on-screen only; `handleOpenPulse` makes no API call. The animation is **not** physical gate state. | `apps/web/app/guard/page.tsx` (`handleOpenPulse`) |
| Console emergency hold and reset do call the API; if the call fails the UI says "Operate the barrier manually". | `apps/web/app/guard/page.tsx` (`sendGateCommand`) |
| Console verification needs the API and database. If the API or database is down, the console cannot verify anything. | `manual-verify` is an authenticated API call; [RUNBOOK.md](RUNBOOK.md) "PostgreSQL unavailable" |
| Console verification accepts `PIN` and `QR` only, rate-limited to 60 per minute per guard. | `apps/api/src/access/access.controller.ts`, `VerifyPanel` in the guard page |
| Edge offline mode decides entry from an encrypted snapshot (30 s outage threshold, 24 h cache limit), exits fail safe, entry fails secure. Acknowledgement does not confirm physical gate position. | [EDGE_OFFLINE.md](EDGE_OFFLINE.md) |
| Do not authorize the same credential through two independent paths (edge plus console). | [EDGE_OFFLINE.md](EDGE_OFFLINE.md) "Online entry..." |
| A gate controller shows "Online" only with a heartbeat in the last 2 minutes; otherwise "Stale". | guard and admin pages |
| Never hand-publish MQTT to open a gate. | [RUNBOOK.md](RUNBOOK.md) "Gate does not open" |
| Pilot recovery targets: RPO 24 h (nightly dump), RTO 2 h. | [RUNBOOK.md](RUNBOOK.md) "Restore and disaster recovery" |
| Self-registered residents (`/register`) get membership status `PENDING_APPROVAL`. No admin control to approve them was found in `apps/web/app/admin/page.tsx`. The admin console's *Add resident* creates the account with a temporary password. | `apps/api/src/registration/registration.service.ts`, admin page |
| `/privacy` and `/terms` are drafts with `[PLACEHOLDER]` entity details and a legal-review banner. | [RELEASE_READINESS.md](RELEASE_READINESS.md) "v1 boundaries" |
| Billing is out of scope for launch; the pilot is onboarded manually. | [RELEASE_READINESS.md](RELEASE_READINESS.md) |

### Planned fixes in flight (2026-11-30)

Status: **in progress, not merged**. Nothing below is fixed or verified. Keep every gap open until the branch is merged and the evidence this document asks for has been collected. The facts and gaps above describe the current code. Entry criteria and procedures stay as written until a branch merges and its evidence is collected.

| Branch | Planned change | Pilot sections affected |
| --- | --- | --- |
| `feat/guard-open-gate` | Explicit audited Open gate button in the guard console; manual fallback stays | Section 0 (console verification does not actuate), D1, sections 4 and 6 |
| `fix/admin-gaps` | Resident approval; platform-admin invite with TOTP; outage backfill; RELEASE_READINESS RLS line fix | Section 0 and 3 (no approval control found), section 6 row 3 (no backfill endpoint found) |
| `fix/edge-alerts` | Edge alerts; MQTT-down offline fallback; pass not consumed when actuation fails; Node version doc alignment | Section 6 row 1, D1, section 9 |
| `feat/edge-hardware-adapters` | Modbus TCP and HTTP relay actuation, dry-contact inputs, per-point `releaseOnFireAlarm` (default off) | D1 (controller-assisted mode), entry criteria for hardware |
| `fix/infra-tls-alerting` | TLS, Alertmanager webhook and email receiver, alert test-fire script, `sos` overlays | Entry criteria "Platform and hosting" (alert delivery), D5 |
| `fix/infra-backups-pitr` | Encrypted offsite backups, WAL archiving PITR, restore to scratch DB | Entry criteria "Platform and hosting", D5 |

**Product decisions (recorded 2026-11-30):**

- Guards get an explicit Open gate button; it is audited, and the manual fallback in section 6 stays. Until it is merged and accepted, guards still open barriers by hand.
- The fire-release flag is per point and defaults to off. Enabling it needs fire-safety sign-off; this is part of the D1(b) installer acceptance.
- Paging is a generic webhook plus email receiver.

## 1. Pilot decisions to record before starting

Each is a decision with an owner, not a pass/fail fact. Record the decision and date in the pilot log.

| # | Decision | Options | Owner | Decision / date |
| --- | --- | --- | --- | --- |
| D1 | Gate actuation mode | (a) **Console-only**: no controller provisioned or enabled for actuation; guards open barriers by hand after console verification. (b) **Controller-assisted**: only after installer sign-off per [docs/GATE_INSTALLER_ACCEPTANCE.md](GATE_INSTALLER_ACCEPTANCE.md). [EDGE_OFFLINE.md](EDGE_OFFLINE.md) requires on-site installer acceptance before live use. | [TO FILL] | [TO FILL] |
| D2 | Real resident data under draft privacy/terms | ACTION: counsel confirms in writing whether, and on what conditions, real-resident data may be collected during the pilot while `/privacy` and `/terms` are drafts. See [docs/legal/LEGAL_REVIEW_BRIEF.md](legal/LEGAL_REVIEW_BRIEF.md). | Counsel [TO FILL] / platform owner [TO FILL] | [TO FILL] |
| D3 | Biometric enrollment | Keep **disabled** (do not enroll residents) unless counsel approves it separately from D2. | Counsel [TO FILL] | [TO FILL] |
| D4 | Pilot before independent pentest | Proceed with compensating controls, or wait. If proceeding, list the compensating controls and who accepted the risk. See [docs/PENTEST_SCOPE.md](PENTEST_SCOPE.md). | [TO FILL] | [TO FILL] |
| D5 | Hosting owner | Who holds the host, TLS terminator, backups, off-host backup storage and paging. See [docs/PRODUCTION_GOLIVE.md](PRODUCTION_GOLIVE.md). Provider: [TO FILL]. | [TO FILL] | [TO FILL] |
| D6 | Notification channels | Which of web push / SMS / WhatsApp / webhook are enabled for the pilot (optional in `api_config`, see [DEPLOYMENT.md](DEPLOYMENT.md)). Provider: [TO FILL]. | [TO FILL] | [TO FILL] |
| D7 | Pilot societies, dates and duration | [TO FILL] | [TO FILL] | [TO FILL] |

## 2. Entry criteria

All must be true before the first resident or guard is onboarded. Tick with date and initials.

### Platform and hosting

- [ ] Production stack deployed per [DEPLOYMENT.md](DEPLOYMENT.md) and [docs/PRODUCTION_GOLIVE.md](PRODUCTION_GOLIVE.md); owner named (D5).
- [ ] `curl -fsS https://<host>/healthz` and `/api/v1/readyz` return 200 over the public HTTPS origin; no component `down`.
- [ ] API log shows `RLS: enforced for database role "societyos_app"` ([DEPLOYMENT.md](DEPLOYMENT.md) step 3).
- [ ] Nightly backup scheduled and a restore rehearsed into a scratch database ([DEPLOYMENT.md](DEPLOYMENT.md) "Backups"); off-host encrypted copy exists. Evidence: [TO FILL].
- [ ] Uptime monitor on `/healthz` and alert on non-200 `readyz`; alert delivery to a real person tested. Evidence: [TO FILL].
- [ ] Secrets only in the secret manager; first platform administrator bootstrapped and MFA enrolled; recovery codes stored; a **second** platform administrator exists (needed for MFA reset, [RUNBOOK.md](RUNBOOK.md) "Reset an administrator's MFA").

### Legal and privacy

- [ ] D2 answered in writing by counsel; D3 answered.
- [ ] Residents will see the privacy notice at registration; entity details and grievance contact in `/privacy` and `/terms` replaced or explicitly accepted by counsel for the pilot. Evidence: [TO FILL].
- [ ] Retention values reviewed with counsel. Defaults in `apps/api/src/config/env.ts`: credentials 30 d, visitor records 180 d, access events 365 d, expired sessions 7 d. Chosen values: [TO FILL].
- [ ] Pilot societies have agreed in writing to participate (committee or equivalent). Document: [TO FILL].

### Hardware and site

- [ ] D1 decided. If console-only: no controller provisioned; guards briefed that console verification does not move the barrier.
- [ ] If controller-assisted: installer acceptance record complete per [docs/GATE_INSTALLER_ACCEPTANCE.md](GATE_INSTALLER_ACCEPTANCE.md) before any controller is enabled for actuation, including independent fire release and manual egress with the controller off ([EDGE_OFFLINE.md](EDGE_OFFLINE.md) "Commissioning checklist").
- [ ] Gate manual-operation method known to every guard on every shift (key, lever, switch). Per-gate instructions: [TO FILL].
- [ ] Guard workstation (browser or tablet) with working connectivity at each gate; fallback connectivity [TO FILL].

### Pentest

- [ ] D4 recorded. If the pentest has not occurred, compensating controls listed and risk accepted by [TO FILL].

### Rehearsal

- [ ] User acceptance on a **non-production** or test society completed (section 5 scenarios), with results recorded by the tester. Do not use the preview seed in production ([DEPLOYMENT.md](DEPLOYMENT.md) "Preview stack").

## 3. Onboarding by the platform administrator (manual, no billing)

Platform operators do not get routine access inside a society (note on `/platform`). Do the following per society; record each step in the pilot log.

1. Sign in at `/platform` as a platform administrator (MFA required). Choose **New society**.
2. Enter name, URL slug, timezone (default `Asia/Kolkata`), the society administrator's name and email. The new administrator account gets a **temporary password shown once**; hand it over through your secure credential channel, not chat or email in clear text. Existing accounts cannot be elevated through this form.
3. The society administrator signs in, is forced to change the temporary password, and must enroll TOTP and save the ten recovery codes ([RUNBOOK.md](RUNBOOK.md) "Administrator two-step verification").
4. The society administrator, in `/admin`:
   1. Adds **buildings**, then **flats**.
   2. Adds **residents** to flats with *Add resident* (temporary password each, forced change at first sign-in). Prefer this over self-registration for the pilot because no approval control for `PENDING_APPROVAL` self-registrations was found in the admin console (**ACTION**: product owner to confirm the approval path before enabling `/register` publicly).
   3. Adds **guards** with *Add guard* (temporary password each). Guards use `/guard`; they are not subject to mandatory TOTP, only administrators are.
   4. Adds **access points** (gates) and sets the visitor approval policy (categories needing approval go to `PENDING_APPROVAL`; guards and admins can approve).
5. Controllers: only if D1 is controller-assisted and the installer sign-off exists. Use *Provision controller*; secrets are shown once. Broker credentials per [DEPLOYMENT.md](DEPLOYMENT.md) section 2. Otherwise skip, and confirm the guard console shows "No controllers".
6. Confirm the first end-to-end loop on the real society: resident issues a pass, guard verifies it in the console, access event appears in the admin *Access decisions*.
7. Do not create demo or seed accounts. Do not configure billing; subscription billing is out of scope.

## 4. Training outline

Delivered in person at the society, 30-45 minutes per audience [TO FILL: confirm]. Keep a sign-in sheet; trainer: [TO FILL].

### Guards (mandatory before their first shift)

| Topic | Key points |
| --- | --- |
| Sign-in | `/guard`, temporary password change, never share accounts (each verification and override is audited under the guard's identity). |
| Verifying a visitor | Select the gate, choose PIN or QR, enter the credential, read the decision and reason (for example expired, revoked, already used, wrong gate, approval required). |
| The console does not move the barrier | After "Entry allowed" the guard opens the barrier by hand. The on-screen animation and "Open pulse" are not physical gate state; look at the gate. |
| Denials | Do not override a denial by letting the visitor in. Call the host resident, ask them to issue or approve a pass; use the approval queue for passes awaiting approval. |
| Status panel | "Gates online", "Expected today", "Awaiting approval", "Denied · 24h"; controller badge Online / Stale / Disabled. |
| Fallback | Section 6 table, in full, with a drill. Paper log location: [TO FILL]. |
| Emergency | Console emergency hold calls the API; if it fails, operate the barrier manually. Fire and egress hardware must work independently of the software. |
| Privacy | Do not photograph screens, share PINs or QR codes, or write credentials on the paper log. |
| Escalation | Section 7 contact table. |

### Residents

| Topic | Key points |
| --- | --- |
| First sign-in | Web `/resident` or the mobile app; change the temporary password. |
| Issue a visitor pass | Visitor name, flat, validity window; share the PIN/QR only with the visitor. Passes needing approval stay pending until a resident, admin or guard approves. |
| Revoke | Revoke a pass if a PIN is shared widely or the visit is cancelled; revocation is immediate. |
| Privacy | What is collected, whom to ask (grievance contact [TO FILL]), export/erasure options. Biometrics: not offered unless D3 says otherwise. |
| Support | Where to report problems (section 8). |

### Society administrators

Sign-in with MFA and recovery codes; add and remove residents and guards (disable leavers promptly); review the *Access decisions*, *Open security alerts* and audit trail; revoke passes; what to send to the platform operator when reporting an issue (section 8).

## 5. Acceptance scenarios (run on a test society first, then on day 1 on site)

Record pass/fail, tester, date. Results: [TO FILL].

- [ ] Resident issues a pass; guard verifies PIN and QR; access event appears.
- [ ] Verify the **same** single-use pass twice; the second is denied with an "already used" style reason. Also confirm the use count after a console verification (the console records a redemption without actuating the gate).
- [ ] Expired, revoked, wrong-gate and pending-approval passes are denied with the expected reason.
- [ ] Approval-required pass: held until approved, then accepted.
- [ ] Guard drill: stop the API (test environment) and run the paper-log procedure end to end (section 6, row 3).
- [ ] Guard drill: mark a controller Stale (or none provisioned); guard verifies and opens by hand.
- [ ] Emergency hold and reset from the console, plus manual barrier operation when the command fails.
- [ ] Controller-assisted only: every item in the installer acceptance record.

## 6. Manual fallback: what the guard does when something is down

Principle: the guard console decides, the guard physically opens the barrier, and everything is written down. Never hand-publish MQTT. Never let the on-screen state stand in for the physical gate.

| # | Failure | How it shows | Guard action | Then |
| --- | --- | --- | --- | --- |
| 1 | Controller or MQTT down, API up | Console controller badge "Stale" or "Disabled"; `readyz` `mqtt: degraded`; device verification returns `CONTROLLER_UNAVAILABLE` | Verify in the console (PIN/QR). On "Entry allowed", open the barrier by hand per the gate's manual method. | Escalate (section 7) per [RUNBOOK.md](RUNBOOK.md) "Gate does not open" / "Broker outage". If the controller reports `FAULT`, disable it and route visitors to another gate. |
| 2 | Site internet down, edge connector running | Edge decides from its snapshot; cloud sync stops (30 s threshold, 24 h cache limit) | Use the edge/reader path only. **Do not also verify the same credential in the console** (for example over mobile data): two authorization paths can double-redeem a pass. | Keep egress available (fail-safe). On recovery, check queue depth, rejected events and `OFFLINE_PASS_USE_CONFLICT` ([EDGE_OFFLINE.md](EDGE_OFFLINE.md)). |
| 3 | API or database down (HTTP 503, console requests fail) | Console cannot verify or list passes | Paper log: time, visitor name, flat, host resident confirmation by phone, guard name, gate, in/out. Admit only visitors a resident confirms by phone. Do not record PINs or QR codes. | After recovery, the paper log is the record; no backfill endpoint for access events was found, so reconcile by hand and note the gap window in the incident ticket (**ACTION**: product owner to decide whether and how gap entries are recorded). Data loss boundary per [RUNBOOK.md](RUNBOOK.md) "PostgreSQL unavailable". |
| 4 | Redis degraded | `readyz` `redis: degraded` | Guards unaffected (gate verification uses per-process limits). Logins and admin auth may fail closed. | Platform operator per [RUNBOOK.md](RUNBOOK.md) "Redis outage". |
| 5 | Guard cannot sign in (password / admin MFA) | Login failure | Society administrator resets the guard's access. Admin MFA problems: second platform administrator. | [RUNBOOK.md](RUNBOOK.md) "Reset an administrator's MFA". |
| 6 | Emergency (fire, egress) | Console emergency hold | Use the hold; if the on-screen message says the command failed, operate the barrier manually. Fire alarm release and manual egress must work independently of any software. | Log the event; the society administrator reviews audit entries; reset only when safe. |
| 7 | Credential leaked or lost device | Resident or guard report | Revoke the pass (resident or admin). Lost controller: rotate credential then disable. | [RUNBOOK.md](RUNBOOK.md) "Visitor credential exposed" and "Device lost, stolen or suspected compromised". |

Paper log template: [TO FILL: location and format]. Keep it with the guard, retain per the retention decision (section 2), and treat it as personal data.

## 7. Incident escalation and contacts

Severity guide (adapt): **SEV1** gate cannot be operated safely, security incident, suspected credential/token leak, data loss. **SEV2** a gate or the whole API unavailable but manual fallback works. **SEV3** degraded or cosmetic.

| Role | Name | Phone | Email / channel | Hours | Escalates to |
| --- | --- | --- | --- | --- | --- |
| Society administrator (society A) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Platform on-call |
| Society administrator (society B) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Platform on-call |
| Guard supervisor / security agency | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Society administrator |
| Platform on-call (primary) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Platform on-call (secondary) |
| Platform on-call (secondary) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Pilot owner |
| Second platform administrator (MFA reset) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Pilot owner |
| Hosting / infrastructure owner | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Pilot owner |
| Gate hardware installer | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Pilot owner |
| Grievance / privacy contact (per counsel) | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | Counsel |
| Counsel | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | n/a |
| Pilot owner | [TO FILL] | [TO FILL] | [TO FILL] | [TO FILL] | n/a |
| Emergency services (fire, police) | per local numbers [TO FILL] | | | | |

Response targets by severity (acknowledge / on-site or remote action): [TO FILL]. Paging mechanism: [TO FILL] (real paging has no release evidence in [RELEASE_READINESS.md](RELEASE_READINESS.md)).

Procedure:

1. Guard switches to the section 6 fallback first, then reports.
2. Society administrator or guard supervisor contacts platform on-call with the evidence below.
3. On-call follows [RUNBOOK.md](RUNBOOK.md) "First five minutes" and the matching section. Capture logs before restarting anything that may be data-related.
4. Possible leak of a credential, device token, broker password or key: rotate per RUNBOOK, notify the pilot owner and counsel immediately. Whether and when to notify anyone outside the pilot is a decision for counsel (**ACTION**, owner [TO FILL]).
5. Write a short incident note: timeline in UTC, impact, fallback used, root cause if known, follow-up.

Evidence to capture (from [RUNBOOK.md](RUNBOOK.md) "Escalation evidence to capture"): start/end in UTC, affected society/gate/device, `x-request-id` values, `sos ps` and log excerpts, `readyz` output, affected `AccessEvent`, `GateCommand`, `AuditLog`, `SecurityAlert` rows, and which rotations were done. Never paste secret values into a ticket or chat.

## 8. Feedback and bug capture

| Channel | Who | Rule |
| --- | --- | --- |
| Pilot log (shared sheet or tracker: [TO FILL]) | Everyone | One row per issue: ID, date/time (UTC and local), society, gate, reporter role, what happened, expected, severity, `x-request-id` if shown, screenshot (no credentials or personal data), status |
| Guard end-of-shift note | Guards | Fallbacks used, denials that looked wrong, anything confusing |
| Weekly 30-minute review with society administrators | Pilot owner | Triage log, decide fixes, review the metrics in section 9 |
| Resident feedback | Residents via society administrator | [TO FILL: form or WhatsApp group; do not collect personal data beyond what is needed] |

Triage: SEV1/SEV2 same day. Tag each item `bug`, `usability`, `training`, `hardware`, `legal/privacy`, `feature request`. Reproduce bugs with a failing test before changing code (repository convention).

## 9. Supervision checks

Daily operations checks (platform on-call) are in [RUNBOOK.md](RUNBOOK.md) "Routine checks"; do those first. Pilot additions:

### Daily (platform on-call and society administrator)

- [ ] Services healthy; `readyz` 200; last nightly backup exists and `pg_restore --list` reads it.
- [ ] Guard console "Gates online" matches expectation for each society (or "No controllers" if console-only).
- [ ] "Denied · 24h": scan reasons for patterns (wrong gate, expired, approval required) that suggest training or policy issues.
- [ ] Open security alerts in `/admin` reviewed; no unresolved `CRITICAL`.
- [ ] Paper log from the previous shifts collected and reconciled with the console; gap entries noted.
- [ ] Controller-assisted only: edge snapshot age, queue depth and rejected events are normal; no `OFFLINE_PASS_USE_CONFLICT`; hardware clock in sync ([EDGE_OFFLINE.md](EDGE_OFFLINE.md)).

### Weekly

- [ ] Restore rehearsal into a scratch database ([RUNBOOK.md](RUNBOOK.md)); confirm the achieved time against RTO 2 h.
- [ ] Audit log review: unexpected role changes, device provisioning or credential rotation.
- [ ] Disk usage for `postgres_data`, images and backups.
- [ ] Review admin and guard accounts; disable leavers.
- [ ] Review pilot log and metrics with society administrators (section 8).
- [ ] Guard spot-check: ask one guard per society to walk through the fallback table.

### Metrics to record weekly

Verifications and denials (counts), denial reasons, fallbacks invoked and duration, incidents by severity, API unavailability minutes, resident and guard issues reported, open bugs by severity. Source: admin and guard consoles, `/admin` access decisions, incident notes. Values: [TO FILL].

## 10. Success and stop criteria

Thresholds are **proposed** and must be confirmed by the pilot owner before the start [TO FILL].

### Success (proposed)

- [ ] Duration [TO FILL] weeks completed at [TO FILL] society(ies) with no SEV1 caused by the product.
- [ ] Every fallback invocation followed the section 6 procedure and was logged.
- [ ] No cross-society data exposure observed; no unresolved security alert at close.
- [ ] Guard and resident feedback collected and triaged; no open High bug.
- [ ] Restore rehearsals met RPO 24 h / RTO 2 h, or deviations explained.
- [ ] Society committee(s) confirm in writing the pilot outcome. Document: [TO FILL].

### Stop immediately (proposed)

- A gate cannot be operated safely or egress is impeded (restore manual/mechanical operation, stop the controller-assisted mode).
- Suspected or confirmed cross-society data access, credential, token or key leak, or unauthorized entry traced to the system.
- Counsel or a regulator-facing requirement withdraws the basis for processing resident data (D2/D3).
- Repeated unrecovered outages beyond the thresholds in [TO FILL].
- A society withdraws consent.

Stop procedure: pilot owner decides; guards revert to the pre-pilot process; platform operator disables affected controllers and suspends accounts as needed; data is retained or erased as counsel directs (**ACTION**, owner [TO FILL]); incident note written.

## 11. Exit criteria mapped to the four launch blockers

The pilot does not itself close a blocker. It produces evidence. Closing each requires the named professional or owner.

| Blocker | What the pilot must show | Required external evidence (ACTION) | Companion doc | Owner | Status |
| --- | --- | --- | --- | --- | --- |
| Legal | Privacy notice shown at registration; erasure and export requests, if any, handled; retention settings applied; no biometric enrollment unless approved | Counsel's written review of `/privacy`, `/terms`, fiduciary/processor position, retention minimums, parental consent for minors and the grievance officer (the open items in [RELEASE_READINESS.md](RELEASE_READINESS.md)); entity details filled in | [docs/legal/LEGAL_REVIEW_BRIEF.md](legal/LEGAL_REVIEW_BRIEF.md) | [TO FILL] | [TO FILL] |
| Hosting | Stack ran for the pilot period on the production topology with TLS, backups, monitoring and a paging path; restore rehearsals recorded | Ingress certificates and proxy trust validated, disk/backup encryption, managed or off-host backup recovery, real paging, production capacity evidence (all listed as open in [RELEASE_READINESS.md](RELEASE_READINESS.md)) | [docs/PRODUCTION_GOLIVE.md](PRODUCTION_GOLIVE.md) | [TO FILL] | [TO FILL] |
| Hardware | Console-only fallback proven under drills; controller-assisted mode only if accepted | Qualified installer's signed acceptance on the actual gates (fire release, manual egress, obstruction detection, safe motion, offline behaviour), per [EDGE_OFFLINE.md](EDGE_OFFLINE.md) "Commissioning checklist"; real device/firmware behaviour is unverified in the repo | [docs/GATE_INSTALLER_ACCEPTANCE.md](GATE_INSTALLER_ACCEPTANCE.md) | [TO FILL] | [TO FILL] |
| Pentest | No security incident during the pilot; compensating controls (D4) were in place | Independent penetration test report with findings triaged and fixes verified | [docs/PENTEST_SCOPE.md](PENTEST_SCOPE.md) | [TO FILL] | [TO FILL] |

Exit checklist:

- [ ] Success criteria (section 10) reviewed and signed by the pilot owner.
- [ ] Each blocker row above has evidence attached or an explicit, dated risk acceptance by [TO FILL].
- [ ] Pilot log triaged; open items converted to tracked work.
- [ ] Decision recorded: expand, extend, pause, or stop. Date and decider: [TO FILL].
- [ ] Pilot data disposition decided with counsel (retain, export, erase) and executed. Temporary accounts and any test credentials disabled.
- [ ] Platform administrator, guard and resident accounts for a stopped pilot disabled; controllers disabled or de-provisioned.
