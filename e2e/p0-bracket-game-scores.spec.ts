import { test, expect } from './fixtures/auth-fixtures';
import { createTournament, generateBracket } from './utils/api-scenarios';

// QA-20: the organizer bracket showed "2-0" while the public bracket showed "21-11, 21-14". A finished match box now
// shows its game scores, every game of a three-game match included.
test.describe('P0 - Organizer bracket game scores (QA-20)', () => {
  test('a completed three-game match shows all three game scores on the organizer bracket', async ({ page }) => {
    test.setTimeout(120_000);
    const t = await createTournament({
      label: 'Bracket Games',
      gamesPerMatch: 3,
      teams: [
        { first: ['Gia', 'Hal'], last: ['Games', 'One'] },
        { first: ['Ivo', 'Jen'], last: ['Games', 'Two'] },
      ],
    });
    const [match] = await generateBracket(t);
    if (!match) throw new Error('bracket produced no match');
    await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
    await t.client.command('POST', match.id, '/start', {});
    await t.client.command('PUT', match.id, '/scores', {
      scores: [
        { gameNumber: 1, score1: 21, score2: 18 },
        { gameNumber: 2, score1: 17, score2: 21 },
        { gameNumber: 3, score1: 21, score2: 15 },
      ],
      complete: true,
    });

    await page.goto(`/tournaments/${t.tournamentId}/brackets?category=${t.categoryId}`);
    const scores = page.getByTestId('bracket-game-scores');
    await expect(scores).toHaveCount(1, { timeout: 30_000 });
    await expect(scores).toContainText('21-18, 17-21, 21-15');
    await expect(scores).toHaveAttribute('aria-label', 'Game scores: game 1 21-18, game 2 17-21, game 3 21-15');
  });
});
