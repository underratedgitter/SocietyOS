'use client';

import { useState, type ChangeEvent } from 'react';
import type { ImportCommitResult, ImportPreview, ImportSummary } from '@societyos/shared-types';
import { apiRequest } from '@/lib/api';
import { Card, Notice, errorMessage } from '../ui';

// Mirrors the API limit so an oversized file is refused before it is sent; the API enforces it too.
const MAX_BYTES = 64 * 1024;

const COUNT_ROWS: { key: 'buildings' | 'flats' | 'residents'; label: string }[] = [
  { key: 'buildings', label: 'Buildings' },
  { key: 'flats', label: 'Flats' },
  { key: 'residents', label: 'Residents' },
];

function Counts({ summary, created }: { summary: ImportSummary; created: string }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr><th>Type</th><th>{created}</th><th>Already there</th></tr>
        </thead>
        <tbody>
          {COUNT_ROWS.map(({ key, label }) => (
            <tr key={key}><td>{label}</td><td>{summary[key].create}</td><td>{summary[key].skip}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OnboardingImport({ societyId, onImported }: { societyId: string; onImported: () => void }) {
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState<ImportPreview>();
  const [result, setResult] = useState<ImportCommitResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const path = `/api/v1/societies/${societyId}/import`;

  function reset() {
    setCsv('');
    setPreview(undefined);
    setResult(undefined);
    setError('');
    setInputKey((value) => value + 1);
  }

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setPreview(undefined);
    setResult(undefined);
    setCsv('');
    setError('');
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setError(`The file is larger than ${MAX_BYTES / 1024} KiB. Split it into smaller files; importing again is safe.`);
      return;
    }
    setBusy('preview');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      setPreview(await apiRequest<ImportPreview>(`${path}/preview`, { method: 'POST', body: JSON.stringify({ csv: text }) }));
      setCsv(text);
    } catch (failure) {
      setError(failure instanceof TypeError ? 'The file must be UTF-8 text.' : errorMessage(failure));
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    setBusy('commit');
    setError('');
    try {
      const committed = await apiRequest<ImportCommitResult>(`${path}/commit`, { method: 'POST', body: JSON.stringify({ csv }) });
      setResult(committed);
      setPreview(undefined);
      setCsv('');
      setInputKey((value) => value + 1);
      onImported();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label="Import from CSV" className="section-gap">
      <Card
        title="Import buildings, flats and residents"
        description="Upload a CSV to add many at once. You see a preview first, and nothing changes until you confirm. Importing the same file again adds nothing new."
      >
        <p>
          <a className="btn btn-small" href="/onboarding-template.csv" download="societyos-onboarding-template.csv">
            Download CSV template
          </a>
        </p>
        <p className="hint">
          Columns: building and flat are required; floor, resident_name, phone, email and relationship (OWNER, TENANT or FAMILY)
          are optional. A resident needs a name and an email. At most 500 rows and 64 KiB per file.
        </p>
        <label className="field">CSV file
          <input key={inputKey} className="input" type="file" accept=".csv,text/csv" onChange={choose} disabled={busy !== null} />
        </label>
        {busy === 'preview' && <p role="status">Checking the file…</p>}
        {error && <p role="alert">{error}</p>}
      </Card>

      {preview && (
        <Card title="Preview" description={`${preview.summary.validRows} of ${preview.summary.totalRows} rows are ready.`}>
          <Counts summary={preview.summary} created="Would be created" />
          <Notice>
            Residents are added as pending registrations. Approve them in Residents to link their flats. They get no
            message and no password from this import.
          </Notice>
          {preview.errorCount > 0 && (
            <>
              <h3>Errors ({preview.errorCount})</h3>
              <p className="hint">Fix these in your file and upload it again. Nothing can be imported until there are none.</p>
              <IssueTable issues={preview.errors} total={preview.errorCount} />
            </>
          )}
          {preview.warningCount > 0 && (
            <>
              <h3>Warnings ({preview.warningCount})</h3>
              <IssueTable issues={preview.warnings} total={preview.warningCount} />
            </>
          )}
          {preview.sample.length > 0 && (
            <>
              <h3>First rows</h3>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr><th>Row</th><th>Building</th><th>Flat</th><th>Resident</th><th>Email</th><th>Phone</th><th>Relationship</th></tr>
                  </thead>
                  <tbody>
                    {preview.sample.map((row) => (
                      <tr key={row.row}>
                        <td>{row.row}</td><td>{row.building}</td><td>{row.flat}</td><td>{row.residentName ?? '—'}</td>
                        <td>{row.email ?? '—'}</td><td>{row.phone ?? '—'}</td><td>{row.relationship ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <div className="head-actions">
            <button type="button" className="btn btn-primary" onClick={confirm} disabled={!preview.canCommit || busy !== null}>
              {busy === 'commit' ? 'Importing…' : 'Confirm import'}
            </button>
            <button type="button" className="btn" onClick={reset} disabled={busy !== null}>Cancel</button>
          </div>
        </Card>
      )}

      {result && (
        <Card title="Import complete">
          <Counts summary={result.summary} created="Created" />
          {result.summary.residents.create > 0 && (
            <p>Review the new residents under Residents and approve each one to link their flat.</p>
          )}
        </Card>
      )}
    </section>
  );
}

function IssueTable({ issues, total }: { issues: ImportPreview['errors']; total: number }) {
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th>Row</th><th>Column</th><th>Problem</th></tr>
          </thead>
          <tbody>
            {issues.map((issue, index) => (
              <tr key={index}><td>{issue.row}</td><td>{issue.column ?? '—'}</td><td>{issue.message}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > issues.length && <p className="hint">Showing the first {issues.length} of {total}.</p>}
    </>
  );
}
