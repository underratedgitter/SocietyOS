# Legal Review Brief: DPDP Act 2023 (for counsel)

Status: engineering-prepared, 2026-11-30. **Not legal advice and no legal conclusions.** Every "Question for counsel" is open. Facts below were checked against the repository on this date; file references are to `SocietyOS/`. Unknowns are marked **[TO FILL]**. Section numbers of the Act are the engineering team's reading and must be verified by counsel, including which provisions and DPDP Rules are in force on go-live.

Related: [DATA_INVENTORY.md](../DATA_INVENTORY.md) (model-by-model detail), [RELEASE_READINESS.md](../RELEASE_READINESS.md) (v1 boundaries, PRIV-01/02), [DEPLOYMENT.md](../DEPLOYMENT.md), [RUNBOOK.md](../RUNBOOK.md), [EDGE_OFFLINE.md](../EDGE_OFFLINE.md).

## 0. Context for counsel

| Item | Fact | Evidence |
| --- | --- | --- |
| Product | Multi-tenant gate-access and society management platform (India). Each housing society/RWA is a tenant. | docs/ARCHITECTURE.md |
| Operator (platform) | **[TO FILL]** legal entity, CIN, registered address | Placeholders in /privacy, /terms |
| Hosting / data location | Self-hosted Docker Compose (PostgreSQL, Redis, Mosquitto MQTT, nginx). Region/provider **[TO FILL]**. Backups: `pg_dump`, 30-day default local retention, "copy to encrypted off-host storage" (location **[TO FILL]**). | docs/DEPLOYMENT.md section 5 |
| Data principals | Residents (owner/tenant/family), society admins, guards/staff, platform admins, visitors (self-registered or pre-registered by a host), registered "relatives" (including a `CHILD` relation) | schema.prisma `User`, `Visitor`; packages/shared-types/src/relatives.ts |
| Clients | Web (Next.js), mobile (Expo), gate kiosk (web), edge connector reading vendor biometric terminals | apps/web, apps/mobile, apps/edge-connector |
| Billing | Society maintenance invoices/payments are in scope. Platform subscription billing is out of launch scope. | docs/RELEASE_READINESS.md line 10 |

## 1. Personal data inventory (collected, stored, shared)

### 1.1 What is collected and kept

Full per-model table: [DATA_INVENTORY.md](../DATA_INVENTORY.md). Summary with retention as actually coded (defaults are env-configurable, `apps/api/src/config/env.ts`):

| Data | Who | Source / purpose | Retention in code | Erasure behaviour |
| --- | --- | --- | --- | --- |
| Name, email, phone, password hash, MFA secret + recovery hashes (`User`) | Residents, staff, admins | Registration; authentication | Account lifetime | Hard delete on executed erasure |
| Session refresh-token hash, user-agent (`Session`) | All users | Session mgmt | Purged 7 days after expiry/revocation (`EXPIRED_SESSION_RETENTION_DAYS`) | Cascade delete |
| Society role, flat link and relationship (`SocietyMembership`, `ResidentFlatMembership`) | Residents, staff | Authorization, pass eligibility | Account lifetime | Cascade delete |
| Visitor name (may embed vehicle plate as `Name [PLATE]`), optional phone, category (`Visitor`) | Visitors, relatives | Gate pass issuance; public self-registration at `/visitor-register` needs no login | Anonymized 180 days after last pass end (`VISITOR_RETENTION_DAYS`) | Anonymized if hosted only by erased user |
| Visitor pass, validity, host, hashed PIN/QR credential | Host + visitor | Access control | Credential hashes deleted 30 days after pass end (`CREDENTIAL_RETENTION_DAYS`); passes 180 days | Host link nulled; unused passes deleted |
| Access events (decision, reason, `meta` with userId/userName/flat/deviceUserId) and device events | Residents, visitors, guards | Perimeter security audit | 365 days (`EVENT_RETENTION_DAYS`), then device payloads scrubbed and access events rolled up to daily totals and deleted | Kept but `meta` set to `[Erased]` |
| Biometric template hash / AES-256-GCM encrypted template, terminal-local user ID, consent record | Consenting residents | Optional biometric gate entry | Until consent withdrawal, end of residence, or erasure; terminal ID retired, never reissued | Immediate delete on withdrawal/erasure |
| Raw biometric images | n/a | Not stored centrally (claimed in docs/SECURITY_AUDIT_REPORT.md section 3; matching on terminals) | n/a | n/a |
| Audit log, security alerts (actor ID, role, action, entity, meta) | All actors | Security accountability | **No time-based purge found** in `apps/api/src/common/maintenance.service.ts` | Actor nulled, meta replaced with `[Erased]` |
| Notifications outbox (recipient email/phone, pass metadata, PIN, pass URL) | Residents, visitors | Delivery of alerts/passes | PIN and pass URL stripped after 24 h; **rows themselves have no time-based purge found** | Deleted on erasure |
| Idempotency records | API callers | Safe retries | Purged at expiry | Deleted on erasure |
| Push tokens, web-push endpoint/keys, device name | Residents | Push notifications | Until unregistered or erased | Cascade delete |
| OIDC link (issuer, subject, email) | Users who link SSO | Optional sign-in | Until unlinked | Cascade delete |
| Privacy acknowledgement (userId, society, notice version, timestamp) | Registrants | Evidence of notice | Account lifetime | Cascade delete |
| Maintenance invoices, payment references, gateway order/payment IDs | Paying residents | Society dues | Kept for accounting, payer link and reference anonymized on erasure | See DATA_INVENTORY.md |
| Announcements, tickets, amenity bookings, polls and votes, expenses (vendor/notes) | Residents, admins, vendors | Society operations | Society lifetime; votes on open polls deleted and on closed polls de-linked on erasure | See DATA_INVENTORY.md |
| Client IP in reverse-proxy access logs and Redis rate-limit keys | All callers | Operations, abuse control | **[TO FILL]** log retention not defined in repo | **[TO FILL]** not covered by erasure |
| Browser storage: httpOnly strict cookies for auth; `localStorage` kiosk gate selection (`societyos:gate:<societyId>`) | Users, kiosk | Session, kiosk UX | Cookie lifetime; localStorage until cleared | n/a |
| Edge connector: vendor event rows (`deviceUserId`, method, time, matched, vendor event ID); offline cache of resident IDs + credential hashes (encrypted); SQLite decision journal | Residents, visitors | Vendor-terminal ingest; offline entry | Local on-site retention not specified in docs **[TO FILL]** | Removal commands (`DELETE_USER`) queued to terminals |

Backups: erasure and retention sweeps operate on the live database only. Erased data persists in `pg_dump` files until the 30-day prune, and nothing in the repo re-applies erasures after a restore (`docs/RUNBOOK.md` data-loss boundary, line 82). Off-host copies **[TO FILL]**.

### 1.2 Recipients, processors and third parties

Each external provider is optional and selected by env config. In non-production the SMS/WhatsApp/push dispatchers use in-memory mocks; production requires credentials once a provider is selected (`apps/api/src/config/env.ts`, dispatcher services). Which providers are live for the deployment: **[TO FILL]**.

| Recipient | What is sent (from code) | Trigger | Code |
| --- | --- | --- | --- |
| Twilio (SMS) or MSG91 (SMS) | Recipient phone (E.164), message text: flat number, **entry PIN**, validity window, **pass URL**, visitor name on arrival alerts, invoice title/amount/payment ref | Pass issued/approved/revoked, visitor arrival, invoice, payment | `apps/api/src/notifications/sms-dispatcher.service.ts` |
| Meta WhatsApp Cloud API (`graph.facebook.com`) or Twilio WhatsApp | Same message class | Same | `whatsapp-dispatcher.service.ts` |
| Expo push service (`exp.host`) | Device token, title, body, and `data` = the full notification payload (may include PIN/pass URL, visitor name, flat) | Push notifications to mobile | `push-dispatcher.service.ts:191` |
| Browser push services (FCM, Mozilla, Apple, Windows WNS, per allow-list) | Encrypted web-push payload to subscribed endpoint | Push to web | `web-push-endpoint.ts` |
| Razorpay | Order amount, currency INR, receipt = invoice ID, notes: societyId, invoiceId, flatId, userId; payment IDs back via webhook | Online invoice payment | `apps/api/src/payments/payments.service.ts:128-141` |
| Stripe | Payment intent with metadata societyId, invoiceId, flatId, userId | Online invoice payment | `payments.service.ts:415-424` |
| OIDC issuer (examples in docs/OIDC.md: Google, Microsoft Entra, Keycloak) | Sign-in redirect; receives verified email claim; SocietyOS stores issuer, subject, email | Optional SSO | docs/OIDC.md |
| Operator-configured notification webhook (`NOTIFICATION_WEBHOOK_URL`) | JSON `{channel, template, payload, userId}`, HMAC-signed | Every dispatched notification when set | `notifications.service.ts:416-455` |
| Email | Not implemented: the EMAIL channel only logs "queued" | n/a | `notifications.service.ts:~405` |
| Hosting, backup storage, monitoring/alert receivers | **[TO FILL]** | n/a | docs/DEPLOYMENT.md; infrastructure/observability/alertmanager.yml (receiver unconfigured) |
| Society administrators (other tenants' admins cannot see data: RLS) | Resident data within their society, resident export, erasure approval | Admin functions | docs/RLS.md |

**Cross-border:** The repo does not pin any provider's processing location. Hosting region, Twilio/MSG91/Meta/Expo/Google/Apple/Mozilla/Microsoft/Razorpay/Stripe processing locations, and off-host backup location are **[TO FILL]** by the operator. Counsel to determine transfer position.

**Data-processing agreements:** No DPA, processor contract or sub-processor list exists in the repo. **[TO FILL]**.

## 2. DPDP Act 2023 obligations mapped to the product (questions, not conclusions)

| # | Topic (Act ref. to verify) | What the product does | Gap / observation | Question for counsel |
| --- | --- | --- | --- | --- |
| 2.1 | **Role allocation** (s.2 definitions) | /privacy and /terms both carry an "Open Question" banner. Per-tenant data lives under society-scoped RLS. Platform-wide: user accounts (one email across societies), sessions, security telemetry. | No DPA/processor terms with societies. Terms do not say who is fiduciary. | Is each society the sole fiduciary and the operator its processor, or is the operator an independent/joint fiduciary for accounts, sessions and platform telemetry? Does it differ for platform admins? What contract terms are required? |
| 2.2 | **Notice** (s.5) | `/privacy` lists data, purposes, retention, rights, grievance contact. Linked from register and login footers; acknowledgement checkbox stored as `PrivacyAcknowledgement` (version + time). | Notice does not mention: processors/recipients, cross-border, backups, no-purge items (audit/alerts/notification rows), IP logs, cookies/localStorage, children, grievance response time, nominee right, Board complaint detail, languages. Version string is the draft. | Required content and language(s) (Eighth Schedule languages?) of the notice. Is a layered notice acceptable? |
| 2.3 | **Notice to visitors / non-account principals** (s.5) | Public `/visitor-register` and host-created passes collect name, phone, vehicle plate, purpose. The form shows only a gate-PIN notice (`visitor-registration-form.tsx:334-341`); no privacy link or acknowledgement. Relatives are added by hosts without the relative's involvement. | Visitors never see the notice. | How must visitors be informed (on-form notice, gate signage, host responsibility)? Who is accountable? |
| 2.4 | **Consent vs. legitimate use** (s.6, s.7) | Registration needs one bundled checkbox: "acknowledge Privacy Notice and Terms" (stored: privacy version only; no separate Terms version stored). Biometrics use a separate explicit consent (`BiometricConsent`). | Unclear which processing relies on consent vs. s.7 legitimate uses (e.g. society membership, security logs, employment/staff data). Checkbox is an acknowledgement, not a granular consent. Consent text for biometrics is one sentence in the UI (`resident-privacy.tsx:169-173`) plus a default string in `biometrics.service.ts:212`. | Lawful basis per processing purpose. Is bundling acceptable? Is the biometric consent wording sufficient? Is a Consent Manager integration needed? |
| 2.5 | **Withdrawal of consent** (s.6) | Biometric consent can be withdrawn in the portal (`DELETE /api/v1/privacy/me/societies/:societyId/biometrics`); templates, terminal ID and reader entries removed. | No withdrawal path for registration acknowledgement other than erasure. No re-acknowledgement flow when the notice version changes: the version is only checked at registration (`registration.dto.ts:48`). | Must existing users re-consent after the notice is finalized? Is withdrawal "as easy as giving" satisfied? |
| 2.6 | **Access, correction, erasure** (s.11, s.12) | Self-service JSON export, profile correction (password-confirmed), erasure request with 7-day cooling-off (`ERASURE_COOLING_OFF_DAYS`), then society or platform admin approval/execution. Tombstones (`[Erased]`) for audit, security, financial rows. | Erasure is not executed until an admin acts; no statutory deadline in code. Retained categories (audit, access events, invoices, closed poll tallies) not yet justified by any cited statute. Backups retain data. Export excludes other people's data. Correction covers name/phone/email only. | Is admin approval/cooling-off compatible with the right? Statutory minimum retention for accounting, by-laws, police visitor register, security logs (see open question 2 in DATA_INVENTORY.md). Acceptable backup treatment? |
| 2.7 | **Nomination** (s.14) | Not found (grep: only the draft pages mention grievance; none mention nomination). | Not implemented or described. | Is nomination required at go-live? |
| 2.8 | **Grievance redressal** (s.8(10), s.13) | /privacy and /terms show grievance officer name/email/phone/postal placeholders and "contact before escalating to the Data Protection Board". No in-product grievance form or ticket type; no response time stated. | Contact and turnaround missing. No tracking. | Required designation, published contact, turnaround time (value to publish: **[TO FILL by counsel]**), whether a society-level contact is also needed. |
| 2.9 | **Breach notification** (s.8(6)) | Security controls exist (RLS, hashed credentials, AES-GCM, MFA for admins, rate limits, audit log; see docs/SECURITY_AUDIT_REPORT.md, RELEASE_READINESS.md). | No personal-data-breach procedure in docs/RUNBOOK.md (incident entries cover outages, not breach assessment/notification to the Board or principals). Alerting receivers not configured (alertmanager.yml). | Who notifies Board and principals, within what time and format? Do society fiduciaries need contractual notice from the operator, and by when? |
| 2.10 | **Reasonable security safeguards** (s.8(5)) | See 2.9. External testing: RELEASE_READINESS excludes independent penetration testing and production-disk/backup recovery validation. | Not independently verified. | Is the documented posture adequate for the processing, or is an independent assessment needed? |
| 2.11 | **Children's data** (s.9) | No age or date-of-birth field anywhere in schema. Adults add `FAMILY` members and `RELATIVE` visitors (relations include `CHILD`; name and optional phone). Questions already in DATA_INVENTORY.md open question 3. | Minors can appear as data principals without verifiable parental consent. Biometrics: no age gate in the code found. | Are minors in scope? Is adult-owner entry sufficient? Restrictions on biometric enrolment of minors? Any tracking/behavioural-monitoring concern from gate logs? |
| 2.12 | **Purpose limitation / storage limitation** (s.8(7)) | Retention sweeps exist for visitors, credentials, events, sessions, idempotency, notification PIN/URL. | Audit logs, security alerts, notification rows, announcements, tickets have no age-based purge. Defaults (180/365 days) are engineering choices, not legally sourced. | Confirm or set retention per category. |
| 2.13 | **Cross-border transfer** (s.16) | See 1.2. | Unknown locations. Push payloads can carry PIN/pass URL to external push services. | Is any transfer restricted for the countries involved? What disclosures are needed? |
| 2.14 | **Processor engagement** (s.8(2)) | Providers selected by env config. | No agreements in repo. SMS/WhatsApp/push messages contain access credentials (PIN, pass URL). | Contract requirements; whether credentials should be in third-party messages is also a security design question. |
| 2.15 | **Significant Data Fiduciary / DPIA** (s.10) | Biometric access control across multiple societies. | None assessed. | Could the operator be notified as an SDF (volume, sensitivity)? Is a DPIA/audit/DPO appointment required? |
| 2.16 | **Staff/guard data** (s.7 employment) | Guards and staff are `User`s with society roles. | Employment basis not documented. | Basis for guard/staff processing and notice to them. |
| 2.17 | **Terms / liability** | Terms covers entity, accounts, society operations, hardware-safety disclaimer, data rights, governing law (placeholders). | No limitation of liability, fees, IP, termination, or dispute process; no stored Terms acceptance. | Scope of the full Terms of Service and the signed society agreement (distinct from user-facing Terms). |

### Planned fixes in flight (2026-11-30)

Status: **in progress, not merged**. Nothing below is fixed or verified. Keep every gap open until the branch is merged and the evidence this document asks for has been collected. Facts in sections 0 to 2 describe the current repository; update them when a branch merges.

Branches that may change the facts counsel is reviewing, with questions to raise once merged (no conclusions drawn):

| Branch | Planned change | Possible relevance for counsel |
| --- | --- | --- |
| `fix/infra-backups-pitr` | Encrypted offsite backups; WAL archiving for PITR; restore to scratch DB | Backup location and processor (sections 0 and 1.2); how long erased data persists in dumps and WAL archives against the erasure and retention rows; cross-border position of the offsite store |
| `fix/infra-tls-alerting` | Alertmanager webhook and email receiver from secrets | Whether alert payloads or emails carry personal data, and who receives them |
| `fix/admin-gaps` | Resident approval; platform-admin invite with TOTP; outage backfill | Approval as a step in onboarding residents; platform-admin access to personal data; manual backfill entries that may contain visitor details |
| `feat/guard-open-gate` | Explicit audited Open gate button | A new audit record that names the acting guard (retention) |
| `fix/edge-alerts` | SecurityAlerts for edge audit, output, clock and rejected errors | Alert row retention (open item 6 in the checklist) |
| `feat/edge-hardware-adapters` | Modbus TCP and HTTP relay actuation, dry-contact inputs | Not expected to change personal-data handling; confirm with Eng |

**Product decisions (recorded 2026-11-30):** guards get an explicit, audited Open gate button (manual fallback stays); the per-point fire-release flag defaults to off and needs fire-safety sign-off (not a legal matter); alert paging is a generic webhook plus email receiver.

## 3. Placeholders to replace

All `[PLACEHOLDER: ...]` text is literal JSX. Replacement values are **[TO FILL]** by the operator unless noted.

### 3.1 `apps/web/app/privacy/page.tsx`

| Line | Placeholder | Replace with |
| --- | --- | --- |
| 37, 54, 55 | `[PLACEHOLDER: Legal Entity Name]` | Registered legal name of operator (same string in all three) |
| 38 | `[PLACEHOLDER: Registered Address]` | Registered office address as in incorporation documents |
| 39 | `[PLACEHOLDER: CIN / Registration Number]` | CIN or equivalent registration number |
| 42, 147 | `[PLACEHOLDER: Grievance Officer Name]` | Designated grievance officer (named person or designation, per counsel) |
| 43, 148 | `[PLACEHOLDER: Grievance Officer Email]` | Monitored grievance mailbox |
| 44 | `[PLACEHOLDER: Grievance Officer Phone and Postal Address]` | Contact phone and postal address |
| 45 | `[PLACEHOLDER: Support Email]` | Support mailbox |

Also on this page (not placeholders, need counsel edit): the amber "Open Question for Legal Counsel" notice (lines 49-58, the fiduciary/processor split must be replaced with the settled position), version label "Notice Version 2026-11-30-draft-1" (line 22), title "(DPDP Act 2023 Draft)" (line 23), the Draft banner (line 17), and the missing topics in table row 2.2. No stated grievance response time exists on the page, so a turnaround must be added.

### 3.2 `apps/web/app/terms/page.tsx`

| Line | Placeholder | Replace with |
| --- | --- | --- |
| 37, 49 | `[PLACEHOLDER: Legal Entity Name]` | As above |
| 38 | `[PLACEHOLDER: Registered Address]` | As above |
| 39 | `[PLACEHOLDER: CIN / Registration Number]` | As above |
| 40 | `[PLACEHOLDER: Support Email]` | As above |
| 92 | `[PLACEHOLDER: Grievance Officer Name]` / `[PLACEHOLDER: Grievance Officer Email]` | As in privacy page |
| 94 | `[PLACEHOLDER: Governing Jurisdiction / Courts]` | City/state of courts chosen by counsel (text already says "Laws of India, subject to courts at ...") |

Also: Open Question notice (lines 44-52), Draft banner (line 17), version label (line 22), title "(Draft)" (line 23), body text "These draft Terms" (line 36).

### 3.3 `apps/edge-connector/src/config.ts`

There is **no legal placeholder** in this file. The `PLACEHOLDER` constant (`'VERIFY_ON_SITE'`, line 7) is a site-installation marker: `parseConfig` rejects any config value still equal to it (lines 128-131, 279). It marks vendor database names, SQL, and method codes that an installer must confirm on site (see `apps/edge-connector/examples/*.json`). It is out of scope for legal go-live; the connector has no company name, address or grievance fields. Edge installs still carry the data-protection considerations in section 1.1 (local journal and offline cache).

### 3.4 Other places that carry the draft state

| File | What | Note |
| --- | --- | --- |
| `apps/web/components/legal-footer.tsx:28` | "Draft — requires legal review before publication" shown in footer on every page that renders `LegalFooter` (privacy, terms, login, register per e2e) | Remove with the banners |
| `apps/api/src/privacy/privacy-policy.ts:3` | `PRIVACY_NOTICE_VERSION = '2026-11-30-draft-1'` | API rejects registration unless client sends exactly this string (`registration.dto.ts:48`); mobile reads it from `GET /public/privacy-notice` |
| `apps/web/features/user-registration/user-registration-form.tsx:12` | Hard-coded copy of the same version | Must match API; shown to user at line 324 |
| `apps/api/src/privacy/privacy-policy.ts:4`, `apps/web/components/resident-privacy.tsx:10` | `BIOMETRIC_NOTICE_VERSION = '2026-11-30-biometric-1'` | Not labeled draft, but the consent wording needs counsel sign-off; if the wording changes, bump both |
| `apps/api/test/privacy.spec.ts:244` | Literal `'2026-11-30-draft-1'` in a fixture | Does not need to change for a bump, but check it still reflects intent |
| `docs/RELEASE_READINESS.md:59,78` | States pages are drafts; 24 Chromium tests | Update after go-live (this brief did not edit it) |

## 4. Go-live checklist

Owners: **Counsel** = external/in-house lawyer, **Ops** = operator business owner, **Eng** = engineering, **QA** = release owner.

| # | Action | Owner | Done |
| --- | --- | --- | --- |
| 1 | Provide company legal name, CIN, registered address, support email (section 3) | Ops | [ ] |
| 2 | Designate and publish grievance officer: name, email, phone, postal address, response time | Ops + Counsel | [ ] |
| 3 | Decide fiduciary/processor allocation (2.1); write society agreement and DPA | Counsel | [ ] |
| 4 | Decide governing law/courts text for Terms | Counsel | [ ] |
| 5 | Fill the "live providers" and "hosting/backup location" cells in sections 0 and 1.2; confirm cross-border position | Ops + Counsel | [ ] |
| 6 | Confirm statutory retention for each category; decide purge for audit/alert/notification rows; adjust env defaults if needed | Counsel + Eng | [ ] |
| 7 | Decide children policy and consent mechanism (2.11) | Counsel | [ ] |
| 8 | Decide visitor notice mechanism (2.3) | Counsel + Eng | [ ] |
| 9 | Approve biometric consent wording (2.4) | Counsel | [ ] |
| 10 | Write breach-response procedure and add to RUNBOOK (2.9) | Ops + Counsel | [ ] |
| 11 | Decide re-acknowledgement for existing users and whether a Terms acceptance record is needed (2.5, 2.17) | Counsel + Eng | [ ] |
| 12 | Edit `privacy/page.tsx`, `terms/page.tsx`: replace each placeholder in section 3, delete the "Open Question for Legal Counsel" notices, rewrite as final text | Eng (counsel approves text) | [ ] |
| 13 | Remove the Draft banner from both pages (line 17) and from `legal-footer.tsx:28`; remove "Draft" from titles (line 23) and body text | Eng | [ ] |
| 14 | Set final `PRIVACY_NOTICE_VERSION` in `privacy-policy.ts` and the web form copy together; confirm mobile shows the new version via the API; note that old shipped clients sending the old string will fail registration until upgraded | Eng | [ ] |
| 15 | Update `apps/web/e2e/legal.spec.ts` (below) | Eng | [ ] |
| 16 | Search for leftovers: `rg "PLACEHOLDER:\|Draft — requires\|draft-1\|Open Question for Legal Counsel" apps docs` returns nothing except intended history | QA | [ ] |
| 17 | Run `pnpm --filter @societyos/web test:e2e` and `pnpm --filter @societyos/api test`, then lint/type-check/build; record results in RELEASE_READINESS.md | QA | [ ] |
| 18 | Update RELEASE_READINESS.md lines 59 and 78 and DATA_INVENTORY.md "Open Questions" with outcomes | Eng | [ ] |

### 4.1 E2E test that must change: `apps/web/e2e/legal.spec.ts`

The spec currently asserts the draft state and will **fail** once placeholders and the banner are removed:

| Line | Current assertion | Why it breaks | Change to |
| --- | --- | --- | --- |
| 4 | Test title "...marked as a draft" | Misleading | "is accessible from registration" |
| 8 | `getByText('Draft — requires legal review before publication')` is visible | Banner and footer removed | Assert the draft text is **not** present (`toHaveCount(0)`) |
| 9 | `getByText(/\[PLACEHOLDER:/)` is visible | Placeholders removed | Assert `/\[PLACEHOLDER:/` count is 0 (guards against regressions); optionally assert the legal entity name and grievance email appear (use the final values) |
| 16 | `getByText(/Open Question for Legal Counsel/)` is visible (login footer click-through, both pages) | Open Question notice removed | Replace with a stable assertion, such as the page heading or the grievance officer section |

Keep the link-navigation checks (lines 6-7, 13-15). Other web e2e specs do not reference the draft strings (grep of `apps/web/e2e`, `apps/api/test`). `registration-and-relatives.spec.ts` posts to `/register` with mocked routes and does not assert the version string, but rerun it after the version bump.

## 5. Not verified by this review

- No legal sources were consulted; Act and Rules text, commencement dates and section numbers were not checked.
- No live deployment, provider account, hosting region, DPA, backup location, or log retention was inspected.
- Claims in `/privacy` that this review did not trace in code: "all sessions and access are revoked immediately upon execution", society-admin export scope. Counsel should ask Eng to confirm before publication (tests exist: `apps/api/test/e2e/privacy.e2e-spec.ts`).
- Runtime behaviour was not exercised; findings come from reading code and docs.
