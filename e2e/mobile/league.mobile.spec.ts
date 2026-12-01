// Mobile app (apps/mobile), league player view (spec 05 5c): a player in the locked lineup reads "In the lineup";
// a player who arrived after the lock reads standby with the late flag. Both are roster entries linked by email.
// Fixtures in the card need publishLeagueFixtures (5a-2), which is not on the API yet.
import { test, expect, type Page } from '@playwright/test';
import { expectOk, idem, request, tokenFor } from '../utils/api-scenarios';
import { api, devUser, uniqueWord } from '../personas/support';

test.describe.configure({ mode: 'serial', timeout: 120_000 });

const DAY = new Date().toISOString().slice(0, 10);
const word = uniqueWord();
const SESSION = `Week ${word}`;
const emailOf = (name: string): string => `mobile.league.${name}.${word}@e2e.local`.toLowerCase();

const signInApp = async (page: Page, email: string): Promise<void> => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('persona-pass-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/tabs\/today/);
};

test.beforeAll(async () => {
  const admin = await tokenFor('admin');
  const orgs = await api<{ items: { id: string; slug: string }[] }>('GET', '/v1/orgs?limit=100', admin);
  const league = expectOk<{ id: string }>('create league', await request('POST', '/v1/tournaments', admin, {
    name: `Mobile League ${word}`,
    kind: 'league',
    format: 'single_elimination',
    startDate: `${DAY}T00:00:00Z`,
    endDate: `${DAY}T23:00:00Z`,
    orgId: orgs.items.find((o) => o.slug === 'demo-club')?.id,
    settings: { minRestTimeMinutes: 0, gamesPerMatch: 1, pointsToWin: 21 },
  }, idem()), [201]);
  const base = `/v1/tournaments/${league.id}`;
  const people = ['ana', 'ben', 'cal', 'dee', 'eve'];
  const playerIds: Record<string, string> = {};
  for (const name of people) {
    playerIds[name] = (await api<{ id: string }>('POST', `${base}/players`, admin, { firstName: name[0].toUpperCase() + name.slice(1), lastName: word, email: emailOf(name) }, [201])).id;
  }
  const session = await api<{ id: string; version: number }>('POST', `${base}/league-sessions`, admin, { name: SESSION, day: DAY, startAt: `${DAY}T18:00:00Z`, endAt: `${DAY}T21:00:00Z` }, [201]);
  const personIds: string[] = [];
  for (const name of ['ana', 'ben', 'cal', 'dee']) {
    personIds.push((await api<{ personId: string }>('PUT', `${base}/players/${playerIds[name]}/attendance`, admin, { disposition: 'present', dateKey: DAY }, [200])).personId);
  }
  expectOk('lock lineup', await request('POST', `${base}/league-sessions/${session.id}/lineup`, admin, { personIds }, { ...idem(), 'if-match': `"${session.version}"` }), [200]);
  // Eve arrives after the lock.
  await api('PUT', `${base}/players/${playerIds.eve}/attendance`, admin, { disposition: 'present', dateKey: DAY }, [200]);
  await devUser(emailOf('ana'), `Ana ${word}`);
  await devUser(emailOf('eve'), `Eve ${word}`);
});

test('league: a lineup player reads "In the lineup"', async ({ page }) => {
  await signInApp(page, emailOf('ana'));
  const card = page.getByTestId('today-league-session').filter({ hasText: SESSION });
  await expect(card).toContainText(`Mobile League ${word}`);
  await expect(card.getByTestId('today-league-status')).toHaveText('In the lineup');
});

test('league: a late arrival reads standby, arrived after the lock', async ({ page }) => {
  await signInApp(page, emailOf('eve'));
  const card = page.getByTestId('today-league-session').filter({ hasText: SESSION });
  await expect(card.getByTestId('today-league-status')).toHaveText('Standby: arrived after the lineup was locked');
  // A roster-only player has no entry card; the league card speaks for them.
  await expect(page.getByTestId('today-not-linked')).toHaveCount(0);
});
