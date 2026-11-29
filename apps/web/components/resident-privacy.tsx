'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { Badge, Notice, errorMessage } from './ui';
import { useSession } from './session-provider';

const BIOMETRIC_NOTICE_VERSION = '2026-11-30-biometric-1';

interface BiometricConsentRecord {
  societyId: string;
  userId: string;
  version: string;
  grantedAt: string;
  withdrawnAt: string | null;
}

interface ErasureRequestRecord {
  id: string;
  requestedAt: string;
  eligibleAt: string;
  approvedAt: string | null;
  completedAt: string | null;
}

export function ResidentPrivacySection({
  societyId,
  timezone,
  onNotify,
}: {
  societyId: string;
  timezone?: string;
  onNotify: (message: string, error?: boolean) => void;
}) {
  const { session, reload } = useSession();
  const [consent, setConsent] = useState<BiometricConsentRecord | null>(null);
  const [erasure, setErasure] = useState<ErasureRequestRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const [name, setName] = useState(session?.user.name ?? '');
  const [phone, setPhone] = useState(session?.user.phone ?? '');

  useEffect(() => {
    setName(session?.user.name ?? '');
    setPhone(session?.user.phone ?? '');
  }, [session?.user.name, session?.user.phone]);

  const loadPrivacyState = useCallback(async () => {
    if (!societyId) return;
    setLoading(true);
    try {
      const [bio, req] = await Promise.all([
        apiRequest<BiometricConsentRecord | null>(`/api/v1/privacy/me/societies/${societyId}/biometrics`),
        apiRequest<ErasureRequestRecord | null>('/api/v1/privacy/me/erasure'),
      ]);
      setConsent(bio);
      setErasure(req);
      setError('');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [societyId]);

  useEffect(() => {
    void loadPrivacyState();
  }, [loadPrivacyState]);

  const hasActiveConsent = Boolean(consent && !consent.withdrawnAt);

  async function toggleBiometricConsent(grant: boolean) {
    if (!grant && !window.confirm('Withdraw biometric consent? Your enrolled templates and terminal IDs for this society will be deleted immediately.')) {
      return;
    }
    setBusy('biometrics');
    setError('');
    try {
      const updated = await apiRequest<BiometricConsentRecord | null>(
        `/api/v1/privacy/me/societies/${societyId}/biometrics`,
        grant
          ? { method: 'POST', body: JSON.stringify({ noticeVersion: BIOMETRIC_NOTICE_VERSION }) }
          : { method: 'DELETE' },
      );
      setConsent(updated);
      onNotify(grant ? 'Biometric consent recorded' : 'Biometric consent withdrawn and biometric data deleted');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy('profile');
    setError('');
    try {
      await apiRequest('/api/v1/privacy/me/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name: name.trim(),
          phone: phone.trim() ? phone.trim() : null,
        }),
      });
      await reload();
      onNotify('Profile corrected');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function downloadExport() {
    setBusy('export');
    setError('');
    try {
      const data = await apiRequest<Record<string, unknown>>('/api/v1/privacy/me/export', { method: 'POST' });
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'societyos-personal-data.json';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      onNotify('Personal data export downloaded');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function submitErasure() {
    if (!window.confirm('Request account erasure? After a 7-day cooling-off period and administrator approval, your personal data will be erased or anonymized and all access revoked.')) {
      return;
    }
    setBusy('erasure');
    setError('');
    try {
      const req = await apiRequest<ErasureRequestRecord>('/api/v1/privacy/me/erasure', { method: 'POST' });
      setErasure(req);
      onNotify('Account erasure request submitted');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="section-gap split">
      <div className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Biometric Consent (DPDP Section 6)</h2>
          <Badge tone={hasActiveConsent ? 'online' : 'neutral'}>
            {loading ? 'Checking…' : hasActiveConsent ? 'Consent Active' : 'Not Consented'}
          </Badge>
        </div>
        <div className="panel-body stack" style={{ gap: 12 }}>
          {error ? <Notice danger>{error}</Notice> : null}
          <p className="small muted">
            Biometric templates and terminal IDs are processed only with your explicit consent (notice{' '}
            <code>{BIOMETRIC_NOTICE_VERSION}</code>). Withdrawing consent immediately deletes stored templates,
            retires your terminal ID, and queues removal from gate readers.
          </p>
          {consent ? (
            <div className="tiny muted">
              Granted: {formatDateTime(consent.grantedAt, timezone)}
              {consent.withdrawnAt ? ` · Withdrawn: ${formatDateTime(consent.withdrawnAt, timezone)}` : ''}
            </div>
          ) : null}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {hasActiveConsent ? (
              <button
                type="button"
                className="btn btn-small btn-danger"
                disabled={busy !== null}
                onClick={() => void toggleBiometricConsent(false)}
              >
                <ShieldAlert size={14} />
                {busy === 'biometrics' ? 'Withdrawing…' : 'Withdraw Biometric Consent'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-small btn-primary"
                disabled={busy !== null}
                onClick={() => void toggleBiometricConsent(true)}
              >
                <ShieldCheck size={14} />
                {busy === 'biometrics' ? 'Recording…' : 'Grant Biometric Consent'}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Data Principal Rights</h2>
          <span className="small muted">DPDP Act 2023</span>
        </div>
        <div className="panel-body stack" style={{ gap: 14 }}>
          <form onSubmit={saveProfile} className="stack" style={{ gap: 10 }}>
            <div className="form-grid">
              <div className="field">
                <label className="label" htmlFor="privacy-name">Full Name</label>
                <input
                  id="privacy-name"
                  className="input"
                  minLength={2}
                  maxLength={100}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="privacy-phone">Phone Number</label>
                <input
                  id="privacy-phone"
                  className="input"
                  maxLength={20}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+91 98765 43210"
                />
              </div>
            </div>
            <div>
              <button type="submit" className="btn btn-small" disabled={busy !== null}>
                {busy === 'profile' ? 'Saving…' : 'Save Profile Corrections'}
              </button>
            </div>
          </form>

          <div className="hr" />

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-small"
              disabled={busy !== null}
              onClick={() => void downloadExport()}
            >
              <Download size={14} />
              {busy === 'export' ? 'Preparing JSON…' : 'Download My Data (JSON)'}
            </button>

            {!erasure ? (
              <button
                type="button"
                className="btn btn-small btn-danger"
                disabled={busy !== null}
                onClick={() => void submitErasure()}
              >
                <Trash2 size={14} />
                {busy === 'erasure' ? 'Submitting…' : 'Request Account Erasure'}
              </button>
            ) : null}
          </div>

          {erasure ? (
            <div className="notice">
              <span>
                <strong>Erasure Request Pending:</strong> Requested{' '}
                {formatDateTime(erasure.requestedAt, timezone)}. Eligible after cooling-off on{' '}
                {formatDateTime(erasure.eligibleAt, timezone)}
                {erasure.approvedAt ? ` · Approved ${formatDateTime(erasure.approvedAt, timezone)}` : ' · Awaiting administrator approval'}.
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
