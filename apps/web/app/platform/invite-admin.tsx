'use client';

import { useState, type FormEvent } from 'react';
import { CredentialReveal, Modal, Notice, errorMessage } from '@/components/ui';
import { apiRequest } from '@/lib/api';
import { formatDateTime } from '@/lib/format';

export function InvitePlatformAdmin({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [invite, setInvite] = useState<{ link: string; expiresAt: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { token, expiresAt } = await apiRequest<{ token: string; expiresAt: string }>('/api/v1/auth/platform-admin-invites', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), email: email.trim(), code }),
        skipRefresh: true,
      });
      const link = new URL('/platform/invite', window.location.origin);
      link.hash = token;
      setInvite({ link: link.toString(), expiresAt });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setCode('');
      setBusy(false);
    }
  }

  return (
    <Modal title="Invite a platform administrator" onClose={() => { if (!busy) onClose(); }}>
      {invite ? (
        <CredentialReveal
          rows={[{ label: 'Single-use invitation link', value: invite.link }]}
          note={`Share privately with ${email.trim()}. This link expires ${formatDateTime(invite.expiresAt)}.`}
        />
      ) : (
        <form className="stack" onSubmit={submit}>
          <div className="field">
            <label htmlFor="platform-invite-name">Name</label>
            <input id="platform-invite-name" minLength={2} maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="platform-invite-email">Email</label>
            <input id="platform-invite-email" type="email" maxLength={254} required value={email} onChange={(event) => setEmail(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="platform-invite-code">Fresh authenticator code</label>
            <input id="platform-invite-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(event) => setCode(event.target.value)} />
            <p className="hint">If you just used a code to sign in, wait for the next one.</p>
          </div>
          {error ? <Notice danger>{error}</Notice> : null}
          <button className="btn btn-primary" type="submit" disabled={busy}>Create invitation</button>
        </form>
      )}
    </Modal>
  );
}
