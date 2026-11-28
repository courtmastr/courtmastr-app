// Persona journey: org organizer of the demo club. Creates a tournament through the wizard, opens registration
// (which publishes it: a tournament is public once it leaves draft) and finds it on the org's public home page.
import { test, expect } from '@playwright/test';
import { loginWithCredentials } from '../utils/auth';
import { TournamentCreatePage } from '../models/TournamentCreatePage';
import { request, tokenFor } from '../utils/api-scenarios';

const statusOf = async (tournamentId: string): Promise<unknown> =>
  ((await request('GET', `/v1/tournaments/${tournamentId}`, await tokenFor('organizer'))).body as { status?: unknown }).status;

test.describe.configure({ mode: 'serial' });

test('org organizer: create a tournament and publish it', async ({ page }) => {
  const name = `Organizer Journey Open ${Date.now()}`;
  await loginWithCredentials(page, 'organizer@courtmastr.com', 'organizer123');

  const create = new TournamentCreatePage(page);
  await create.goto();
  const day = new Date(Date.now() + 7 * 86_400_000).toISOString().split('T')[0];
  await create.fillBasicInfo(name, 'Created by the org organizer persona journey', 'Journey Hall', day, day);
  await create.selectFormat('single_elimination');
  await create.selectCategories(["Men's Singles"]);
  await create.configureCourts(2);
  await create.submit();

  await expect(page.getByText('Tournament created.')).toBeVisible();

  // The organizer's dashboard lists it as an upcoming draft; open it.
  await page.goto('/dashboard');
  const upcoming = page.locator('div', { hasText: name }).filter({ has: page.getByRole('link', { name: 'Manage' }) }).last();
  // The dashboard loads its lists after sign-in; give it the same 15 s as the other loads in this journey.
  await expect(upcoming).toContainText('Draft', { timeout: 15_000 });
  await upcoming.getByRole('link', { name: 'Manage' }).click();
  await expect(page).toHaveURL(/\/tournaments\/[0-9A-Z]+$/);
  const tournamentId = new URL(page.url()).pathname.split('/')[2];
  await expect(page.getByText(name).first()).toBeVisible();
  expect(await statusOf(tournamentId)).toBe('draft');

  // Publish: open registration from the Manage menu.
  await page.getByRole('button', { name: /manage/i }).click();
  await page.getByRole('menuitem', { name: 'Open Registration' }).or(page.locator('.v-list-item', { hasText: 'Open Registration' })).first().click();
  await expect.poll(() => statusOf(tournamentId)).toBe('registration');

  // Signed out, anyone finds it on the org's public home page and can open its public schedule.
  await page.context().clearCookies();
  await page.evaluate(() => window.localStorage.clear());
  // The org's public list is a read model the projector rebuilds shortly after the change (debounced, like
  // CloudFront + S3 in production); the page reads it once, so open it after the rebuild has landed.
  await expect.poll(async () => {
    const listed = (await request('GET', '/v1/public/orgs/demo-club/tournaments?when=upcoming')).body as { items?: { id: string }[] };
    return (listed.items ?? []).some((item) => item.id === tournamentId);
  }, { timeout: 30_000 }).toBe(true);
  await page.goto('/demo-club');
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
  await page.goto(`/tournaments/${tournamentId}/schedule`);
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
});
