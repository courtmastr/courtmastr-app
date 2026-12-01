// Mobile app (apps/mobile), scorer: a volunteer signs in with the tournament join code and the scorer PIN, opens the
// court, scores the match point by point to the end, and the result is official (revision 1). A correction with the
// same PIN session is refused: only staff correct results (spec 04).
import { test, expect } from '@playwright/test';
import { createTournament, generateBracket, readMatch, request, tokenFor } from '../utils/api-scenarios';
import { setVolunteerPin, uniqueWord } from '../personas/support';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PIN = '731942';
const POINTS_TO_WIN = 3;

test('scorer: join code and PIN, score a match to an official result, correction refused', async ({ page }) => {
  const word = uniqueWord();
  const t = await createTournament({
    label: `Mobile Scorer ${word}`,
    type: 'singles',
    pointsToWin: POINTS_TO_WIN,
    gamesPerMatch: 1,
    teams: [
      { first: ['Avery'], last: [word] },
      { first: ['Blake'], last: [word] },
    ],
  });
  const admin = await tokenFor('admin');
  await setVolunteerPin(t.tournamentId, 'scorekeeper', PIN, admin);
  const access = await request('GET', `/v1/tournaments/${t.tournamentId}/volunteer-access`, admin);
  const joinCode = String((access.body as { joinCode: string }).joinCode);
  const [match] = await generateBracket(t);
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });

  // Sign in on the PIN screen with the code as printed (lower case, hyphen) and the PIN.
  await page.goto('/scorer/pin');
  await page.getByLabel('Tournament code').fill(`${joinCode.slice(0, 3)}-${joinCode.slice(3)}`.toLowerCase());
  await page.getByLabel('Scorer PIN').fill(PIN);
  await page.getByRole('button', { name: /continue|start scoring|sign in/i }).click();

  // The courts list opens; the court with the match opens the pad.
  await page.getByText('Match on court').first().click();
  await expect(page).toHaveURL(new RegExp(`/score/${t.tournamentId}/${match.id}`));
  // Who serves first: the first side.
  await page.getByRole('group', { name: 'Who serves first?' }).getByRole('button').first().click();
  await page.getByRole('button', { name: 'Start match' }).click();

  const first = page.getByRole('button', { name: /^Point to / }).first();
  for (let i = 0; i < POINTS_TO_WIN; i++) await first.click();
  // The pad asks to confirm the match point before it sends the result.
  await expect(page.getByText(new RegExp(`Match to .*, ${POINTS_TO_WIN}-0\\?`))).toBeVisible();
  await page.getByRole('button', { name: /confirm/i }).click();
  await expect(page.getByText(/wins$|Match complete/).first()).toBeVisible();
  await expect.poll(async () => (await readMatch(t.tournamentId, match.id)).status, { timeout: 15_000 }).toBe('completed');
  const done = await readMatch(t.tournamentId, match.id) as { resultRevision?: number; winnerId?: string };
  expect(done.resultRevision).toBe(1);

  // The same PIN gives a scorekeeper session; a correction with it is refused.
  const session = await request('POST', '/v1/public/volunteer-sessions', undefined, { tournamentId: t.tournamentId, role: 'scorekeeper', pin: PIN });
  expect(session.status).toBe(201);
  const token = String((session.body as { sessionToken: string }).sessionToken);
  const correction = await request('POST', `/v1/tournaments/${t.tournamentId}/matches/${match.id}/corrections`, token, {
    scores: [{ score1: 0, score2: POINTS_TO_WIN }], reason: 'E2E: scorer may not correct',
  }, { 'if-match': '1', 'idempotency-key': crypto.randomUUID() });
  // A PIN session is not a credential the corrections route takes at all.
  expect(correction.status, JSON.stringify(correction.body)).toBe(401);
  expect((correction.body as { code?: string }).code).toBe('UNAUTHORIZED');
  const after = await readMatch(t.tournamentId, match.id) as { resultRevision?: number; winnerId?: string };
  expect(after.resultRevision).toBe(1);
  expect(after.winnerId).toBe(done.winnerId);
});
