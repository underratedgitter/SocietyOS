import { expect, test, type Page } from '@playwright/test';

// These specs mock /api/v1 in the browser, so they need only the web server (no API or database).

const USER = {
  id: 'user-1',
  email: 'guard@example.dev',
  name: 'Gate Guard',
  isPlatformAdmin: false,
  mustChangePassword: false,
};

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

async function mockGuardSession(page: Page, role: 'GUARD' | 'SOCIETY_ADMIN' = 'GUARD'): Promise<void> {
  await page.route('**/api/v1/auth/me', (route) =>
    route.fulfill(
      json({
        user: USER,
        memberships: [
          {
            society: { id: 's1', name: 'Palm Grove', slug: 'palm-grove', timezone: 'Asia/Kolkata' },
            role,
            status: 'ACTIVE',
          },
        ],
        flats: [],
      }),
    ),
  );
}

test('guard console clears a failed-load banner once a refresh succeeds', async ({ page }) => {
  await mockGuardSession(page);
  let overviewCalls = 0;
  await page.route('**/api/v1/societies/s1/overview', (route) => {
    overviewCalls += 1;
    if (overviewCalls === 1) return route.fulfill(json({ code: 'UNAVAILABLE', message: 'Gate service unavailable' }, 503));
    return route.fulfill(
      json({
        counts: { buildings: 1, flats: 1, residents: 1, pendingResidents: 0, activePasses: 0, pendingPasses: 0, devices: 0, onlineDevices: 0, openAlerts: 0, allowedToday: 0, deniedToday: 0 },
        recentEvents: [],
        policy: {},
        timezone: 'Asia/Kolkata',
        role: 'GUARD',
      }),
    );
  });
  await page.route('**/api/v1/societies/s1/access-points', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/devices', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/access-events**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/gate-commands**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/visitor-passes**', (route) => route.fulfill(json({ items: [], nextCursor: null })));

  await page.goto('/guard');
  await expect(page.getByText('Gate service unavailable')).toBeVisible();

  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.poll(() => overviewCalls).toBe(2);
  await expect(page.getByText('Gate service unavailable')).toHaveCount(0);
});

test('guard opens only the verified gate and sees the manual fallback when its controller is unavailable', async ({ page }) => {
  await mockGuardSession(page);
  await page.route('**/api/v1/societies/s1/overview', (route) => route.fulfill(json({
    counts: { allowedToday: 0, deniedToday: 0, onlineDevices: 0 }, recentEvents: [], role: 'GUARD',
  })));
  await page.route('**/api/v1/societies/s1/access-points', (route) => route.fulfill(json([
    { id: 'gate-1', name: 'Main gate', type: 'BOOM_BARRIER' },
    { id: 'gate-2', name: 'Side gate', type: 'BOOM_BARRIER' },
  ])));
  await page.route('**/api/v1/societies/s1/devices', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/access-events**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/gate-commands**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/visitor-passes**', (route) => route.fulfill(json({ items: [], nextCursor: null })));
  let verificationCount = 0;
  await page.route('**/api/v1/access/manual-verify', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ accessPointId: 'gate-2' });
    verificationCount += 1;
    await route.fulfill(json({
      decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS', accessEventId: `decision-${verificationCount}`,
      gateOpenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
  });
  const attempts: unknown[] = [];
  await page.route('**/api/v1/access/open-gate', async (route) => {
    attempts.push(route.request().postDataJSON());
    await route.fulfill(attempts.length === 1
      ? json({ commandId: 'command-1', status: 'ISSUED' })
      : json({ code: 'CONTROLLER_UNAVAILABLE', message: 'The gate controller is unavailable.' }, 503));
  });

  await page.goto('/guard');
  const open = page.getByRole('button', { name: 'Open gate', exact: true });
  await expect(open).toHaveCount(0);
  const gate = page.getByLabel('Gate', { exact: true });
  await expect(gate).toHaveValue('gate-1');
  await gate.selectOption('gate-2');
  await expect(gate).toHaveValue('gate-2');
  await page.getByLabel('Six-digit PIN').fill('123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  await expect(page.getByText('Entry allowed')).toBeVisible();
  await expect(open).toBeEnabled();
  expect(attempts).toEqual([]);
  await open.click();
  await expect(page.getByText(/Command sent to Side gate/)).toBeVisible();
  await expect(open).toHaveCount(0);
  expect(attempts).toEqual([{ accessPointId: 'gate-2', accessEventId: 'decision-1' }]);

  await page.getByLabel('Six-digit PIN').fill('123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  await open.click();
  await expect(page.getByText(/Open Side gate manually/)).toBeVisible();
  // A controller that was unavailable before any command was claimed can be retried.
  await expect(open).toBeEnabled();
  expect(attempts).toEqual([
    { accessPointId: 'gate-2', accessEventId: 'decision-1' },
    { accessPointId: 'gate-2', accessEventId: 'decision-2' },
  ]);
});

async function mockConsoleApis(page: Page, openGate: (attempt: number) => ReturnType<typeof json> | 'abort', windowMs = 60_000) {
  await page.route('**/api/v1/societies/s1/overview', (route) => route.fulfill(json({
    counts: { allowedToday: 0, deniedToday: 0, onlineDevices: 0 }, recentEvents: [], role: 'GUARD',
  })));
  await page.route('**/api/v1/societies/s1/access-points', (route) => route.fulfill(json([
    { id: 'gate-1', name: 'Main gate', type: 'BOOM_BARRIER' },
  ])));
  await page.route('**/api/v1/societies/s1/devices', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/access-events**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/societies/s1/gate-commands**', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/visitor-passes**', (route) => route.fulfill(json({ items: [], nextCursor: null })));
  await page.route('**/api/v1/access/manual-verify', (route) => route.fulfill(json({
    decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS', accessEventId: 'decision-1',
    gateOpenExpiresAt: new Date(Date.now() + windowMs).toISOString(),
  })));
  let attempts = 0;
  await page.route('**/api/v1/access/open-gate', async (route) => {
    attempts += 1;
    const next = openGate(attempts);
    if (next === 'abort') await route.abort('failed');
    else await route.fulfill(next);
  });
}

test('guard keeps Open gate after retryable failures and drops it once a command may have been sent', async ({ page }) => {
  await mockGuardSession(page);
  const responses = [
    json({ code: 'CONTROLLER_UNAVAILABLE', message: 'The gate controller is unavailable.' }, 503),
    json({ code: 'RATE_LIMIT_EXCEEDED', message: 'Too many gate open attempts.' }, 429),
    'abort' as const,
    json({ code: 'GATE_COMMAND_DISPATCH_FAILED', message: 'The gate command could not be delivered.' }, 502),
  ];
  await mockConsoleApis(page, (attempt) => responses[attempt - 1]);

  await page.goto('/guard');
  await page.getByLabel('Six-digit PIN').fill('123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  const open = page.getByRole('button', { name: 'Open gate', exact: true });
  for (const message of [/unavailable/i, /Too many/i, /Cannot reach/i]) {
    await open.click();
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
    await expect(open).toBeEnabled();
  }
  await open.click();
  await expect(page.getByRole('alert').filter({ hasText: /manually/i })).toBeVisible();
  await expect(open).toHaveCount(0);
});

test('guard loses Open gate when the window ends even after a retryable failure', async ({ page }) => {
  await mockGuardSession(page);
  await mockConsoleApis(page, () => json({ code: 'CONTROLLER_UNAVAILABLE', message: 'The gate controller is unavailable.' }, 503), 2_500);

  await page.goto('/guard');
  await page.getByLabel('Six-digit PIN').fill('123456');
  await page.getByRole('button', { name: 'Verify at gate' }).click();
  const open = page.getByRole('button', { name: 'Open gate', exact: true });
  await open.click();
  await expect(open).toBeEnabled();
  await expect(page.getByText('The gate open window expired.')).toBeVisible();
  await expect(open).toHaveCount(0);
});

for (const role of ['GUARD', 'SOCIETY_ADMIN'] as const) {
  test(`kiosk does not animate or claim an opened gate after verification (${role})`, async ({ page }) => {
    await mockGuardSession(page, role);
    await mockConsoleApis(page, () => json({ commandId: 'command-1', status: 'ISSUED' }));
    await page.route('**/api/v1/access/manual-verify', (route) => route.fulfill(json({
      decision: 'AUTHORIZED', reasonCode: 'VALID_VISITOR_PASS', accessEventId: 'decision-1',
      ...(role === 'GUARD' ? { gateOpenExpiresAt: new Date(Date.now() + 60_000).toISOString() } : {}),
    })));

    await page.goto('/kiosk');
    const keypad = page.locator('.keypad .key');
    for (let index = 0; index < 6; index += 1) await keypad.nth(0).click();
    await page.getByRole('button', { name: 'Verify PIN' }).click();

    await expect(page.getByText('Entry Allowed')).toBeVisible();
    await expect(page.getByText(/Verified — waiting for guard to open/)).toBeVisible();
    await expect(page.getByText(/Gate opened/)).toHaveCount(0);
    await expect(page.locator('.barrier-arm-pivot')).toHaveClass(/closed/);
    const open = page.getByRole('button', { name: 'Open gate', exact: true });
    if (role === 'SOCIETY_ADMIN') {
      await expect(open).toHaveCount(0);
      return;
    }
    await open.click();
    await expect(page.getByText(/Command sent to Main gate/)).toBeVisible();
    await expect(page.locator('.barrier-arm-pivot')).not.toHaveClass(/closed/);
  });
}

test('resident registration does not submit the previous society flat when the new flat list fails to load', async ({ page }) => {
  await page.route('**/api/v1/public/societies', (route) =>
    route.fulfill(
      json([
        { id: 's1', name: 'Palm Grove', slug: 'palm-grove' },
        { id: 's2', name: 'Lake View', slug: 'lake-view' },
      ]),
    ),
  );
  await page.route('**/api/v1/public/societies/s1/flats', (route) =>
    route.fulfill(json([{ id: 'flat-s1', label: 'A-101' }])),
  );
  await page.route('**/api/v1/public/societies/s2/flats', (route) =>
    route.fulfill(json({ code: 'UNAVAILABLE', message: 'down' }, 503)),
  );
  await page.route('**/api/v1/auth/me', (route) => route.fulfill(json({ message: 'no session' }, 401)));
  await page.route('**/api/v1/auth/refresh', (route) => route.fulfill(json({ message: 'no session' }, 401)));
  let submitted: Record<string, unknown> | null = null;
  await page.route('**/api/v1/auth/register', (route) => {
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    return route.fulfill(json({ message: 'stop here' }, 400));
  });

  await page.goto('/register');
  await expect(page.locator('#reg-flat')).toHaveValue('flat-s1');
  await page.selectOption('#reg-society', 's2');
  await expect(page.getByText('No flats listed yet.')).toBeVisible();

  await page.fill('#reg-name', 'Test Resident');
  await page.fill('#reg-email', 'new@example.dev');
  await page.fill('#reg-password', 'long-enough-pass');
  await page.fill('#reg-confirm', 'long-enough-pass');
  await page.check('#reg-privacy');
  await page.getByRole('button', { name: /Complete Registration/ }).click();

  await expect.poll(() => submitted).not.toBeNull();
  expect(submitted).toMatchObject({ societyId: 's2' });
  expect((submitted as unknown as Record<string, unknown>).flatId).toBeUndefined();
});

test('resident registration confirms the request is awaiting administrator approval', async ({ page }) => {
  await page.route('**/api/v1/public/societies', (route) =>
    route.fulfill(json([{ id: 's1', name: 'Palm Grove', slug: 'palm-grove' }])),
  );
  await page.route('**/api/v1/public/societies/s1/flats', (route) =>
    route.fulfill(json([{ id: 'flat-s1', label: 'A-101' }])),
  );
  await page.route('**/api/v1/auth/me', (route) => route.fulfill(json({ message: 'no session' }, 401)));
  await page.route('**/api/v1/auth/refresh', (route) => route.fulfill(json({ message: 'no session' }, 401)));
  await page.route('**/api/v1/auth/register', (route) => route.fulfill(json({}, 201)));
  await page.goto('/register');
  await expect(page.locator('#reg-flat')).toHaveValue('flat-s1');
  await page.fill('#reg-name', 'Test Resident');
  await page.fill('#reg-email', 'new@example.dev');
  await page.fill('#reg-password', 'long-enough-pass');
  await page.fill('#reg-confirm', 'long-enough-pass');
  await page.check('#reg-privacy');
  await page.getByRole('button', { name: /Complete Registration/ }).click();
  await expect(page.getByRole('heading', { name: 'Registration pending approval' })).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);
});

test('platform invitation reads the URL fragment and lets the invitee choose a password', async ({ page }) => {
  const token = 'a'.repeat(43);
  await page.route('**/api/v1/auth/platform-admin-invites/accept', (route) => {
    expect(route.request().postDataJSON()).toEqual({ token, password: 'long-enough-pass' });
    return route.fulfill(json({ email: 'invitee@example.dev' }));
  });
  await page.goto(`/platform/invite#${token}`);
  await expect(page).toHaveURL(/\/platform\/invite$/);
  await page.getByLabel('Choose a password').fill('long-enough-pass');
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByText('invitee@example.dev')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
});
