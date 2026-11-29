import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { testMfaCode } from '../../api/test/mfa-login-fixture';
import type { MfaChallenge } from '../app/login/mfa-step';

type Credentials = { email: string; password: string };

export async function login(page: Page, credentials: Credentials): Promise<void> {
  await page.goto('/login');
  await page.fill('#email', credentials.email);
  await page.fill('#password', credentials.password);
  const response = page.waitForResponse((result) =>
    result.url().endsWith('/api/v1/auth/login') && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const result = (await (await response).json()) as MfaChallenge | { user: unknown };
  if (!('mfaRequired' in result)) return;
  if (result.mode === 'enroll') {
    await expect(page.getByRole('textbox', { name: 'Setup key' })).toHaveValue(result.manualKey);
  }
  await page.getByRole('textbox', { name: 'Verification code' }).fill(await testMfaCode(credentials.email, result));
  await page.getByRole('button', { name: 'Verify code' }).click();
  if (result.mode === 'enroll') {
    await expect(page.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem')).toHaveCount(10);
    await page.getByRole('button', { name: 'Continue' }).click();
  }
}

export async function loginApi(request: APIRequestContext, credentials: Credentials): Promise<void> {
  const response = await request.post('/api/v1/auth/login', { data: credentials });
  expect(response.ok()).toBeTruthy();
  const result = (await response.json()) as MfaChallenge | { user: unknown };
  if (!('mfaRequired' in result)) return;
  const code = await testMfaCode(credentials.email, result);
  const verified = await request.post('/api/v1/auth/mfa/verify', { data: { challenge: result.challenge, code } });
  expect(verified.ok()).toBeTruthy();
}
