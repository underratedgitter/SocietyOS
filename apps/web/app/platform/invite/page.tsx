'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Notice, errorMessage } from '@/components/ui';
import { apiRequest } from '@/lib/api';

export default function AcceptPlatformInvitePage() {
  const capturedFragment = useRef(false);
  const [token, setToken] = useState<string>();
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (capturedFragment.current) return;
    capturedFragment.current = true;
    const fragment = window.location.hash.slice(1);
    setToken(fragment);
    if (fragment) window.history.replaceState(window.history.state, '', window.location.pathname);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await apiRequest<{ email: string }>('/api/v1/auth/platform-admin-invites/accept', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
        skipRefresh: true,
      });
      setEmail(result.email);
      setToken('');
      setPassword('');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="content">
      <section className="panel" style={{ maxWidth: 480, margin: '2rem auto' }}>
        <div className="panel-head"><h1 className="panel-title">Platform administrator invitation</h1></div>
        <div className="panel-body stack">
          {email ? (
            <>
              <p>Sign in as <strong>{email}</strong> and set up your authenticator app to finish.</p>
              <Link href="/login" className="btn btn-primary">Sign in</Link>
            </>
          ) : token === undefined ? (
            <p className="muted">Loading invitation…</p>
          ) : /^[A-Za-z0-9_-]{43}$/.test(token) ? (
            <form className="stack" onSubmit={submit}>
              <div className="field">
                <label htmlFor="invite-password">Choose a password</label>
                <input id="invite-password" type="password" autoComplete="new-password" minLength={12} maxLength={72} required value={password} onChange={(event) => setPassword(event.target.value)} />
                <p className="hint">Use at least 12 characters.</p>
              </div>
              {error ? <Notice danger>{error}</Notice> : null}
              <button className="btn btn-primary" type="submit" disabled={busy}>Accept invitation</button>
            </form>
          ) : (
            <Notice danger>Open the full invitation link from your platform administrator.</Notice>
          )}
        </div>
      </section>
    </main>
  );
}
