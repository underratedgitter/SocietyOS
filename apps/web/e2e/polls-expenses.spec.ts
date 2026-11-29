import { expect, test } from '@playwright/test';
import { login } from './login';

function localDateTime(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

test('admin opens a poll and records an expense, resident votes, admin sees the result', async ({ page, browser, baseURL }) => {
  await login(page, { email: 'admin.a@societyos.dev', password: 'AdminA#2026' });
  await page.getByRole('button', { name: 'Polls', exact: true }).click();
  const question = `Community meeting day ${Date.now()}?`;
  await page.getByLabel('Question').fill(question);
  await page.getByLabel('Option 1').fill('Friday');
  await page.getByLabel('Option 2').fill('Sunday');
  await page.getByLabel('Opens at').fill(localDateTime(new Date(Date.now() - 120_000)));
  await page.getByLabel('Closes at').fill(localDateTime(new Date(Date.now() + 3_600_000)));
  await page.getByRole('button', { name: 'Create poll' }).click();
  await expect(page.getByRole('heading', { name: question })).toBeVisible();

  const resident = await browser.newPage({ baseURL });
  try {
    await login(resident, { email: 'resident.a1@societyos.dev', password: 'Society#2026' });
    await resident.getByRole('button', { name: 'Polls', exact: true }).click();
    const ballot = resident.getByRole('article').filter({ hasText: question });
    await ballot.getByLabel('Sunday').check();
    await ballot.getByRole('button', { name: 'Save vote' }).click();
    await expect(ballot.getByText('Vote saved')).toBeVisible();
    await expect(ballot.getByText('Results available after closing.')).toBeVisible();

    const poll = page.getByRole('article').filter({ hasText: question });
    await poll.getByRole('button', { name: 'Close poll' }).click();
    await expect(poll.getByText('Sunday: 1')).toBeVisible();

    await page.getByRole('button', { name: 'Expenses', exact: true }).click();
    await page.getByLabel('Category').fill('Utilities');
    const vendor = `Water Board ${Date.now()}`;
    await page.getByLabel('Vendor').fill(vendor);
    await page.getByLabel('Amount (₹)').fill('27.50');
    await page.getByRole('button', { name: 'Record expense' }).click();
    await expect(page.getByRole('row').filter({ hasText: vendor })).toContainText('27.50');

    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Export CSV' }).click();
    expect((await download).suggestedFilename()).toMatch(/^expenses-\d{4}-\d{2}\.csv$/);

    await resident.getByRole('button', { name: 'Expenses', exact: true }).click();
    await expect(resident.getByRole('heading', { name: 'Expenses by category' })).toBeVisible();
    await expect(resident.getByText('Utilities ·')).toBeVisible();
    await expect(resident.getByText(vendor)).toHaveCount(0);
    await expect(resident.getByRole('link', { name: 'Export CSV' })).toHaveCount(0);
  } finally {
    await resident.close();
  }
});
