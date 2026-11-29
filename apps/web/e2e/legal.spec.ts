import { expect, test } from '@playwright/test';

for (const pageName of ['Privacy', 'Terms']) {
  test(`${pageName} is accessible from registration and marked as a draft`, async ({ page }) => {
    await page.goto('/register');
    await page.getByRole('link', { name: pageName, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/${pageName.toLowerCase()}$`));
    await expect(page.getByText('Draft — requires legal review before publication').first()).toBeVisible();
    await expect(page.getByText(/\[PLACEHOLDER:/).first()).toBeVisible();
  });

  test(`${pageName} is linked in the footer from login`, async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('link', { name: pageName, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/${pageName.toLowerCase()}$`));
    await expect(page.getByText(/Open Question for Legal Counsel/)).toBeVisible();
  });
}
