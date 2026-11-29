import Link from 'next/link';
import { LegalFooter } from '@/components/legal-footer';

export default function TermsPage() {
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
          <div className="context-label">SocietyOS Legal Draft · Terms Version 2026-11-30-draft-1</div>
          <h1 className="page-title" style={{ marginTop: 4 }}>Terms of Service (Draft)</h1>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Link href="/register" className="btn btn-small">Registration</Link>
          <Link href="/login" className="btn btn-small">Sign in</Link>
        </div>
      </div>

      <section className="panel" style={{ marginTop: 20 }}>
        <div className="panel-body stack" style={{ gap: 18, lineHeight: 1.65 }}>
          <div>
            <h2 className="panel-title">1. Contracting Entity &amp; Scope</h2>
            <p className="small muted" style={{ marginTop: 6 }}>
              These draft Terms govern access to SocietyOS operated by{' '}
              <strong>[PLACEHOLDER: Legal Entity Name]</strong>, located at{' '}
              <strong>[PLACEHOLDER: Registered Address]</strong> (CIN/Registration:{' '}
              <strong>[PLACEHOLDER: CIN / Registration Number]</strong>; Support:{' '}
              <strong>[PLACEHOLDER: Support Email]</strong>).
            </p>
          </div>

          <div className="notice" style={{ borderColor: 'var(--amber)' }}>
            <div>
              <strong>Open Question for Legal Counsel (Fiduciary / Processor Allocation):</strong>{' '}
              Counsel must finalize the contractual allocation of Digital Personal Data Protection Act, 2023 obligations
              between each subscribing Residential Society (RWA / Managing Committee) and{' '}
              [PLACEHOLDER: Legal Entity Name], including data processing addenda, breach notification SLAs, and
              cross-society user account ownership.
            </div>
          </div>

          <div>
            <h2 className="panel-title">2. Accounts, Approval &amp; Gate Credentials</h2>
            <ul className="small" style={{ marginTop: 8, paddingLeft: 20, display: 'grid', gap: 6 }}>
              <li>
                Resident self-registrations remain in <code>PENDING_APPROVAL</code> status until verified and linked to
                a flat by the society administrator.
              </li>
              <li>
                Residents and staff are responsible for safeguarding account credentials, multi-factor authentication
                tokens, and time-limited visitor PIN/QR passes issued for their flat.
              </li>
              <li>
                Biometric terminal enrollment is optional and strictly conditioned on explicit, revocable consent as
                described in the <Link href="/privacy" style={{ color: 'var(--primary)', fontWeight: 600 }}>Privacy Notice</Link>.
              </li>
            </ul>
          </div>

          <div>
            <h2 className="panel-title">3. Society Operations, Billing &amp; Hardware Safety</h2>
            <ul className="small" style={{ marginTop: 8, paddingLeft: 20, display: 'grid', gap: 6 }}>
              <li>
                Society circulars, polls, maintenance tickets, amenity bookings, invoices, and expense ledgers are
                managed by the respective society&apos;s authorized administrators.
              </li>
              <li>
                Physical boom barriers, sliding gates, and door locks rely on local controller interlocks and on-site
                security oversight; SocietyOS does not replace physical safety protocols.
              </li>
            </ul>
          </div>

          <div>
            <h2 className="panel-title">4. Data Rights, Termination &amp; Governing Law</h2>
            <p className="small muted" style={{ marginTop: 6 }}>
              Users may export their personal data, correct profile fields, withdraw biometric consent, or request
              account erasure (subject to the default 7-day cooling-off period and administrator approval) as detailed in
              the <Link href="/privacy" style={{ color: 'var(--primary)', fontWeight: 600 }}>Privacy Notice</Link>.
              Grievance Contact: [PLACEHOLDER: Grievance Officer Name] ([PLACEHOLDER: Grievance Officer Email]).
              Governing Law &amp; Jurisdiction: Laws of India, subject to courts at{' '}
              <strong>[PLACEHOLDER: Governing Jurisdiction / Courts]</strong>.
            </p>
          </div>
        </div>
      </section>

      <LegalFooter />
    </main>
  );
}
