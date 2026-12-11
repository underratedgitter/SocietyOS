'use client';

import { useState, type FormEvent } from 'react';
import { apiRequest } from '@/lib/api';
import { titleCase } from '@/lib/format';
import type { Resident } from '@/lib/types';
import { Card, Modal, Notice, errorMessage } from '@/components/ui';

export function ResidentApprovals({
  societyId, residents, onReviewed,
}: {
  societyId: string;
  residents: Resident[];
  onReviewed: (message: string) => void;
}) {
  const path = `/api/v1/societies/${societyId}/residents`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rejecting, setRejecting] = useState<Resident>();
  const [reason, setReason] = useState('');

  async function decide(resident: Resident, action: 'approve' | 'reject') {
    setBusy(true);
    setError('');
    try {
      await apiRequest(`${path}/${resident.userId}/${action}`, {
        method: 'POST',
        body: JSON.stringify(action === 'reject' ? { reason: reason.trim() } : {}),
      });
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
      {residents.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Resident</th><th>Contact</th><th>Requested flat</th><th>Review</th></tr></thead>
            <tbody>
              {residents.map((resident) => (
                <tr key={resident.userId}>
                  <td>{resident.name}</td>
                  <td>{resident.email}{resident.phone ? <div className="small muted">{resident.phone}</div> : null}</td>
                  <td>{resident.requestedFlat
                    ? [resident.requestedFlat.building, resident.requestedFlat.flatNumber, resident.requestedRelationship && titleCase(resident.requestedRelationship)].filter(Boolean).join(' · ')
                    : 'No flat on file'}</td>
                  <td>
                    <div className="head-actions">
                      <button className="btn btn-small btn-primary" type="button" disabled={busy || !resident.requestedFlat} title={resident.requestedFlat ? undefined : 'No flat requested. Use Add resident to assign this person to a flat.'} onClick={() => void decide(resident, 'approve')}>Approve</button>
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
      ) : (
        <p className="small muted">No registrations awaiting review.</p>
      )}
      {rejecting ? (
        <Modal title={`Reject ${rejecting.name}'s registration`} onClose={() => { if (!busy) setRejecting(undefined); }}>
          <form className="stack" onSubmit={reject}>
            <div className="field">
              <label htmlFor="resident-rejection-reason">Reason (recorded in the audit log)</label>
              <textarea id="resident-rejection-reason" value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={240} />
            </div>
            {error ? <Notice danger>{error}</Notice> : null}
            <button className="btn btn-danger" type="submit" disabled={busy || !reason.trim()}>Reject registration</button>
          </form>
        </Modal>
      ) : null}
    </Card>
  );
}
