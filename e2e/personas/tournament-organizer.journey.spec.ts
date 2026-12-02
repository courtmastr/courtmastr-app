// Persona journey: tournament organizer (a tournament member with the organizer role, not an org member). Builds a
// category, approves the sign-ups, generates the bracket, schedules and publishes the matches, and puts a match
// on a court.
import { test, expect } from '@playwright/test';
import { createTournament, tokenFor } from '../utils/api-scenarios';
import { api, devUser, signIn, uniqueStamp } from './support';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

test('tournament organizer: categories, registrations, bracket, schedule, court assignment', async ({ page }) => {
  const stamp = uniqueStamp();
  const director = await devUser(`director.${stamp}@e2e.local`, 'Tournament Director');
  const t = await createTournament({ label: `Director Journey ${stamp}`, type: 'singles', courts: 2, checkIn: false, teams: [] });
  const admin = await tokenFor('admin');
  const base = `/v1/tournaments/${t.tournamentId}`;
  await api('POST', `${base}/members`, admin, { userId: director.userId, role: 'organizer' }, [200, 201]);

  await signIn(page, director.email);

  // 1. Categories: add one through the dialog.
  const categoryName = `Open Singles ${stamp}`;
  await page.goto(`/tournaments/${t.tournamentId}/categories`);
  await page.getByTestId('add-category-btn').click();
  const dialog = page.locator('.v-dialog').last();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('category-type-select').click();
  await page.getByRole('option', { name: 'Singles' }).click();
  await dialog.getByTestId('category-gender-select').click();
  await page.getByRole('option', { name: 'Open' }).click();
  const nameInput = dialog.getByTestId('category-name-input').locator('input');
  await nameInput.clear();
  await nameInput.fill(categoryName);
  await dialog.getByTestId('save-category-btn').click();
  await expect(page.locator('.category-card', { hasText: categoryName }).first()).toBeVisible();

  const categories = await api<{ items: { id: string; name: string }[] }>('GET', `${base}/categories?limit=100`, admin);
  const category = categories.items.find((c) => c.name === categoryName);
  expect(category, 'the category the organizer created').toBeTruthy();
  const categoryId = category?.id ?? '';

  // 2. Registrations: four players sign up (pending); the organizer approves them.
  const names = ['Avery Stone', 'Blake Rivers', 'Casey Moore', 'Drew Lane'];
  for (const [index, full] of names.entries()) {
    const [firstName, lastName] = full.split(' ');
    const player = await api<{ id: string }>('POST', `${base}/players`, admin, {
      firstName, lastName, email: `${firstName}.${stamp}.${index}@e2e.local`.toLowerCase(), phone: `555-01${index}0`, skillLevel: 5,
    });
    await api('POST', `${base}/registrations`, admin, { categoryId, participantType: 'player', playerId: player.id, status: 'pending' });
  }
  await page.goto(`/tournaments/${t.tournamentId}/registrations`);
  for (const full of names) {
    const row = page.locator('tr', { hasText: full });
    await expect(row).toContainText('Pending');
    await row.getByRole('button', { name: new RegExp(`approve`, 'i') }).first().click();
    await expect(row).toContainText('Approved');
  }

  const matchesOf = async (): Promise<{ id: string; round: number; matchNumber: number; bracketPosition?: { bracket?: string }; participant1Id?: string | null; participant2Id?: string | null; status: string; courtId?: string | null; scheduleStatus?: string | null; plannedStartAt?: string | null }[]> =>
    (await api<{ items: { id: string; round: number; matchNumber: number; bracketPosition?: { bracket?: string }; participant1Id?: string | null; participant2Id?: string | null; status: string; courtId?: string | null; scheduleStatus?: string | null; plannedStartAt?: string | null }[] }>('GET', `${base}/matches?limit=100&categoryId=${categoryId}`, admin)).items;

  // 3. Close registration and generate the bracket.
  await page.getByRole('button', { name: 'Move to Registration Closed' }).click();
  // State changes ask first (#277): "Close registration?" with its own confirm button.
  const closeDialog = page.getByRole('dialog').filter({ hasText: 'Close registration?' });
  await expect(closeDialog).toBeVisible();
  await closeDialog.getByRole('button', { name: 'Close registration', exact: true }).click();
  await expect(closeDialog).toBeHidden();
  await expect.poll(async () => (await api<{ state?: string }>('GET', base, admin)).state).toBe('REG_CLOSED');
  await page.goto(`/tournaments/${t.tournamentId}/categories`);
  const card = page.locator('.category-card', { hasText: categoryName }).first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: `Open actions menu for ${categoryName}` }).click();
  await page.getByRole('listitem').filter({ hasText: /^Generate Bracket$/ }).click();
  await expect(page.getByText('Bracket generated successfully!')).toBeVisible();
  // The organizer lands on the bracket; every first-round match has both players.
  await expect(page).toHaveURL(/\/(smart-bracket|brackets)/);
  await page.goto(`/tournaments/${t.tournamentId}/brackets?category=${categoryId}`);
  await expect(page.getByRole('heading', { name: 'Winner Bracket' })).toBeVisible();
  const firstRound = (await matchesOf()).filter((m) => m.round === 1 && m.bracketPosition?.bracket === 'winners');
  expect(firstRound).toHaveLength(2);
  for (const m of firstRound) expect(m.participant1Id && m.participant2Id).toBeTruthy();

  // 4. Schedule the matches and publish the times (round 2 copy: "Schedule matches", "Create draft", "Publish N matches").
  await page.goto(`/tournaments/${t.tournamentId}/categories`);
  await page.getByRole('button', { name: `Schedule Matches for ${categoryName}` }).click();
  const scheduleDialog = page.getByRole('dialog', { name: /^Schedule matches/ });
  await expect(scheduleDialog).toBeVisible();
  // The dialog starts at "now"; late in the evening seven matches run past midnight and leave the venue day. Start at
  // 09:00 today so the run does not depend on the clock.
  const today = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  await scheduleDialog.getByLabel('Start time').fill(`${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}T09:00`);
  await scheduleDialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(scheduleDialog.getByText('Draft Ready')).toBeVisible();
  await expect.poll(async () => (await matchesOf()).filter((m) => m.plannedStartAt).length).toBe(7);
  await scheduleDialog.getByRole('button', { name: 'Publish 7 matches' }).click();
  await expect(scheduleDialog).toBeHidden();
  await expect.poll(async () => (await matchesOf()).filter((m) => m.scheduleStatus === 'published').length).toBe(7);

  // 5. Court assignment from Match Control. Auto-assign off, so the organizer picks the court; the players check in
  //    at the desk first (a match waits for check-in).
  await page.goto(`/tournaments/${t.tournamentId}/match-control`);
  const autoAssign = page.getByRole('checkbox', { name: 'Auto-assign' });
  await expect(page.getByText('Waiting for check-in').first()).toBeVisible();
  await autoAssign.uncheck();
  await expect(autoAssign).not.toBeChecked();

  await page.goto(`/tournaments/${t.tournamentId}/registrations`);
  for (const full of names) {
    const row = page.locator('tr', { hasText: full });
    await row.getByRole('button', { name: `Check in ${full}` }).click();
    await expect(row).toContainText(/checked.in/i);
  }

  await page.goto(`/tournaments/${t.tournamentId}/match-control`);
  await expect(page.getByRole('checkbox', { name: 'Auto-assign' })).not.toBeChecked();
  await expect(page.getByText('Waiting for check-in')).toHaveCount(0);
  await page.getByRole('button', { name: 'Assign' }).first().click();
  const assignDialog = page.getByRole('dialog', { name: /Assign Match → Court 1/ });
  await expect(assignDialog).toBeVisible();
  const choice = assignDialog.getByRole('listitem').first();
  const [, matchNumber] = /Match #(\d+)/.exec(await choice.innerText()) ?? [];
  await choice.click();
  await assignDialog.getByRole('button', { name: 'Assign to Court' }).click();
  await expect(assignDialog).toBeHidden();

  const court1 = t.courtIds[0];
  await expect.poll(async () => (await matchesOf()).filter((m) => m.courtId === court1).map((m) => ({ status: m.status, matchNumber: String(m.matchNumber) })))
    .toEqual([{ status: 'ready', matchNumber }]);
  await expect(page.getByText('No match assigned')).toHaveCount(1);
});
