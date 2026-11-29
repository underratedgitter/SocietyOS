import Link from 'next/link';
import { LegalFooter } from '@/components/legal-footer';

export default function PrivacyPage() {
  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: '32px 20px 48px' }}>
      <div
        role="status"
        className="notice"
        style={{
          marginBottom: 24,
          borderColor: 'var(--amber)',
          background: 'rgba(217, 119, 6, 0.12)',
          fontWeight: 600,
        }}
      >
        Draft — requires legal review before publication
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div className="context-label">SocietyOS Legal Draft · Notice Version 2026-11-30-draft-1</div>
          <h1 className="page-title" style={{ marginTop: 4 }}>Privacy Notice (DPDP Act 2023 Draft)</h1>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Link href="/register" className="btn btn-small">Registration</Link>
          <Link href="/login" className="btn btn-small">Sign in</Link>
        </div>
      </div>

      <section className="panel" style={{ marginTop: 20 }}>
        <div className="panel-body stack" style={{ gap: 18, lineHeight: 1.65 }}>
          <div>
            <h2 className="panel-title">1. Entity &amp; Grievance Contact</h2>
            <p className="small muted" style={{ marginTop: 6 }}>
              This notice covers personal data processed on the SocietyOS platform operated by{' '}
              <strong>[PLACEHOLDER: Legal Entity Name]</strong>, having its registered office at{' '}
              <strong>[PLACEHOLDER: Registered Address]</strong> (CIN/Registration:{' '}
              <strong>[PLACEHOLDER: CIN / Registration Number]</strong>).
            </p>
            <p className="small muted" style={{ marginTop: 6 }}>
              <strong>Grievance Officer:</strong> [PLACEHOLDER: Grievance Officer Name] · Email:{' '}
              [PLACEHOLDER: Grievance Officer Email] · Phone / Postal Address:{' '}
              [PLACEHOLDER: Grievance Officer Phone and Postal Address] · Support:{' '}
              [PLACEHOLDER: Support Email].
            </p>
          </div>

          <div className="notice" style={{ borderColor: 'var(--amber)' }}>
            <div>
              <strong>Open Question for Legal Counsel (Fiduciary vs. Processor Role):</strong>{' '}
              Under the Digital Personal Data Protection Act, 2023, counsel must confirm whether each participating
              Residential Welfare Association / Housing Society acts as the sole <em>Data Fiduciary</em> and{' '}
              [PLACEHOLDER: Legal Entity Name] acts solely as its <em>Data Processor</em>, or whether{' '}
              [PLACEHOLDER: Legal Entity Name] acts as an independent or joint Data Fiduciary for cross-society
              user accounts, authentication sessions, and platform-wide security telemetry.
            </div>
          </div>

          <div>
            <h2 className="panel-title">2. Personal Data Collected &amp; Purposes</h2>
            <ul className="small" style={{ marginTop: 8, paddingLeft: 20, display: 'grid', gap: 6 }}>
              <li>
                <strong>Resident &amp; Staff Profiles:</strong> Name, email address, phone number, password hash,
                MFA settings, society role, and flat membership (<code>OWNER</code>, <code>TENANT</code>,{' '}
                <code>FAMILY</code>) to authenticate accounts, enforce tenant isolation, and manage residence access.
              </li>
              <li>
                <strong>Visitors &amp; Gate Passes:</strong> Visitor name, optional phone number, category, vehicle or
                relation metadata, pass validity window, and hashed 6-digit PIN/QR credentials to authorize perimeter entry.
              </li>
              <li>
                <strong>Access &amp; Device Telemetry:</strong> Gate verification decisions, timestamps, access points,
                controller events, and security alerts to secure the society perimeter and investigate incidents.
              </li>
              <li>
                <strong>Community &amp; Billing Records:</strong> Circulars, maintenance tickets, amenity bookings,
                poll ballots, maintenance invoices/payment references, and society expense entries.
              </li>
              <li>
                <strong>Optional Biometric Access (DPDP Section 6 Explicit Consent):</strong> SHA-256 template hashes /
                encrypted templates and terminal-local user IDs, processed only after explicit resident consent is
                recorded and never stored as raw biometric imagery.
              </li>
              <li>
                <strong>Notifications &amp; Push Tokens:</strong> Push device tokens and transactional message outbox
                entries for visitor arrival approvals and security alerts.
              </li>
            </ul>
          </div>

          <div>
            <h2 className="panel-title">3. Retention &amp; Anonymization Schedule</h2>
            <ul className="small" style={{ marginTop: 8, paddingLeft: 20, display: 'grid', gap: 6 }}>
              <li>
                <strong>Visitor records and passes:</strong> Anonymized and purged <strong>180 days</strong> after pass
                expiry or revocation (configurable via <code>VISITOR_RETENTION_DAYS</code>); visitor pass credentials
                are deleted <strong>30 days</strong> after pass end (<code>CREDENTIAL_RETENTION_DAYS</code>).
              </li>
              <li>
                <strong>Access &amp; device events:</strong> Raw events are retained for <strong>365 days</strong>{' '}
                (<code>EVENT_RETENTION_DAYS</code>), after which device payloads are scrubbed and access events are
                rolled up into non-identifying daily totals.
              </li>
              <li>
                <strong>Sessions &amp; idempotency records:</strong> Expired or revoked sessions are purged after{' '}
                <strong>7 days</strong> (<code>EXPIRED_SESSION_RETENTION_DAYS</code>); expired idempotency records are
                purged immediately upon expiry (<code>EXPIRED_IDEMPOTENCY_RETENTION_DAYS=0</code>); notification PINs
                and QR links are scrubbed after <strong>24 hours</strong>.
              </li>
              <li>
                <strong>Biometric templates &amp; terminal IDs:</strong> Deleted immediately upon consent withdrawal,
                when society residence ends, or upon account erasure (terminal IDs are retired to prevent reuse).
              </li>
              <li>
                <strong>Financial, audit &amp; closed poll records:</strong> Retained in anonymized/tombstoned form
                (<code>[Erased]</code> / null voter link) to preserve society accounting, security accountability, and
                closed poll results.
              </li>
            </ul>
          </div>

          <div>
            <h2 className="panel-title">4. Your Rights &amp; How to Exercise Them</h2>
            <ul className="small" style={{ marginTop: 8, paddingLeft: 20, display: 'grid', gap: 6 }}>
              <li>
                <strong>Right to Access &amp; Portability:</strong> Download a JSON export of your personal data from
                your Resident Portal (<em>My home</em>) or via <code>POST /api/v1/privacy/me/export</code> (excluding
                secrets, hashes, and other individuals&apos; personal data). Society admins may export a resident&apos;s
                data scoped to their society.
              </li>
              <li>
                <strong>Right to Correction:</strong> Update your name, phone number, or email (with password
                confirmation) in your Resident Portal or via <code>PATCH /api/v1/privacy/me/profile</code>.
              </li>
              <li>
                <strong>Right to Erasure:</strong> Request account erasure via your Resident Portal or{' '}
                <code>POST /api/v1/privacy/me/erasure</code>. Requests undergo a default{' '}
                <strong>7-day cooling-off period</strong> (<code>ERASURE_COOLING_OFF_DAYS</code>) and administrator
                approval/execution. All sessions and access are revoked immediately upon execution.
              </li>
              <li>
                <strong>Consent Withdrawal:</strong> Grant or withdraw explicit biometric processing consent at any time
                in your Resident Portal or via <code>DELETE /api/v1/privacy/me/societies/:societyId/biometrics</code>.
              </li>
              <li>
                <strong>Grievance Redressal:</strong> Contact [PLACEHOLDER: Grievance Officer Name] at{' '}
                [PLACEHOLDER: Grievance Officer Email] before escalating to the Data Protection Board of India.
              </li>
            </ul>
          </div>
        </div>
      </section>

      <LegalFooter />
    </main>
  );
}
