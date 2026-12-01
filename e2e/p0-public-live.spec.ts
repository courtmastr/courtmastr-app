import { test, expect, type Page, type Request } from '@playwright/test';
import { createTournament, expectOk, generateBracket, idem, request, tokenFor } from './utils/api-scenarios';

// Spec 01: a scored point reaches the venue screen over the live socket, without waiting for the next poll, and a
// screen that drops off the network catches up (result included) as soon as it is back.

interface LiveScenario {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly point: () => Promise<void>;
  readonly finish: (score1: number, score2: number) => Promise<void>;
}

const seedLiveMatch = async (): Promise<LiveScenario> => {
  const t = await createTournament({
    label: 'Live Push',
    teams: [
      { first: ['Live', 'Placeholder'], last: ['Home', 'One'] },
      { first: ['Live', 'Placeholder'], last: ['Away', 'Two'] },
    ],
  });
  const admin = await tokenFor('admin');
  expectOk('live scores on', await request('PUT', `/v1/tournaments/${t.tournamentId}/entitlements`, admin, { liveScores: true }, idem()), [200]);
  const [match] = await generateBracket(t);
  if (!match) throw new Error('bracket produced no match');
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
  await t.client.command('POST', match.id, '/start', {});
  return {
    tournamentId: t.tournamentId,
    matchId: match.id,
    point: async () => {
      const current = (await t.client.match(match.id)) as { lastSeq?: number };
      await t.client.command('POST', match.id, '/points', { seq: (current.lastSeq ?? 0) + 1, side: 'participant1', delta: 1, gameNumber: 1 });
    },
    finish: async (score1, score2) => {
      await t.client.command('PUT', match.id, '/scores', { scores: [{ gameNumber: 1, score1, score2 }], complete: true });
    },
  };
};

const liveReads = (page: Page): Request[] => {
  const reads: Request[] = [];
  page.on('request', (r) => {
    if (/\/v1\/public\/tournaments\/[^/]+\/live(\?|$)/.test(r.url())) reads.push(r);
  });
  return reads;
};

const openDisplay = async (page: Page, tournamentId: string): Promise<void> => {
  const socket = page.waitForEvent('websocket', { timeout: 30_000 });
  await page.goto(`/tournaments/${tournamentId}/schedule?view=display`);
  await socket;
  await expect(page.locator('.display-live-card__score').first()).toBeVisible({ timeout: 30_000 });
};

test.describe('P0 - Public live scores', () => {
  test('a scored point reaches the venue screen within 2 s with no live poll in between', async ({ page }) => {
    test.setTimeout(120_000);
    const scenario = await seedLiveMatch();
    await openDisplay(page, scenario.tournamentId);
    const score = page.locator('.display-live-card__score').first();
    const before = (await score.textContent()) ?? '';
    const reads = liveReads(page);

    await scenario.point();
    await expect(score).not.toHaveText(before, { timeout: 2_000 });
    expect(reads).toHaveLength(0);
  });

  test('a screen back from 10 s offline shows the final result within 5 s', async ({ page, context }) => {
    test.setTimeout(120_000);
    const scenario = await seedLiveMatch();
    await openDisplay(page, scenario.tournamentId);

    await context.setOffline(true);
    const offlineAt = Date.now();
    for (let i = 0; i < 3; i += 1) await scenario.point();
    await scenario.finish(21, 15);
    // The spec's case is a screen offline for 10 s: hold the network down until that much time has passed.
    await expect.poll(() => Date.now() - offlineAt, { timeout: 15_000, intervals: [500] }).toBeGreaterThanOrEqual(10_000);
    await context.setOffline(false);

    await expect(page.getByText('No matches in progress')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('1 of 1 played')).toBeVisible({ timeout: 5_000 });
  });
});
