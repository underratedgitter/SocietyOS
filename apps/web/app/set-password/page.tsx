'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, ShieldCheck } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { Notice, errorMessage } from '@/components/ui';

/** Where the invite link lands: the token rides in the URL fragment, so it never reaches a server log. */
export default function SetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const value = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
    // A second run (React strict mode in dev) finds the fragment already removed, so keep what was read.
    setToken((previous) => value || previous || '');
    // Keep the secret out of the address bar, history and any shared screenshot.
    if (value) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (newPassword !== confirm) {
      setError('The passwords do not match.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await apiRequest('/api/v1/auth/set-password', {
        method: 'POST',
        body: JSON.stringify({ token, newPassword }),
        skipRefresh: true,
      });
      setDone(true);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-scene" aria-label="Account setup">
        <div className="login-brand">
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <div className="brand-name">SocietyOS</div>
            <span className="brand-sub" style={{ color: 'rgba(242,247,239,.5)' }}>
              Account setup
            </span>
          </div>
        </div>
        <div className="login-copy">
          <h1 className="login-title display" style={{ fontSize: 'clamp(42px, 6vw, 78px)' }}>
            Your key
            <br />
            to the gate.
          </h1>
          <p className="login-lede">
            Your society administrator approved your registration. Choose a password to finish setting up
            your account. The link works once and expires after 48 hours.
          </p>
        </div>
        <div style={{ position: 'relative', zIndex: 1, display: 'flex', gap: 8, alignItems: 'center', color: 'rgba(242,247,239,.55)', fontSize: 11 }}>
          <ShieldCheck size={13} /> Single-use link · hashed at rest
        </div>
      </section>

      <section className="login-panel" aria-label="Set password">
        <div>
          {done ? (
            <>
              <h2 className="login-form-title">
                <CheckCircle2 size={20} aria-hidden="true" /> Password set
              </h2>
              <p className="login-form-sub">You can now sign in with your email and the new password.</p>
              <Link href="/login" className="btn btn-primary" style={{ minHeight: 42 }}>
                Go to sign in
              </Link>
            </>
          ) : token === '' ? (
            <>
              <h2 className="login-form-title">This link is incomplete</h2>
              <p className="login-form-sub">
                Open the link from your invitation exactly as it was sent. If it no longer works, ask your
                society administrator to send a new one.
              </p>
              <Link href="/login" className="btn" style={{ minHeight: 42 }}>
                Back to sign in
              </Link>
            </>
          ) : (
            <>
              <h2 className="login-form-title">Set your password</h2>
              <p className="login-form-sub">Use at least 12 characters; a phrase works well.</p>
              <form onSubmit={onSubmit} className="stack" noValidate>
                {error ? <Notice danger>{error}</Notice> : null}
                <div className="field">
                  <label className="label" htmlFor="new-password">
                    New password
                  </label>
                  <input
                    className="input"
                    id="new-password"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                  />
                  <span className="hint">At least 12 characters. Avoid names and shared phrases.</span>
                </div>
                <div className="field">
                  <label className="label" htmlFor="confirm-password">
                    Confirm password
                  </label>
                  <input
                    className="input"
                    id="confirm-password"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={confirm}
                    onChange={(event) => setConfirm(event.target.value)}
                  />
                </div>
                <button className="btn btn-primary" type="submit" disabled={submitting || token === null} style={{ minHeight: 42 }}>
                  <KeyRound size={15} />
                  {submitting ? 'Saving…' : 'Set password'}
                </button>
              </form>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
