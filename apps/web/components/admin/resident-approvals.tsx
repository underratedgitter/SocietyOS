'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { apiRequest } from '@/lib/api';
import { titleCase } from '@/lib/format';
import { Card, Modal, Notice, errorMessage } from '@/components/ui';

interface PendingResident {
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  requestedFlat: { building: string; flatNumber: string; relationship: string | null } | null;
}

export function ResidentApprovals({
  societyId, refreshKey, onReviewed,
}: {
  societyId: string;
  refreshKey: number;
  onReviewed: (message: string) => void;
}) {
  const path = `/api/v1/societies/${societyId}/residents/pending`;
  const [residents, setResidents] = useState<PendingResident[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rejecting, setRejecting] = useState<PendingResident>();
  const [reason, setReason] = useState('');

  useEffect(() => {
    let active = true;
    void apiRequest<PendingResident[]>(path).then((result) => {
      if (active) setResidents(result);
    }).catch((caught: unknown) => {
      if (active) setError(errorMessage(caught));
    });
    return () => { active = false; };
  }, [path, refreshKey]);

  async function decide(resident: PendingResident, action: 'approve' | 'reject') {
    setBusy(true);
    setError('');
    try {
      await apiRequest(`${path}/${resident.userId}/${action}`, {
        method: 'POST',
        ...(action === 'reject' ? { body: JSON.stringify({ reason: reason.trim() }) } : {}),
      });
      setResidents((current) => current?.filter((row) => row.userId !== resident.userId));
      setRejecting(undefined);
      onReviewed(action === 'approve' ? 'Resident registration approved' : 'Resident registration rejected');
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  function reject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (rejecting && reason.trim()) void decide(rejecting, 'reject');
  }

  return (
    <Card title="Pending resident registrations">
      {error && !rejecting ? <Notice danger>{error}</Notice> : null}
      {residents?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Resident</th><th>Contact</th><th>Requested flat</th><th>Review</th></tr></thead>
            <tbody>
              {residents.map((resident) => (
                <tr key={resident.userId}>
                  <td>{resident.name}</td>
                  <td>{resident.email}{resident.phone ? <div className="small muted">{resident.phone}</div> : null}</td>
                  <td>{resident.requestedFlat
                    ? [resident.requestedFlat.building, resident.requestedFlat.flatNumber, resident.requestedFlat.relationship && titleCase(resident.requestedFlat.relationship)].filter(Boolean).join(' · ')
                    : 'No flat on file'}</td>
                  <td>
                    <div className="head-actions">
                      <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => void decide(resident, 'approve')}>Approve</button>
                      <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => {
                        setError('');
                        setReason('');
                        setRejecting(resident);
                      }}>Reject</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : !error || residents ? (
        <p className="small muted">{residents ? 'No registrations awaiting review.' : 'Loading registrations…'}</p>
      ) : null}
      {rejecting ? (
        <Modal title={`Reject ${rejecting.name}'s registration`} onClose={() => { if (!busy) setRejecting(undefined); }}>
          <form className="stack" onSubmit={reject}>
            <div className="field">
              <label htmlFor="resident-rejection-reason">Reason to share with the resident</label>
              <textarea id="resident-rejection-reason" value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={250} />
            </div>
            {error ? <Notice danger>{error}</Notice> : null}
            <button className="btn btn-danger" type="submit" disabled={busy || !reason.trim()}>Reject registration</button>
          </form>
        </Modal>
      ) : null}
    </Card>
  );
}
