'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { homeFor, useSession } from '@/components/session-provider';
import { errorMessage, Notice } from '@/components/ui';
import { apiRequest } from '@/lib/api';
import { MfaStep, type MfaChallenge } from '../mfa-step';

type CallbackResponse = MfaChallenge | { linked: true } | { expiresIn: number };

export default function OidcCallbackPage() {
  const router = useRouter();
  const { session, reload } = useSession();
  const started = useRef(false);
  const [challenge, setChallenge] = useState<MfaChallenge>();
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!complete) return;
    if (session) {
      router.replace(session.user.mustChangePassword ? '/change-password' : homeFor(session));
    } else {
      setError('The session could not be established. Sign in again.');
    }
  }, [complete, router, session]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    window.history.replaceState(null, '', '/login/oidc');
    const read = (name: string) => params.getAll(name).length === 1 ? params.get(name) : undefined;
    void apiRequest<CallbackResponse>('/api/v1/auth/oidc/callback', {
      method: 'POST',
      body: JSON.stringify({ code: read('code'), state: read('state'), issuer: read('iss'), error: read('error') }),
      skipRefresh: true,
      referrerPolicy: 'no-referrer',
    }).then(async (result) => {
      if ('linked' in result) {
        router.replace('/account');
      } else if ('mfaRequired' in result) {
        setChallenge(result);
      } else {
        await reload();
        setComplete(true);
      }
    }).catch((caught: unknown) => setError(errorMessage(caught)));
  }, [reload, router]);

  return (
    <main className="login-shell">
      <section className="login-panel" aria-label="Single sign-on">
        {challenge && !error ? (
          <MfaStep
            challenge={challenge}
            allowRecoveryCode={false}
            onComplete={async () => { await reload(); setComplete(true); }}
            onCancel={() => router.replace('/login')}
          />
        ) : error ? (
          <div className="stack">
            <h1 className="login-form-title">Single sign-on</h1>
            <Notice danger>{error}</Notice>
            <Link href={session ? '/account' : '/login'}>{session ? 'Back to account' : 'Back to sign in'}</Link>
          </div>
        ) : <p role="status">Completing single sign-on…</p>}
      </section>
    </main>
  );
}
