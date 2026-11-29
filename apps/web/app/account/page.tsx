'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { homeFor, useSession } from '@/components/session-provider';
import { LoadingScreen, Notice, errorMessage } from '@/components/ui';
import { apiRequest } from '@/lib/api';
import { beginOidc, loadOidcConfig, type OidcConfig } from '@/lib/oidc';

interface LinkedIdentity {
  id: string;
  issuer: string;
  email: string;
}

const IDENTITIES_PATH = '/api/v1/auth/oidc/identities';

export default function AccountPage() {
  const router = useRouter();
  const { loading, session } = useSession();
  const [config, setConfig] = useState<OidcConfig>();
  const [identities, setIdentities] = useState<LinkedIdentity[]>();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loading) return;
    if (!session || session.user.mustChangePassword) {
      router.replace(session ? '/change-password' : '/login');
      return;
    }
    void Promise.all([loadOidcConfig(), apiRequest<LinkedIdentity[]>(IDENTITIES_PATH)])
      .then(([settings, accounts]) => { setConfig(settings); setIdentities(accounts); })
      .catch((caught: unknown) => setError(errorMessage(caught)));
  }, [loading, router, session]);

  async function link(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await beginOidc(password);
      setPassword('');
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }

  async function unlink(id: string) {
    setBusy(true);
    setError('');
    try {
      await apiRequest(`${IDENTITIES_PATH}/${id}`, { method: 'DELETE' });
      setIdentities((current) => current?.filter((identity) => identity.id !== id));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  if (loading || !session || session.user.mustChangePassword) return <LoadingScreen />;

  return (
    <main className="login-panel">
      <div className="stack">
        <Link href={homeFor(session)}>Back to workspace</Link>
        <h1 className="login-form-title">Account</h1>
        <section className="stack" aria-labelledby="linked-identities">
          <h2 id="linked-identities">Linked identities</h2>
          {error ? <Notice danger>{error}</Notice> : null}
          {identities?.length === 0 ? <p>No identities linked.</p> : null}
          {identities?.length ? (
            <ul className="stack">
              {identities.map((identity) => (
                <li key={identity.id}>
                  <p>{identity.email} · {identity.issuer}</p>
                  <button type="button" className="btn" disabled={busy} onClick={() => void unlink(identity.id)}>
                    Unlink {identity.email}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {config?.enabled ? (
            <form className="stack" onSubmit={link}>
              <div className="field">
                <label htmlFor="link-password" className="label">Current password</label>
                <input
                  id="link-password" className="input" type="password" autoComplete="current-password"
                  required minLength={8} maxLength={128}
                  value={password} onChange={(event) => setPassword(event.target.value)}
                />
              </div>
              <button className="btn btn-primary" type="submit" disabled={busy}>Link {config.displayName}</button>
            </form>
          ) : null}
        </section>
      </div>
    </main>
  );
}
