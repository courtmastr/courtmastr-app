// Persona journey: check-in volunteer. No account: the front desk enters the tournament's check-in PIN, checks
// players in (and undoes a mistake) at the desk, then unlocks the self check-in kiosk where a player checks in.
import { test, expect, type Page } from '@playwright/test';
import { createTournament, tokenFor } from '../utils/api-scenarios';
import { registrationStatus, setVolunteerPin, uniqueWord } from './support';

test.describe.configure({ mode: 'serial', timeout: 120_000 });

const PIN = '615243';

const enterDesk = async (page: Page, tournamentId: string): Promise<void> => {
  await page.goto(`/tournaments/${tournamentId}/checkin-access`);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
  await expect(page).toHaveURL(/checkin-kiosk/);
  await expect(page.getByText('Check-In Command Center')).toBeVisible();
};

test('check-in volunteer: PIN desk check-in with undo, then the self check-in kiosk', async ({ page, browser }) => {
  const family = uniqueWord();
  const t = await createTournament({
    label: `Check-in Journey ${family}`,
    type: 'singles',
    checkIn: false,
    teams: [{ first: ['Harper'], last: [family] }, { first: ['Rowan'], last: [family] }, { first: ['Emery'], last: [family] }],
  });
  const admin = await tokenFor('admin');
  await setVolunteerPin(t.tournamentId, 'checkin', PIN, admin);
  const [harper, rowan, emery] = t.registrationIds;

  // A wrong PIN is refused.
  await page.goto(`/tournaments/${t.tournamentId}/checkin-access`);
  await page.getByLabel('PIN').fill('000000');
  await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
  await expect(page.locator('.v-alert').filter({ hasText: 'PIN' })).toBeVisible();
  await expect(page).toHaveURL(/checkin-access/);

  // The desk: search by name, check Harper in, undo it, check Harper and Rowan in.
  await enterDesk(page, t.tournamentId);
  const search = page.getByPlaceholder('Type player name, reg ID, or bib #');
  const results = page.getByTestId('rapid-search-results');
  const checkInButtonFor = (name: string) => results.locator('.v-list-item, [data-testid^="search-suggestion"]', { hasText: name })
    .locator('[data-testid="search-suggestion-checkin-btn"]').first();

  await search.fill('Harper');
  await expect(results).toBeVisible();
  await checkInButtonFor('Harper').click();
  const undo = page.getByTestId('recent-undo-btn').first();
  await expect(undo).toBeVisible();
  await expect.poll(() => registrationStatus(t.tournamentId, harper, admin)).toBe('checked_in');

  await undo.click();
  await expect.poll(() => registrationStatus(t.tournamentId, harper, admin)).toBe('approved');

  for (const name of ['Harper', 'Rowan']) {
    await search.fill('');
    await search.fill(name);
    await expect(results).toBeVisible();
    await checkInButtonFor(name).click();
    await expect.poll(() => registrationStatus(t.tournamentId, name === 'Harper' ? harper : rowan, admin)).toBe('checked_in');
  }
  expect(await registrationStatus(t.tournamentId, emery, admin)).toBe('approved');

  // The kiosk (another device): staff unlock it with the same PIN, then Emery checks in by name.
  const kioskContext = await browser.newContext();
  const kiosk = await kioskContext.newPage();
  await kiosk.goto(`/tournaments/${t.tournamentId}/self-checkin`);
  const unlock = kiosk.getByTestId('kiosk-unlock');
  await expect(unlock).toBeVisible();
  await unlock.getByLabel('Front-desk PIN').fill(PIN);
  await unlock.getByRole('button', { name: 'Unlock Kiosk' }).click();
  await expect(unlock).toBeHidden();

  await kiosk.getByRole('textbox', { name: 'Type player name' }).fill('Emery');
  await kiosk.locator('.v-list-item', { hasText: 'Emery' }).click();
  await kiosk.getByRole('button', { name: 'Check In Me' }).click();
  await expect.poll(() => registrationStatus(t.tournamentId, emery, admin)).toBe('checked_in');

  // Searching again shows the player as checked in; the kiosk will not check them in twice.
  await kiosk.getByRole('textbox', { name: 'Type player name' }).fill('');
  await kiosk.getByRole('textbox', { name: 'Type player name' }).fill('Emery');
  await expect(kiosk.locator('.v-list-item', { hasText: 'Emery' })).toContainText('Checked In');
  await kioskContext.close();
});
