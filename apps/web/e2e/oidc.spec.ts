import { expect, test } from '@playwright/test';

test('shows the configured OIDC button and presents the existing MFA step after callback', async ({ page }) => {
  await page.route('**/api/v1/auth/oidc/config', (route) => route.fulfill({
    json: { enabled: true, displayName: 'Company SSO' },
  }));
  await page.route('**/api/v1/auth/oidc/start', (route) => {
    const callback = new URL('/login/oidc?code=fixture-code&state=fixture-state', route.request().url());
    return route.fulfill({ json: { url: callback.href } });
  });
  await page.route('**/api/v1/auth/oidc/callback', (route) => {
    expect(route.request().postDataJSON()).toEqual({ code: 'fixture-code', state: 'fixture-state' });
    return route.fulfill({ json: { mfaRequired: true, mode: 'verify', challenge: 'fixture-challenge' } });
  });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Company SSO' }).click();
  await expect(page.getByRole('heading', { name: 'Two-step verification' })).toBeVisible();
  await expect(page.getByLabel('Verification code')).toHaveAttribute('maxlength', '6');
  await expect(page).toHaveURL(/\/login\/oidc$/);
});

test('shows password sign-in when OIDC is disabled', async ({ page }) => {
  await page.route('**/api/v1/auth/oidc/config', (route) => route.fulfill({ json: { enabled: false } }));
  const response = page.waitForResponse('**/api/v1/auth/oidc/config');
  await page.goto('/login');
  await response;
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Sign in with / })).toHaveCount(0);
});
