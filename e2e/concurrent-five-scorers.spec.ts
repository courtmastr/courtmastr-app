// Five scorers on five phones score five courts at once (TO-07). Every tap goes through the ScoreOutbox to
// POST /points; the API's view of each match must hold every point, an undo must not be lost, and completing the
// game must complete the match with the right winner. Seeded through the API stack (e2e/utils/api-scenarios.ts).
import { test, expect, devices, type BrowserContext, type Page } from '@playwright/test';
import { loginWithCredentials } from './utils/auth';
import { readMatch, seedConcurrentScorersScenario, type ConcurrentScorersScenario } from './utils/api-scenarios';

test.describe.configure({ mode: 'serial', timeout: 240_000 });

type SeededMatch = ConcurrentScorersScenario['matches'][number];

const openScorer = async (page: Page, tournamentId: string, match: SeededMatch): Promise<void> => {
  await page.goto(`/tournaments/${tournamentId}/matches/${match.matchId}/score`);
  await expect(page.locator('.score-card').first()).toBeVisible({ timeout: 30_000 });
  // Names are not asserted: a scorekeeper cannot read the players list, so singles names show as Unknown (open
  // issue in docs/migration/E8_BACKEND_SPLIT.md). The match id in the URL pins the match.
  await expect(page.locator('.score-card__score').first()).toHaveText('0', { timeout: 30_000 });
};

const participantOneScore = async (page: Page): Promise<number> =>
  Number((await page.locator('.score-card__score').first().textContent())?.trim() || '0');

const tapParticipantOne = async (page: Page, points: number): Promise<void> => {
  for (let i = 0; i < points; i += 1) {
    const before = await participantOneScore(page);
    await page.locator('.score-card').first().tap();
    await expect.poll(() => participantOneScore(page), { timeout: 10_000 }).toBe(before + 1);
  }
};

const apiScore = async (tournamentId: string, matchId: string): Promise<[number, number]> => {
  const match = await readMatch(tournamentId, matchId);
  const game = match.scores?.[0];
  return [Number(game?.score1 ?? 0), Number(game?.score2 ?? 0)];
};

test('five concurrent mobile scorers keep every point, including an undo, and complete their matches', async ({ browser }) => {
  const scenario = await seedConcurrentScorersScenario();
  const contexts: BrowserContext[] = [];

  try {
    const scorerContexts = await Promise.all(scenario.matches.map(() => browser.newContext({ ...devices['Pixel 5'] })));
    contexts.push(...scorerContexts);
    const pages = await Promise.all(scorerContexts.map((context) => context.newPage()));

    // Each phone signs in as the scorekeeper persona and opens its court's match.
    for (const [index, page] of pages.entries()) {
      await loginWithCredentials(page, 'scorekeeper@courtmastr.com', 'score123', 30_000);
      await openScorer(page, scenario.tournamentId, scenario.matches[index]);
    }

    // The score panel stays touch friendly on a phone.
    const bounds = await pages[0].locator('.score-card').first().boundingBox();
    expect(bounds?.height ?? 0).toBeGreaterThanOrEqual(120);
    expect(bounds?.width ?? 0).toBeGreaterThanOrEqual(120);

    // One point each, all at once.
    await Promise.all(pages.map((page) => tapParticipantOne(page, 1)));
    for (const match of scenario.matches) {
      await expect.poll(() => apiScore(scenario.tournamentId, match.matchId), { timeout: 30_000 }).toEqual([1, 0]);
    }

    // Undo on the first phone reaches the API and leaves the others alone.
    const first = pages[0];
    await first.getByTestId('undo-last-point').tap();
    await expect.poll(() => participantOneScore(first), { timeout: 10_000 }).toBe(0);
    await expect(first.getByTestId('undo-last-point')).toBeDisabled();
    await expect.poll(() => apiScore(scenario.tournamentId, scenario.matches[0].matchId), { timeout: 30_000 }).toEqual([0, 0]);

    // Everyone scores to game point (first to 3) at once; no point is lost.
    await Promise.all(pages.map((page, index) => tapParticipantOne(page, index === 0 ? 3 : 2)));
    for (const match of scenario.matches) {
      await expect.poll(() => apiScore(scenario.tournamentId, match.matchId), { timeout: 30_000 }).toEqual([3, 0]);
    }

    // Completing the only game completes the match with participant 1 as the winner.
    await Promise.all(pages.map(async (page) => {
      // The only game decides the match: confirm it through the "End the match?" dialog (#279).
      const complete = page.getByRole('button', { name: 'Confirm game and end match' });
      await expect(complete).toBeEnabled({ timeout: 15_000 });
      await complete.tap();
      await page.getByRole('button', { name: 'End match', exact: true }).tap();
    }));
    for (const match of scenario.matches) {
      await expect.poll(async () => {
        const stored = await readMatch(scenario.tournamentId, match.matchId);
        return { status: stored.status, winnerId: stored.winnerId };
      }, { timeout: 30_000 }).toEqual({ status: 'completed', winnerId: match.participant1RegistrationId });
    }
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
