'use client';

import { FormEvent, useState } from 'react';
import type { PollAudience, PollMode, PollView } from '@societyos/shared-types';
import type { Building } from '@/lib/types';
import { apiRequest } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { errorMessage } from '@/components/ui';
import { PageControls, useCommunityCreate, useCommunityPage } from './community-pagination';

const audiences: Record<PollAudience, string> = {
  SOCIETY: 'Whole society', BUILDING: 'One building', OWNERS: 'Owners only',
};

function localDateTime(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function Polls({ societyId, flatId, buildings = [] }: {
  societyId: string; flatId?: string; buildings?: Building[];
}) {
  const admin = flatId === undefined;
  const path = `/api/v1/societies/${societyId}${admin ? '' : `/flats/${flatId}`}/polls`;
  const page = useCommunityPage<PollView>(path);

  return (
    <section aria-label="Community polls" className="section-gap">
      {admin && <PollForm path={path} buildings={buildings} onCreated={() => page.refresh(true)} />}
      <div className="row">
        <button className="btn" type="button" disabled={page.loading} onClick={() => page.refresh()}>Refresh polls</button>
      </div>
      {page.error && <p role="alert">{page.error}</p>}
      {page.loading && <p role="status">Loading polls…</p>}
      {!page.loading && !page.error && !page.items.length && <p>No polls available.</p>}
      {page.items.map((poll) => (
        <PollCard key={`${poll.id}:${poll.myChoices.join(',')}`} poll={poll} path={path} admin={admin}
          buildings={buildings} onChanged={() => page.refresh()} />
      ))}
      <PageControls {...page} />
    </section>
  );
}

function PollForm({ path, buildings, onCreated }: { path: string; buildings: Building[]; onCreated: () => void }) {
  const [optionCount, setOptionCount] = useState(2);
  const [audience, setAudience] = useState<PollAudience>('SOCIETY');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const create = useCommunityCreate(path);
  const [defaultOpensAt] = useState(() => localDateTime(new Date()));
  const [defaultClosesAt] = useState(() => localDateTime(new Date(Date.now() + 86_400_000)));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaving(true);
    setError('');
    try {
      await create({
        question: String(data.get('question')),
        options: data.getAll('option').map(String),
        audience,
        mode: data.get('mode') as PollMode,
        buildingId: audience === 'BUILDING' ? String(data.get('buildingId')) : undefined,
        opensAt: new Date(String(data.get('opensAt'))).toISOString(),
        closesAt: new Date(String(data.get('closesAt'))).toISOString(),
        liveResults: data.has('liveResults'),
      });
      form.reset();
      setAudience('SOCIETY');
      setOptionCount(2);
      onCreated();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="panel form-grid" onSubmit={submit}>
      <label className="field span-2">Question<input className="input" name="question" required maxLength={240} /></label>
      {Array.from({ length: optionCount }, (_, index) => (
        <label className="field" key={index}>Option {index + 1}
          <input className="input" name="option" required maxLength={120} />
        </label>
      ))}
      <div className="row span-2">
        <button type="button" className="btn" disabled={optionCount === 10} onClick={() => setOptionCount(optionCount + 1)}>Add option</button>
        {optionCount > 2 && <button type="button" className="btn" onClick={() => setOptionCount(optionCount - 1)}>Remove last option</button>}
      </div>
      <label className="field">Voting mode
        <select className="input" name="mode"><option value="SINGLE">Single choice</option><option value="MULTIPLE">Multiple choices</option></select>
      </label>
      <label className="field">Audience
        <select className="input" value={audience} onChange={(event) => setAudience(event.target.value as PollAudience)}>
          {Object.entries(audiences).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {audience === 'BUILDING' && <label className="field span-2">Building
        <select className="input" name="buildingId" required defaultValue="">
          <option value="" disabled>Select a building</option>
          {buildings.map((building) => <option key={building.id} value={building.id}>{building.name}</option>)}
        </select>
      </label>}
      <label className="field">Opens at<input className="input" type="datetime-local" name="opensAt" required defaultValue={defaultOpensAt} /></label>
      <label className="field">Closes at<input className="input" type="datetime-local" name="closesAt" required defaultValue={defaultClosesAt} /></label>
      <label className="span-2"><input type="checkbox" name="liveResults" /> Show live results to residents</label>
      {error && <p role="alert" className="span-2">{error}</p>}
      <div><button className="btn btn-primary" disabled={saving}>{saving ? 'Creating…' : 'Create poll'}</button></div>
    </form>
  );
}

function PollCard({ poll, path, admin, buildings, onChanged }: {
  poll: PollView; path: string; admin: boolean; buildings: Building[]; onChanged: () => void;
}) {
  const [choices, setChoices] = useState(poll.myChoices);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const open = poll.status === 'OPEN';
  const url = `${path}/${poll.id}`;

  async function act(action: 'vote' | 'close' | 'delete') {
    if (action === 'delete' && !window.confirm('Delete this poll and its votes?')) return;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      if (action === 'vote') {
        await apiRequest(`${url}/vote`, { method: 'PUT', body: JSON.stringify({ choices }) });
        setSaved(true);
      } else {
        await apiRequest(action === 'close' ? `${url}/close` : url, { method: action === 'close' ? 'PATCH' : 'DELETE' });
      }
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="panel section-gap">
      <h2>{poll.question}</h2>
      <p className="muted">
        {buildings.find((building) => building.id === poll.buildingId)?.name ?? audiences[poll.audience]} · {
          poll.status === 'SCHEDULED' ? `Opens ${formatDateTime(poll.opensAt)}`
            : open ? `Closes ${formatDateTime(poll.closesAt)}`
              : `Closed ${formatDateTime(poll.closedAt ?? poll.closesAt)}`
        }
      </p>
      {!admin && open && (
        <fieldset disabled={busy}>
          <legend>{poll.mode === 'SINGLE' ? 'Choose one option' : 'Choose one or more options'}</legend>
          {poll.options.map((option, index) => (
            <label className="field" key={option} style={{ display: 'block' }}>
              <input
                type={poll.mode === 'SINGLE' ? 'radio' : 'checkbox'}
                name={`ballot-${poll.id}`}
                checked={choices.includes(index)}
                onChange={(event) => {
                  setSaved(false);
                  setChoices(poll.mode === 'SINGLE' ? [index] : event.target.checked
                    ? [...choices, index] : choices.filter((choice) => choice !== index));
                }}
              /> {option}
            </label>
          ))}
          <button className="btn btn-primary" type="button" disabled={!choices.length} onClick={() => void act('vote')}>Save vote</button>
        </fieldset>
      )}
      {!admin && (saved || (choices.length > 0 && choices.length === poll.myChoices.length
        && choices.every((choice) => poll.myChoices.includes(choice)))) && <p role="status">Vote saved</p>}
      {poll.results ? (
        <ul aria-label="Results">
          {poll.options.map((option, index) => <li key={option}>{option}: {poll.results?.[index]}</li>)}
        </ul>
      ) : <p className="muted">{poll.liveResults ? 'Results available when voting opens.' : 'Results available after closing.'}</p>}
      {admin && (
        <div className="row">
          {poll.status !== 'CLOSED' && <button type="button" className="btn" disabled={busy} onClick={() => void act('close')}>Close poll</button>}
          <button type="button" className="btn" disabled={busy} onClick={() => void act('delete')}>Delete poll</button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
