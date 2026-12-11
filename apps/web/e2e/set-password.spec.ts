import { expect, test } from '@playwright/test';

const TOKEN = '11111111-1111-4111-8111-111111111111.' + 'A'.repeat(43);
const PASSWORD = 'Correct-horse-battery-9';

test.describe('Set password from an invite link', () => {
  test('sets the password, hides the token from the address bar and points to sign in', async ({ page }) => {
    let posted: unknown;
    await page.route('**/api/v1/auth/set-password', async (route) => {
      posted = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.goto(`/set-password#token=${encodeURIComponent(TOKEN)}`);
    await expect(page.getByRole('heading', { name: 'Set your password' })).toBeVisible();
    await expect(page).toHaveURL(/\/set-password$/);

    await page.fill('#new-password', PASSWORD);
    await page.fill('#confirm-password', PASSWORD);
    await page.getByRole('button', { name: 'Set password' }).click();

    await expect(page.getByRole('heading', { name: /Password set/ })).toBeVisible();
    expect(posted).toEqual({ token: TOKEN, newPassword: PASSWORD });
    await page.getByRole('link', { name: 'Go to sign in' }).click();
    await expect(page).toHaveURL(/\/login/);
  });

  test('shows the server error for an invalid or expired link and keeps the form', async ({ page }) => {
    await page.route('**/api/v1/auth/set-password', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'INVALID_PASSWORD_TOKEN', message: 'This link is invalid or has expired' }),
      }));
    await page.goto(`/set-password#token=${encodeURIComponent(TOKEN)}`);
    await page.fill('#new-password', PASSWORD);
    await page.fill('#confirm-password', PASSWORD);
    await page.getByRole('button', { name: 'Set password' }).click();
    await expect(page.getByText('This link is invalid or has expired')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Set password' })).toBeEnabled();
  });

  test('refuses mismatched passwords without calling the API', async ({ page }) => {
    let called = false;
    await page.route('**/api/v1/auth/set-password', (route) => {
      called = true;
      return route.abort();
    });
    await page.goto(`/set-password#token=${encodeURIComponent(TOKEN)}`);
    await page.fill('#new-password', PASSWORD);
    await page.fill('#confirm-password', PASSWORD + 'x');
    await page.getByRole('button', { name: 'Set password' }).click();
    await expect(page.getByText('The passwords do not match.')).toBeVisible();
    expect(called).toBe(false);
  });

  test('explains a link without a token', async ({ page }) => {
    await page.goto('/set-password');
    await expect(page.getByRole('heading', { name: 'This link is incomplete' })).toBeVisible();
  });
});
