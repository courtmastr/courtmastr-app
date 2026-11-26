// Persona journey: platform admin (Cognito group `admin`). Sees every org from the super console, enters an org it
// does not belong to as a member, and manages that org's tournament. An org organizer is kept out of the console.
import { test, expect } from '@playwright/test';
import { loginWithCredentials } from '../utils/auth';
import { getTestData } from '../utils/test-data';

test.describe.configure({ mode: 'serial' });

test('platform admin: super console, enter an org, manage its tournament', async ({ page }) => {
  const { tournamentId } = await getTestData();
  await loginWithCredentials(page, 'admin@courtmastr.com', 'admin123');

  await page.goto('/super/dashboard');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  await page.goto('/super/orgs');
  await expect(page.getByRole('heading', { name: 'All Organizations' })).toBeVisible();
  const orgRow = page.locator('tr', { hasText: 'demo-club' });
  await expect(orgRow).toBeVisible();
  await expect(orgRow.getByText('Active')).toBeVisible();

  // Entering the org shows its tournaments, including the seeded one.
  await orgRow.getByRole('button', { name: /enter/i }).click();
  await expect(page).toHaveURL(/\/tournaments$/);
  await expect(page.getByText('Seed Tournament - Levels Ready').first()).toBeVisible();

  // The platform admin manages any tournament: settings and its organizer controls.
  await page.goto(`/tournaments/${tournamentId}/settings`);
  await expect(page.getByText('Co-Organizers')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Add organizer' })).toBeVisible();
});

test('org organizer is kept out of the platform console', async ({ page }) => {
  await loginWithCredentials(page, 'organizer@courtmastr.com', 'organizer123');
  await page.goto('/super/orgs');
  await expect(page).not.toHaveURL(/\/super\//);
  await expect(page.getByRole('heading', { name: 'All Organizations' })).toHaveCount(0);
});
