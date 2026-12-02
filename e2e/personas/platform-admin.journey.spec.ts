// Persona journey: platform admin (Cognito group `admin`). Sees every org from the super console, enters an org it
// does not belong to as a member, and manages that org's tournament. An org organizer is kept out of the console.
import { test, expect } from '@playwright/test';
import { loginWithCredentials } from '../utils/auth';
import { getTestData } from '../utils/test-data';
import { request, tokenFor } from '../utils/api-scenarios';

/** The org slugs GET /v1/orgs returns to a persona (403 unless the caller is a platform admin). */
const listOrgs = async (persona: 'admin' | 'organizer'): Promise<{ status: number; slugs: string[] }> => {
  const res = await request('GET', '/v1/orgs?limit=100', await tokenFor(persona));
  const items = res.status === 200 ? (res.body as { items: { slug: string }[] }).items : [];
  return { status: res.status, slugs: items.map((o) => o.slug) };
};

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
  // The console lists what the platform-admin API returns.
  const listed = await listOrgs('admin');
  expect(listed.status).toBe(200);
  expect(listed.slugs).toContain('demo-club');

  // Entering the org shows its tournaments, including the seeded one.
  await orgRow.getByRole('button', { name: /enter/i }).click();
  await expect(page).toHaveURL(/\/tournaments$/);
  // Read the seeded tournament's current name: the feature-tournament-admin settings spec renames it when both
  // run against one API stack (a local `playwright test` of every project).
  const seeded = (await request('GET', `/v1/tournaments/${tournamentId}`, await tokenFor('admin'))).body as { name: string };
  await expect(page.getByText(seeded.name).first()).toBeVisible();

  // The platform admin manages any tournament: settings and its organizer controls.
  await page.goto(`/tournaments/${tournamentId}/settings`);
  await page.getByRole('tab', { name: 'Access' }).click();
  await expect(page.getByText('Co-Organizers')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Add organizer' })).toBeVisible();
});

test('org organizer is kept out of the platform console', async ({ page }) => {
  await loginWithCredentials(page, 'organizer@courtmastr.com', 'organizer123');
  await page.goto('/super/orgs');
  await expect(page).not.toHaveURL(/\/super\//);
  await expect(page.getByRole('heading', { name: 'All Organizations' })).toHaveCount(0);
  // The guard is the API, not only the router: the org list is refused to an org organizer.
  expect((await listOrgs('organizer')).status).toBe(403);
});
