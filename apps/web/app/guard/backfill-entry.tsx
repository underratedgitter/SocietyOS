'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Modal, Notice, errorMessage } from '@/components/ui';
import { apiRequest } from '@/lib/api';
import type { AccessPoint } from '@/lib/types';

export function BackfillEntry({
  societyId, accessPoints, onClose, onSaved,
}: {
  societyId: string;
  accessPoints: AccessPoint[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [accessPointId, setAccessPointId] = useState(accessPoints[0]?.id ?? '');
  const [occurredAt, setOccurredAt] = useState('');
  const [logReference, setLogReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lastAttempt = useRef<{ key: string; requestId: string }>(undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const time = new Date(occurredAt);
    if (!accessPointId || !Number.isFinite(time.getTime()) || !logReference.trim()) {
      setError('Enter the time, gate, and paper log reference.');
      return;
    }
    const entry = { accessPointId, occurredAt: time.toISOString(), logReference: logReference.trim() };
    const key = JSON.stringify(entry);
    if (lastAttempt.current?.key !== key) lastAttempt.current = { key, requestId: crypto.randomUUID() };

    setBusy(true);
    setError('');
    try {
      await apiRequest(`/api/v1/societies/${societyId}/access-events/backfill`, {
        method: 'POST',
        body: JSON.stringify({ ...entry, requestId: lastAttempt.current.requestId }),
      });
      onSaved();
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }

  return (
    <Modal title="Record outage entry" onClose={() => { if (!busy) onClose(); }}>
      <form className="stack" onSubmit={submit}>
        <p className="small muted">Record an entry that already happened using the paper log reference.</p>
        <div className="field">
          <label htmlFor="backfill-gate">Gate</label>
          <select id="backfill-gate" value={accessPointId} onChange={(event) => setAccessPointId(event.target.value)} required>
            {accessPoints.map((gate) => <option key={gate.id} value={gate.id}>{gate.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="backfill-occurred-at">Entry time ({Intl.DateTimeFormat().resolvedOptions().timeZone})</label>
          <input id="backfill-occurred-at" type="datetime-local" step={1} value={occurredAt} onChange={(event) => setOccurredAt(event.target.value)} required />
        </div>
        <div className="field">
          <label htmlFor="backfill-log-reference">Paper log reference</label>
          <input id="backfill-log-reference" value={logReference} onChange={(event) => setLogReference(event.target.value)} placeholder="Page 14, line 7" maxLength={120} required />
        </div>
        {error ? <Notice danger>{error}</Notice> : null}
        <button className="btn btn-primary" type="submit" disabled={busy || !accessPointId}>Record entry</button>
      </form>
    </Modal>
  );
}
