import { expect, test, type Page } from '@playwright/test';

// These specs mock /api/v1 in the browser, so they need only the web server (no API or database).

const UNREACHABLE = 'API unreachable';

// Next also renders a role=alert route announcer, so match on the text.
const unreachable = (page: Page) => page.getByRole('alert').filter({ hasText: UNREACHABLE });

test('login page says the API is unreachable when the connection fails', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => route.abort('connectionrefused'));
  await page.goto('/login');

  await expect(unreachable(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
});

test('login page says the API is unreachable when the web proxy cannot reach it', async ({ page }) => {
  // Next answers a refused upstream connection with a plain-text 500, not an API error body.
  await page.route('**/api/v1/**', (route) =>
    route.fulfill({ status: 500, contentType: 'text/plain', body: 'Internal Server Error' }),
  );
  await page.goto('/login');

  await expect(unreachable(page)).toBeVisible();
});

test('a failed sign-in does not blame the API when it answered', async ({ page }) => {
  await page.route('**/api/v1/auth/oidc/config', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) }),
  );
  await page.route('**/api/v1/auth/me', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'UNAUTHORIZED', message: 'No session' }) }),
  );
  await page.route('**/api/v1/auth/refresh', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'UNAUTHORIZED', message: 'No session' }) }),
  );
  await page.route('**/api/v1/auth/login', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }) }),
  );
  await page.goto('/login');
  await page.fill('#email', 'resident@example.dev');
  await page.fill('#password', 'not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByText('Invalid email or password')).toBeVisible();
  await expect(unreachable(page)).toHaveCount(0);
});

test('a sign-in attempt while the API is down shows the unreachable state, and Retry clears it once it is back', async ({ page }) => {
  let apiUp = false;
  await page.route('**/api/v1/**', (route) => {
    if (!apiUp) return route.abort('connectionrefused');
    const url = route.request().url();
    if (url.endsWith('/auth/oidc/config')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
    }
    return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'UNAUTHORIZED', message: 'No session' }) });
  });
  await page.goto('/login');
  await expect(unreachable(page)).toBeVisible();

  await page.fill('#email', 'resident@example.dev');
  await page.fill('#password', 'not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(unreachable(page)).toBeVisible();

  apiUp = true;
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(unreachable(page)).toHaveCount(0);
});
