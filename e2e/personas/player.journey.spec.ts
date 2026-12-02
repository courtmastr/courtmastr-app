// Persona journey: player. Signs in with a fresh account, registers for a tournament's singles category, and once
// the organizer has drawn and published the schedule, finds their own next match on the player schedule page.
import { test, expect } from '@playwright/test';
import { createTournament, generateBracket, tokenFor } from '../utils/api-scenarios';
import { api, devUser, signIn, uniqueWord } from './support';

test.describe.configure({ mode: 'serial', timeout: 120_000 });

test('player: self-register, then see own schedule', async ({ page }) => {
  const family = uniqueWord();
  const opponent = { first: 'Quincy', last: family };
  const t = await createTournament({
    label: `Player Journey ${family}`,
    type: 'singles',
    checkIn: false,
    selfRegistration: true,
    teams: [{ first: [opponent.first], last: [opponent.last] }],
  });
  const categories = await api<{ items: { id: string; name: string }[] }>('GET', `/v1/tournaments/${t.tournamentId}/categories?limit=100`, await tokenFor('admin'));
  const categoryName = categories.items.find((c) => c.id === t.categoryId)?.name ?? '';
  const player = await devUser(`player.${family.toLowerCase()}@e2e.local`, `Riley ${family}`);

  // Register.
  await signIn(page, player.email);
  await page.goto(`/tournaments/${t.tournamentId}/register`);
  // Round 2: the entry form takes the player's details from their account (read-only).
  await expect(page.getByText('Enter this tournament')).toBeVisible();
  await expect(page.getByLabel('First name')).toHaveValue('Riley');
  await expect(page.getByLabel('Last name')).toHaveValue(family);
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(player.email);
  // The form can re-render while the account details load, which can swallow the first click on the category;
  // click until the box is checked.
  const categoryBox = page.getByLabel(categoryName);
  await expect(async () => {
    if (!(await categoryBox.isChecked())) await categoryBox.click();
    await expect(categoryBox).toBeChecked({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Submit entry' }).click();
  const success = page.getByTestId('self-registration-success');
  await expect(success.getByText('Entry sent')).toBeVisible();
  await expect(success).toContainText(categoryName);
  await expect(success.getByText('Your entry is confirmed.')).toBeVisible();

  const registrations = await api<{ items: { id: string; status: string; playerId: string }[] }>(
    'GET', `/v1/tournaments/${t.tournamentId}/registrations?limit=100`, await tokenFor('admin'),
  );
  const mine = registrations.items.filter((r) => !t.registrationIds.includes(r.id));
  expect(mine).toHaveLength(1);
  expect(mine[0].status).toBe('approved');

  // The organizer draws the bracket and publishes the schedule (over the API: the organizer journey covers the UI).
  const [match] = await generateBracket(t);
  expect([match.participant1Id, match.participant2Id]).toContain(mine[0].id);
  const draft = await t.client.send<{ scheduleVersion: number }>('POST', '/schedule', {
    categoryIds: [t.categoryId],
    courtIds: t.courtIds,
    // 09:00 today, not "now": late in the evening a start of now + 30 min leaves the venue day and no draft is made.
    startTime: new Date(new Date().setHours(9, 0, 0, 0)).toISOString(),
    respectLockedTimes: true,
  }, {}, [200, 201, 202]);
  await t.client.send('POST', '/schedule/publish', { categoryIds: [t.categoryId], scheduleVersion: draft.scheduleVersion }, {}, [200]);

  // The player finds their own schedule.
  await page.goto(`/tournaments/${t.tournamentId}/player`);
  await page.getByRole('textbox', { name: 'Search your name' }).fill('Riley');
  // A single match is picked straight away.
  await expect(page.getByText(`Riley ${family}`)).toBeVisible();
  await expect(page.getByText('Your Schedule')).toBeVisible();
  await expect(page.getByText('Next Match')).toBeVisible();
  await expect(page.getByText(`vs. ${opponent.first}`).first()).toBeVisible();
});
