import { test as base, expect } from '@playwright/test';
import { getTournamentId } from '../utils/test-data';
import { POST_LOGIN_URL_RE, waitForPostLoginLanding } from '../utils/auth';

export const test = base.extend({
  page: async ({ page }, use) => {
    await page.goto('/login');
    // A project storageState can already hold a session (the API stack's dev persona lives in localStorage);
    // /login is guest-only and then lands on the dashboard without a form.
    const emailField = page.getByLabel('Email');
    await expect.poll(async () => POST_LOGIN_URL_RE.test(page.url()) || (await emailField.isVisible()), { timeout: 10000 }).toBe(true);
    if (!POST_LOGIN_URL_RE.test(page.url())) {
      await emailField.fill('admin@courtmastr.com');
      await page.locator('input[type="password"]').fill('admin123');
      await page.getByRole('button', { name: 'Sign In' }).click();
      await waitForPostLoginLanding(page, 10000);
    }
    await use(page);
  },
});

export { expect, getTournamentId };
