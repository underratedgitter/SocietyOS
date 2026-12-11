import { expect, test, type Page } from '@playwright/test';

// These specs mock /api/v1 in the browser, so they need only the web server (no API or database).

const USER = {
  id: 'user-1',
  email: 'guard@example.dev',
  name: 'Gate Guard',
  isPlatformAdmin: false,
  mustChangePassword: false,
};

const GATES = [
  { id: 'gate-1', name: 'Main Gate', type: 'BOOM_BARRIER' },
  { id: 'gate-2', name: 'Back Gate', type: 'SLIDING_GATE' },
];

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

async function mockGuardConsole(page: Page): Promise<void> {
  await page.route('**/api/v1/auth/me', (route) =>
    route.fulfill(
      json({
        user: USER,
        memberships: [
          { society: { id: 's1', name: 'Palm Grove', slug: 'palm-grove', timezone: 'Asia/Kolkata' }, role: 'GUARD', status: 'ACTIVE' },
        ],
        flats: [],
      }),
    ),
  );
  await page.route('**/api/v1/societies/s1/overview', (route) =>
    route.fulfill(
      json({
        counts: { buildings: 1, flats: 1, residents: 1, pendingResidents: 0, activePasses: 0, pendingPasses: 0, devices: 0, onlineDevices: 0, openAlerts: 0, allowedToday: 0, deniedToday: 0 },
        recentEvents: [],
        policy: {},
        timezone: 'Asia/Kolkata',
        role: 'GUARD',
      }),
    ),
  );
  await page.route('**/api/v1/societies/s1/access-points', (route) => route.fulfill(json(GATES)));
  await page.route('**/api/v1/societies/s1/devices', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/access-events**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/gate-commands**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/visitor-passes**', (route) => route.fulfill(json({ items: [], nextCursor: null })));
}

test('guard console keeps the barrier closed when a credential is denied', async ({ page }) => {
  await mockGuardConsole(page);
  await page.route('**/api/v1/access/manual-verify', (route) =>
    route.fulfill(json({ decision: 'DENIED', reasonCode: 'INVALID_CREDENTIAL', accessEventId: 'evt-1' })),
  );

  await page.goto('/guard');
  const badge = page.locator('.gate-viz-status-badge');
  await expect(badge).toHaveText('CLOSED');
  await page.fill('#verify-credential', '123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  await expect(page.getByText('Entry denied')).toBeVisible();

  // The opening animation starts within 500 ms of an accepted credential; give it twice that.
  await page.waitForTimeout(1000);
  expect(await badge.textContent()).toBe('CLOSED');
});

test('guard console keeps the barrier closed after an authorized credential until the guard opens the gate', async ({ page }) => {
  await mockGuardConsole(page);
  await page.route('**/api/v1/access/manual-verify', (route) =>
    route.fulfill(json({ decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS', accessEventId: 'evt-2', gateOpenExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
  );
  await page.route('**/api/v1/access/open-gate', (route) => route.fulfill(json({ commandId: 'command-2', status: 'ISSUED' })));

  await page.goto('/guard');
  await page.fill('#verify-credential', '123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  await expect(page.getByText('Entry allowed')).toBeVisible();
  // Verification alone does not open the gate; the guard presses Open gate.
  await expect(page.locator('.gate-viz-status-badge')).toHaveText('CLOSED');
  await page.getByRole('button', { name: 'Open gate', exact: true }).click();
  await expect(page.getByText(/Command sent to/)).toBeVisible();
  // The barrier shows OPEN only for a confirmed gate state, never because a command was sent.
  await expect(page.locator('.gate-viz-status-badge')).toHaveText('CLOSED');
});

test('guard console emergency hold and release reach every gate', async ({ page }) => {
  await mockGuardConsole(page);
  const overrides: string[] = [];
  const resets: string[] = [];
  await page.route('**/api/v1/access/emergency-override', (route) => {
    overrides.push((route.request().postDataJSON() as { accessPointId: string }).accessPointId);
    return route.fulfill(json({ ok: true }));
  });
  await page.route('**/api/v1/access/emergency-reset', (route) => {
    resets.push((route.request().postDataJSON() as { accessPointId: string }).accessPointId);
    return route.fulfill(json({ ok: true }));
  });
  page.on('dialog', (dialog) => void dialog.accept());

  await page.goto('/guard');
  await page.getByRole('button', { name: 'Emergency Egress Hold' }).click();
  await expect(page.getByText('EMERGENCY HOLD', { exact: true })).toBeVisible();
  expect(overrides.sort()).toEqual(['gate-1', 'gate-2']);

  await page.getByRole('button', { name: 'Release Emergency Hold' }).click();
  await expect(page.getByText('EMERGENCY HOLD', { exact: true })).toHaveCount(0);
  expect(resets.sort()).toEqual(['gate-1', 'gate-2']);
});

test('guard console keeps the hold on screen when only some gates accept it', async ({ page }) => {
  await mockGuardConsole(page);
  await page.route('**/api/v1/access/emergency-override', (route) => {
    const { accessPointId } = route.request().postDataJSON() as { accessPointId: string };
    return route.fulfill(
      accessPointId === 'gate-1' ? json({ ok: true }) : json({ code: 'NO_CONTROLLER', message: 'No controller' }, 409),
    );
  });
  page.on('dialog', (dialog) => void dialog.accept());

  await page.goto('/guard');
  await page.getByRole('button', { name: 'Emergency Egress Hold' }).click();

  await expect(page.getByText(/Gate command failed for Back Gate/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Release Emergency Hold' })).toBeVisible();
});
