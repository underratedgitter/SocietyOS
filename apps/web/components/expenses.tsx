'use client';

import { FormEvent, useEffect, useState } from 'react';
import type { ExpenseSummary, ExpenseView } from '@societyos/shared-types';
import { apiRequest } from '@/lib/api';
import { errorMessage } from '@/components/ui';
import { PageControls, useCommunityCreate, useCommunityPage } from './community-pagination';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = (minor: number) => inr.format(minor / 100);

export function Expenses({ societyId, timezone, admin = false }: { societyId: string; timezone: string; admin?: boolean }) {
  const [today] = useState(() => new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date()));
  const [month, setMonth] = useState(today.slice(0, 7));
  const [version, setVersion] = useState(0);
  const path = `/api/v1/societies/${societyId}/expenses`;

  return (
    <section aria-label="Society finances" className="section-gap">
      {admin && <ExpenseForm path={path} today={today} onRecorded={(date) => {
        setMonth(date.slice(0, 7));
        setVersion((value) => value + 1);
      }} />}
      <label className="field">Reporting month
        <input className="input" type="month" value={month} min="1000-01" max="9999-12"
          onChange={(event) => setMonth(event.target.value)} />
      </label>
      {/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) && (
        <ExpenseReport key={month} path={path} month={month} version={version} admin={admin} />
      )}
    </section>
  );
}

function ExpenseReport({ path, month, version, admin }: { path: string; month: string; version: number; admin: boolean }) {
  const [summary, setSummary] = useState<ExpenseSummary>();
  const [error, setError] = useState('');
  const query = `?month=${month}`;
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    apiRequest<ExpenseSummary>(`${path}/summary${query}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setSummary(result); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorMessage(failure)); });
    return () => controller.abort();
  }, [path, query, version]);

  return (
    <>
      <div className="panel">
        <h2>Monthly summary</h2>
        {error ? <p role="alert">{error}</p> : !summary ? <p role="status">Loading summary…</p> : (
          <>
            <dl>
              <dt>Maintenance income</dt><dd>{money(summary.incomeMinor)}</dd>
              <dt>Total expenses</dt><dd>{money(summary.expenseMinor)}</dd>
              <dt>Net balance</dt><dd>{money(summary.balanceMinor)}</dd>
            </dl>
            {summary.categories.length > 0 && (
              <>
                <h3>Expenses by category</h3>
                <ul>{summary.categories.map((row) => (
                  <li key={row.category}>{row.category} · {money(row.amountMinor)}</li>
                ))}</ul>
              </>
            )}
          </>
        )}
      </div>
      {admin && (
        <>
          <a className="btn" href={`${path}/export${query}`} download={`expenses-${month}.csv`}>Export CSV</a>
          <ExpenseLedger key={version} path={`${path}${query}`} />
        </>
      )}
    </>
  );
}

function ExpenseLedger({ path }: { path: string }) {
  const page = useCommunityPage<ExpenseView>(path);
  return (
    <>
      {page.error && <p role="alert">{page.error}</p>}
      {page.loading && <p role="status">Loading expenses…</p>}
      {!page.loading && !page.error && !page.items.length && <p>No expenses recorded this month.</p>}
      {page.items.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Date</th><th>Category</th><th>Vendor</th><th>Amount</th><th>Notes</th><th>Receipt reference</th></tr>
            </thead>
            <tbody>{page.items.map((item) => (
              <tr key={item.id}>
                <td>{item.expenseDate}</td><td>{item.category}</td><td>{item.vendor}</td><td>{money(item.amountMinor)}</td>
                <td>{item.notes ?? '—'}</td><td>{item.receiptReference ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <PageControls {...page} />
    </>
  );
}

function ExpenseForm({ path, today, onRecorded }: { path: string; today: string; onRecorded: (date: string) => void }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const create = useCommunityCreate(path);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const amount = String(data.get('amount')).trim();
    const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(amount);
    const amountMinor = match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : 0;
    if (!amountMinor || amountMinor > 2_147_483_647) {
      setError('Enter an amount from ₹0.01 to ₹2,14,74,836.47 with up to two decimal places.');
      return;
    }

    setSaving(true);
    setError('');
    const expenseDate = String(data.get('expenseDate'));
    try {
      await create({
        category: String(data.get('category')),
        amountMinor,
        expenseDate,
        vendor: String(data.get('vendor')),
        notes: String(data.get('notes')),
        receiptReference: String(data.get('receiptReference')),
      });
      form.reset();
      onRecorded(expenseDate);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="panel form-grid" onSubmit={submit}>
      <label className="field">Category<input className="input" name="category" required maxLength={80} /></label>
      <label className="field">Vendor<input className="input" name="vendor" required maxLength={160} /></label>
      <label className="field">Amount (₹)<input className="input" name="amount" inputMode="decimal" required maxLength={11} /></label>
      <label className="field">Expense date<input className="input" name="expenseDate" type="date" required defaultValue={today} min="1000-01-01" max="9999-12-31" /></label>
      <label className="field span-2">Notes<textarea className="input" name="notes" maxLength={2000} rows={2} /></label>
      <label className="field span-2">Receipt reference<input className="input" name="receiptReference" maxLength={500} /></label>
      {error && <p role="alert" className="span-2">{error}</p>}
      <div><button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Recording…' : 'Record expense'}</button></div>
    </form>
  );
}
