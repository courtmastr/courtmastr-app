// QA-02: from Registration Open, both Event Center "Start Tournament" actions reach Live through Match Control's
// confirmed steps (one code path), and a refused step keeps the last good state and can be retried.
import { test, expect, type Page } from '@playwright/test';
import { createTournament, tokenFor } from './utils/api-scenarios';
import { api } from './personas/support';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const stateOf = async (tournamentId: string): Promise<string> =>
  (await api<{ state?: string }>('GET', `/v1/tournaments/${tournamentId}`, await tokenFor('admin'))).state ?? '';

/** Confirms each lifecycle step in Match Control's banner until the tournament is Live; returns the dialog titles. */
const stepToLive = async (page: Page, tournamentId: string): Promise<string[]> => {
  const titles: string[] = [];
  for (let step = 0; step < 6 && (await stateOf(tournamentId)) !== 'LIVE'; step += 1) {
    const before = await stateOf(tournamentId);
    await page.getByRole('button', { name: /^Move to / }).click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByTestId('state-change-confirm') });
    await expect(dialog).toBeVisible();
    titles.push((await dialog.locator('.v-card-title, h2').first().innerText()).trim());
    const ack = dialog.getByTestId('state-change-ack');
    if (await ack.isVisible()) await ack.locator('input').check();
    await dialog.getByTestId('state-change-confirm').click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => stateOf(tournamentId)).not.toBe(before);
  }
  return titles;
};

const fixture = async (label: string): Promise<string> =>
  (await createTournament({ label, type: 'singles', courts: 1, checkIn: false, teams: [] })).tournamentId;

test('the dashboard shows one next-step button; Start Tournament lives in the Manage menu', async ({ page }) => {
  // Redesign PR 8: the step banner is gone, so the header holds the only next-step button.
  const tournamentId = await fixture('QA02 Main');
  expect(await stateOf(tournamentId)).toBe('REG_OPEN');
  await page.goto(`/tournaments/${tournamentId}`);
  await expect(page.getByTestId('page-header-primary')).toHaveText('Review Registrations');
  await expect(page.getByRole('button', { name: 'Start Tournament' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Manage' }).click();
  await expect(page.getByTestId('manage-start-tournament')).toBeVisible();
});

test('Manage, Start Tournament reaches Live with the same confirmations', async ({ page }) => {
  const main = await fixture('QA02 Ref');
  await page.goto(`/tournaments/${main}/match-control`);
  const reference = await stepToLive(page, main);

  const tournamentId = await fixture('QA02 Manage');
  await page.goto(`/tournaments/${tournamentId}`);
  await page.getByRole('button', { name: 'Manage' }).click();
  await page.getByTestId('manage-start-tournament').click();
  await expect(page).toHaveURL(new RegExp(`/tournaments/${tournamentId}/match-control`));
  const titles = await stepToLive(page, tournamentId);
  expect(await stateOf(tournamentId)).toBe('LIVE');
  expect(titles).toEqual(reference);
});

test('a refused step shows the reason, keeps the last good state and can be pressed again', async ({ page }) => {
  const tournamentId = await fixture('QA02 Refused');
  await page.goto(`/tournaments/${tournamentId}/match-control`);
  // The first step fails once at the server.
  let failed = false;
  await page.route(`**/v1/tournaments/${tournamentId}/state-transitions`, async (route) => {
    if (failed) return route.continue();
    failed = true;
    await route.fulfill({ status: 409, contentType: 'application/problem+json', body: JSON.stringify({ type: 'about:blank', title: 'Conflict', status: 409, detail: 'Test refusal: try again' }) });
  });
  await page.getByRole('button', { name: /^Move to / }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByTestId('state-change-confirm') });
  await dialog.getByTestId('state-change-confirm').click();
  await expect(page.getByText('Test refusal: try again').first()).toBeVisible();
  expect(await stateOf(tournamentId)).toBe('REG_OPEN');
  // Pressed again (the dialog stays open on failure, or reopens from the banner), it goes through.
  if (!(await dialog.isVisible())) await page.getByRole('button', { name: /^Move to / }).click();
  await dialog.getByTestId('state-change-confirm').click();
  await expect.poll(() => stateOf(tournamentId)).toBe('REG_CLOSED');
});
