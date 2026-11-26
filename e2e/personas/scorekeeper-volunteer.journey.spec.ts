// Persona journey: scorekeeper volunteer. No account: enters the tournament's scorekeeper PIN, opens the match on
// the court, starts it and scores it point by point to the end, including an undo and taps made while offline that
// replay once the device reconnects (ADR 4.6 outbox).
import { test, expect, type Page } from '@playwright/test';
import { createTournament, generateBracket, readMatch, tokenFor } from '../utils/api-scenarios';
import { setVolunteerPin, uniqueWord } from './support';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PIN = '842617';
const POINTS_TO_WIN = 5;

const shownScores = async (page: Page): Promise<[number, number]> => {
  const values = await page.locator('.score-card__score').allTextContents();
  return [Number(values[0]?.trim() || '0'), Number(values[1]?.trim() || '0')];
};

const serverScores = async (tournamentId: string, matchId: string): Promise<[number, number]> => {
  const game = (await readMatch(tournamentId, matchId)).scores?.[0];
  return [Number(game?.score1 ?? 0), Number(game?.score2 ?? 0)];
};

test('scorekeeper volunteer: PIN, start, score a full match with undo and offline replay', async ({ page, context }) => {
  const word = uniqueWord();
  const t = await createTournament({
    label: `Scoring Journey ${word}`,
    type: 'singles',
    pointsToWin: POINTS_TO_WIN,
    teams: [{ first: ['Morgan'], last: [word] }, { first: ['Jordan'], last: [word] }],
  });
  const admin = await tokenFor('admin');
  await setVolunteerPin(t.tournamentId, 'scorekeeper', PIN, admin);
  const [match] = await generateBracket(t);
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true });
  const { tournamentId } = t;

  // PIN access lands on the volunteer's match list.
  await page.goto(`/tournaments/${tournamentId}/scoring-access`);
  await expect(page.getByText('Scorekeeper PIN Access')).toBeVisible();
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
  await expect(page).toHaveURL(/scoring-kiosk/);
  await expect(page.getByRole('heading', { name: 'Match Scoring Queue' })).toBeVisible();

  // Open the match on Court 1 and start it.
  const queued = page.getByRole('listitem').filter({ hasText: 'Court 1 | Round 1' });
  await queued.getByRole('button', { name: 'Score' }).click();
  await expect(page).toHaveURL(new RegExp(`/matches/${match.id}/score`));
  await page.getByRole('button', { name: 'Start Match' }).click();
  await expect(page.locator('.score-card').first()).toBeVisible();
  await expect.poll(async () => (await readMatch(tournamentId, match.id)).status).toBe('in_progress');

  const tap = async (side: 0 | 1, expected: [number, number]): Promise<void> => {
    await page.locator('.score-card').nth(side).click();
    await expect.poll(() => shownScores(page)).toEqual(expected);
  };
  // Which card is Morgan's: participant 1 is not always the first registration.
  const morgan: 0 | 1 = match.participant1Id === t.registrationIds[0] ? 0 : 1;
  const jordan: 0 | 1 = morgan === 0 ? 1 : 0;
  const score = (m: number, j: number): [number, number] => (morgan === 0 ? [m, j] : [j, m]);

  await tap(morgan, score(1, 0));
  await tap(jordan, score(1, 1));
  await tap(jordan, score(1, 2));
  await expect.poll(() => serverScores(tournamentId, match.id)).toEqual(score(1, 2));

  // Undo: Jordan's last point was a mistake.
  await page.locator('.score-card').nth(jordan).getByRole('button', { name: 'Undo Point' }).click();
  await expect.poll(() => shownScores(page)).toEqual(score(1, 1));
  await expect.poll(() => serverScores(tournamentId, match.id)).toEqual(score(1, 1));

  // Offline: the taps are kept on the device and shown as pending, and the server does not move.
  await context.setOffline(true);
  await tap(morgan, score(2, 1));
  await tap(morgan, score(3, 1));
  await expect(page.getByTestId('pending-sync-badge')).toContainText('2 points pending sync');
  expect(await serverScores(tournamentId, match.id)).toEqual(score(1, 1));

  // Back online: the queued taps replay once each.
  await context.setOffline(false);
  await expect(page.getByTestId('pending-sync-badge')).toBeHidden({ timeout: 30_000 });
  await expect.poll(() => serverScores(tournamentId, match.id), { timeout: 30_000 }).toEqual(score(3, 1));

  // Finish the game and the match.
  await tap(morgan, score(4, 1));
  await tap(morgan, score(5, 1));
  await expect.poll(() => serverScores(tournamentId, match.id)).toEqual(score(5, 1));
  await page.getByRole('button', { name: 'Complete Game' }).click();

  const morganRegistration = t.registrationIds[0];
  await expect.poll(async () => {
    const final = await readMatch(tournamentId, match.id);
    return { status: final.status, winnerId: final.winnerId };
  }, { timeout: 30_000 }).toEqual({ status: 'completed', winnerId: morganRegistration });
  await expect(page.locator('.score-card')).toHaveCount(0);
});
