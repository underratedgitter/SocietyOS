import { expect, test, type Page } from '@playwright/test';

// These specs mock /api/v1 in the browser, so they need only the web server (no API or database).

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

const COUNTS = { create: 0, skip: 0 };
const summary = (validRows: number, totalRows: number) => ({
  totalRows,
  validRows,
  buildings: { create: 1, skip: 0 },
  flats: { create: validRows, skip: 0 },
  residents: { create: 1, skip: 0 },
});

async function mockAdmin(page: Page, onImport: (path: string, csv: string) => unknown): Promise<void> {
  await page.route('**/api/v1/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/v1', '');
    if (path === '/auth/me') {
      return route.fulfill(json({
        user: { id: 'u1', email: 'admin@example.dev', name: 'Admin', isPlatformAdmin: false, mustChangePassword: false },
        memberships: [{ society: { id: 's1', name: 'Palm Grove', slug: 'palm-grove', timezone: 'Asia/Kolkata' }, role: 'SOCIETY_ADMIN', status: 'ACTIVE' }],
        flats: [],
      }));
    }
    if (path === '/societies/s1/overview') {
      return route.fulfill(json({
        counts: { buildings: 0, flats: 0, residents: 0, pendingResidents: 0, activePasses: 0, pendingPasses: 0, devices: 0, onlineDevices: 0, openAlerts: 0, allowedToday: 0, deniedToday: 0 },
        recentEvents: [], policy: {}, timezone: 'Asia/Kolkata', role: 'SOCIETY_ADMIN',
      }));
    }
    if (path.startsWith('/societies/s1/import/')) {
      const { csv } = request.postDataJSON() as { csv: string };
      return route.fulfill(json(onImport(path, csv)));
    }
    if (path === '/visitor-passes' || path === '/societies/s1/residents') return route.fulfill(json({ items: [], nextCursor: null }));
    return route.fulfill(json([]));
  });
}

test('admin previews a CSV with errors, then confirms a corrected one', async ({ page }) => {
  const calls: { path: string; csv: string }[] = [];
  const BAD = 'building,flat\nTower A,A-1\n,A-2\n';
  const GOOD = 'building,flat,resident_name,email\nTower A,A-1,Asha Rao,asha@example.com\n';
  await mockAdmin(page, (path, csv) => {
    calls.push({ path, csv });
    if (path.endsWith('/commit')) return { summary: summary(1, 1), warningCount: 0 };
    if (csv === BAD) {
      return {
        summary: { ...summary(1, 2), residents: COUNTS }, errors: [{ row: 3, column: 'building', message: 'is required' }], warnings: [],
        errorCount: 1, warningCount: 0, canCommit: false,
        sample: [{ row: 2, building: 'Tower A', flat: 'A-1', residentName: null, email: null, phone: null, relationship: null }],
      };
    }
    return {
      summary: summary(1, 1), errors: [], warnings: [], errorCount: 0, warningCount: 0, canCommit: true,
      sample: [{ row: 2, building: 'Tower A', flat: 'A-1', residentName: 'Asha Rao', email: 'asha@example.com', phone: null, relationship: 'FAMILY' }],
    };
  });

  await page.goto('/admin');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Download CSV template' })).toHaveAttribute('href', '/onboarding-template.csv');

  await page.setInputFiles('input[type=file]', { name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from(BAD) });
  await expect(page.getByRole('heading', { name: 'Errors (1)' })).toBeVisible();
  await expect(page.getByRole('row', { name: /3\s+building\s+is required/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm import' })).toBeDisabled();

  await page.setInputFiles('input[type=file]', { name: 'good.csv', mimeType: 'text/csv', buffer: Buffer.from(GOOD) });
  await expect(page.getByRole('cell', { name: 'asha@example.com' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Errors/ })).toHaveCount(0);
  expect(calls.map((call) => call.path)).toEqual(['/societies/s1/import/preview', '/societies/s1/import/preview']);

  await page.getByRole('button', { name: 'Confirm import' }).click();
  await expect(page.getByRole('heading', { name: 'Import complete' })).toBeVisible();
  expect(calls[2]).toEqual({ path: '/societies/s1/import/commit', csv: GOOD });
});

test('a file over the size limit is refused before anything is sent', async ({ page }) => {
  const calls: string[] = [];
  await mockAdmin(page, (path) => {
    calls.push(path);
    return {};
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.setInputFiles('input[type=file]', { name: 'big.csv', mimeType: 'text/csv', buffer: Buffer.alloc(64 * 1024 + 1, 'a') });
  await expect(page.getByText('The file is larger than 64 KiB')).toBeVisible();
  expect(calls).toEqual([]);
});
