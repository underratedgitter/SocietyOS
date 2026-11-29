'use client';

import { useState, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Notice, errorMessage } from '@/components/ui';
import { apiRequest } from '@/lib/api';

export type MfaChallenge = {
  mfaRequired: true;
  challenge: string;
} & ({ mode: 'verify' } | { mode: 'enroll'; manualKey: string; otpauthUri: string });

export function MfaStep({
  challenge, onComplete, onCancel, allowRecoveryCode = true,
}: {
  challenge: MfaChallenge;
  onComplete: () => Promise<void>;
  onCancel: () => void;
  allowRecoveryCode?: boolean;
}) {
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const enrolling = challenge.mode === 'enroll';
  const appCodeOnly = enrolling || !allowRecoveryCode;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const result = await apiRequest<{ recoveryCodes?: string[] }>('/api/v1/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ challenge: challenge.challenge, code: code.trim() }),
        skipRefresh: true,
      });
      setCode('');
      if (result.recoveryCodes) {
        setRecoveryCodes(result.recoveryCodes);
      } else {
        await onComplete();
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  if (recoveryCodes) {
    return (
      <div className="stack">
        <h2 className="login-form-title">Save your recovery codes</h2>
        <p>Store these codes somewhere safe. Each code can be used once if you lose access to your authenticator.</p>
        <ul aria-label="Recovery codes">
          {recoveryCodes.map((recovery) => <li key={recovery}><code>{recovery}</code></li>)}
        </ul>
        <button className="btn btn-primary" type="button" onClick={() => void onComplete()}>
          Continue
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="stack">
      <h2 className="login-form-title">{enrolling ? 'Set up two-step verification' : 'Two-step verification'}</h2>
      {challenge.mode === 'enroll' ? (
        <>
          <p>Scan this QR code with your authenticator app or enter the setup key manually.</p>
          <QRCodeSVG value={challenge.otpauthUri} size={176} marginSize={4} title="Authenticator setup QR code" />
          <div className="field">
            <label className="label" htmlFor="mfa-setup-key">Setup key</label>
            <input className="input" id="mfa-setup-key" value={challenge.manualKey} readOnly />
          </div>
        </>
      ) : (
        <p>{allowRecoveryCode
          ? 'Enter a code from your authenticator app or one of your recovery codes.'
          : 'Enter a code from your authenticator app.'}</p>
      )}
      {error ? <Notice danger>{error}</Notice> : null}
      <div className="field">
        <label className="label" htmlFor="mfa-code">Verification code</label>
        <input
          className="input"
          id="mfa-code"
          autoComplete="one-time-code"
          autoCapitalize="none"
          spellCheck={false}
          inputMode={appCodeOnly ? 'numeric' : 'text'}
          maxLength={appCodeOnly ? 6 : 22}
          pattern={appCodeOnly ? '[0-9]{6}' : '(?:[0-9]{6}|[A-Za-z0-9_\\-]{22})'}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          required
          autoFocus
        />
      </div>
      <button className="btn btn-primary" type="submit" disabled={submitting}>
        {submitting ? 'Verifying…' : 'Verify code'}
      </button>
      <button className="btn" type="button" onClick={onCancel} disabled={submitting}>Start over</button>
    </form>
  );
}
