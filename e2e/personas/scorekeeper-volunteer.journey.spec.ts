// Persona journey: scorekeeper volunteer. No account: enters the tournament's scorekeeper PIN, opens the match on
// the court, starts it and scores it point by point to the end, including an undo and taps made while offline that
// replay once the device reconnects (ADR 4.6 outbox). The match is a semi-final: once it is complete, the final
// shows the winner (the server advances the bracket with the completion; nothing in the browser does).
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

test('scorekeeper volunteer: PIN, start, score a full match with undo and offline replay, winner advances', async ({ page, context, browser }) => {
  const word = uniqueWord();
  const t = await createTournament({
    label: `Scoring Journey ${word}`,
    type: 'singles',
    pointsToWin: POINTS_TO_WIN,
    teams: [
      { first: ['Morgan'], last: [word] },
      { first: ['Jordan'], last: [word] },
      { first: ['Casey'], last: [word] },
      { first: ['Riley'], last: [word] },
    ],
  });
  const admin = await tokenFor('admin');
  await setVolunteerPin(t.tournamentId, 'scorekeeper', PIN, admin);
  // Morgan's first-round match (a semi-final of four).
  const morganRegistration = t.registrationIds[0];
  const match = (await generateBracket(t)).find((m) => m.round === 1 && [m.participant1Id, m.participant2Id].includes(morganRegistration));
  if (!match) throw new Error("Morgan's first-round match was not generated");
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
  const { tournamentId } = t;

  // PIN access lands on the volunteer's match list.
  await page.goto(`/tournaments/${tournamentId}/scoring-access`);
  await expect(page.getByText('Scorekeeper PIN', { exact: true })).toBeVisible();
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
  await expect(page).toHaveURL(/scoring-kiosk/);
  await expect(page.getByRole('heading', { name: 'Score matches' })).toBeVisible();

  // Open the match on Court 1 and start it.
  const queued = page.getByRole('listitem').filter({ hasText: 'Court 1 | Round 1' });
  await queued.getByRole('button', { name: 'Score' }).click();
  await expect(page).toHaveURL(new RegExp(`/matches/${match.id}/score`));
  // The ready screen names both sides and asks who serves first (#280).
  await page.getByTestId('scoring-ready').getByRole('button').first().click();
  await page.getByRole('button', { name: 'Start Match' }).click();
  await expect(page.locator('.score-card').first()).toBeVisible();
  await expect.poll(async () => (await readMatch(tournamentId, match.id)).status).toBe('in_progress');

  const tap = async (side: 0 | 1, expected: [number, number]): Promise<void> => {
    await page.locator('.score-card').nth(side).click();
    await expect.poll(() => shownScores(page)).toEqual(expected);
  };
  // Which card is Morgan's: participant 1 is not always the first registration.
  const morgan: 0 | 1 = match.participant1Id === morganRegistration ? 0 : 1;
  const opponent: 0 | 1 = morgan === 0 ? 1 : 0;
  const score = (m: number, j: number): [number, number] => (morgan === 0 ? [m, j] : [j, m]);

  await tap(morgan, score(1, 0));
  await tap(opponent, score(1, 1));
  await tap(opponent, score(1, 2));
  await expect.poll(() => serverScores(tournamentId, match.id)).toEqual(score(1, 2));

  // Undo: the opponent's last point was a mistake; one button removes the last rally (#279).
  await page.getByTestId('undo-last-point').click();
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
  // The deciding game is confirmed through the "End the match?" dialog (#279).
  await page.getByRole('button', { name: 'Confirm game and end match' }).click();
  await page.getByRole('button', { name: 'End match', exact: true }).click();

  await expect.poll(async () => {
    const final = await readMatch(tournamentId, match.id);
    return { status: final.status, winnerId: final.winnerId };
  }, { timeout: 30_000 }).toEqual({ status: 'completed', winnerId: morganRegistration });
  await expect(page.locator('.score-card')).toHaveCount(0);

  // Advancement (#221): the server put the winner into the final in the same transaction as the completion.
  await expect.poll(async () => {
    const final = (await t.client.matches(t.categoryId)).find((m) => m.round === 2);
    return [final?.participant1Id, final?.participant2Id].includes(morganRegistration);
  }).toBe(true);
  // The organizer's match list shows it: the final (Round 2) now carries Morgan's name. (A PIN session cannot
  // list registrations, SEC-08, so the volunteer's own match list has no player names to check.)
  const organizer = await browser.newContext({ storageState: 'e2e/.auth/admin.json' });
  try {
    const staffPage = await organizer.newPage();
    await staffPage.goto(`/tournaments/${tournamentId}/matches`);
    // The final still waits for its second player, so it is folded under 'Not ready' (#254).
    const notReady = staffPage.getByTestId('not-ready-matches');
    await notReady.getByRole('button', { name: /Not ready \(1\)/ }).click({ timeout: 15_000 });
    await expect(notReady.getByRole('listitem').filter({ hasText: 'Round 2' }).filter({ hasText: t.teamNames[0] })).toBeVisible({ timeout: 15_000 });
  } finally {
    await organizer.close();
  }
});
