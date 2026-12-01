// Mobile app (apps/mobile), player: signs in with the email the organizer entered (linked automatically), sees that
// the doubles partner is here, checks in with "I am here", then sees the on-deck call (Today and an alert in Me)
// and the court assignment.
import { test, expect, type Page } from '@playwright/test';
import { createTournament, generateBracket, readMatch, tokenFor } from '../utils/api-scenarios';
import { api, devUser, uniqueWord } from '../personas/support';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const signInApp = async (page: Page, email: string): Promise<void> => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('persona-pass-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/tabs\/today/);
};

const pullToday = async (page: Page): Promise<void> => {
  await page.goto('/tabs/today');
};

test('player: partner present, self check-in, on deck and court alerts', async ({ page }) => {
  const word = uniqueWord();
  const t = await createTournament({
    label: `Mobile Player ${word}`,
    type: 'doubles',
    checkIn: true,
    emailPrefix: `mobile.${word.toLowerCase()}`,
    teams: [
      { first: ['Harper', 'Indigo'], last: [word, word] },
      { first: ['Jules', 'Kai'], last: [word, word] },
    ],
  });
  const admin = await tokenFor('admin');
  const [me, partner] = t.playerIds[0];
  const players = await api<{ items: { id: string; email?: string | null }[] }>('GET', `/v1/tournaments/${t.tournamentId}/players?limit=100`, admin);
  const mine = { email: String(players.items.find((p) => p.id === me)?.email) };
  await devUser(mine.email, `Harper ${word}`);

  // The partner is checked in at the desk before any match exists.
  await api('PUT', `/v1/tournaments/${t.tournamentId}/players/${partner}/attendance`, admin, { disposition: 'present' });

  await signInApp(page, mine.email);
  await expect(page.getByTestId('today-entered')).toContainText(`Your partner Indigo ${word} is here`);

  // The draw makes the match; Today offers check-in for it.
  const [match] = await generateBracket(t);
  await pullToday(page);
  await page.getByRole('link', { name: 'Check in' }).click();
  await expect(page).toHaveURL(new RegExp(`/tabs/check-in/${t.tournamentId}/${match.id}`));
  await page.getByRole('button', { name: 'I am here' }).click();
  await expect(page.getByText('You are already checked in.')).toBeVisible();

  // The desk calls the match to Court 1 (on deck), then puts it on the court.
  const { version } = await t.client.match(match.id);
  await t.client.send('POST', `/courts/${t.courtIds[0]}/call`, { matchId: match.id, override: { reason: 'E2E: opponents not here yet' } }, { 'if-match': `"${version}"` }, [200]);
  await pullToday(page);
  await expect(page.getByText(/On deck, Court 1/)).toBeVisible();
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
  await expect.poll(async () => (await readMatch(t.tournamentId, match.id)).courtId).toBe(t.courtIds[0]);
  await pullToday(page);
  await expect(page.getByText(/Go to Court 1/)).toBeVisible();

  // The call reaches the player as an alert in Me.
  await page.goto('/tabs/me');
  const alerts = page.locator('ion-list').filter({ hasText: 'Alerts' });
  await expect(alerts.getByText('Your match is being called')).toBeVisible();
  await expect(alerts.getByText('please report to Court 1.')).toBeVisible();
});
