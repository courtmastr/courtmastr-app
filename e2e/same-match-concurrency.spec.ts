// Two devices score the SAME match at once, and one of them drops off the network and comes back (TO-07, ADR 4.6).
// Every tap goes through the ScoreOutbox to POST /points with a per-match seq. The checks:
// - no point is applied twice (a lost response is replayed with the same Idempotency-Key and deduplicated),
// - a tap the server refuses (SEQ_CONFLICT after the other device moved the match) is toasted, never silent,
// - every tap is either on the server or reported as dropped, and both screens converge on the server's score.
// Seeded through the API stack (e2e/utils/api-scenarios.ts).
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { loginWithCredentials } from './utils/auth';
import { readMatch, seedScoringScenario, tokenFor, TournamentClient } from './utils/api-scenarios';

test.describe.configure({ mode: 'serial', timeout: 240_000 });

// Records every toast the page shows (v-snackbar text), so a test can prove a refusal was not silent.
const recordToasts = async (context: BrowserContext): Promise<void> => {
  await context.addInitScript(() => {
    const seen = new WeakSet<Node>();
    const log: string[] = [];
    (window as unknown as { __toasts: string[] }).__toasts = log;
    const scan = (): void => {
      document.querySelectorAll('.v-snackbar__content').forEach((node) => {
        if (seen.has(node)) return;
        seen.add(node);
        log.push((node.textContent ?? '').trim());
      });
    };
    new MutationObserver(scan).observe(document, { childList: true, subtree: true });
  });
};

const toasts = async (page: Page): Promise<string[]> =>
  page.evaluate(() => [...((window as unknown as { __toasts?: string[] }).__toasts ?? [])]);

/** Points the outbox reported as not applied ("N point(s) not applied"). */
const droppedReported = (log: readonly string[]): number =>
  log.reduce((sum, text) => {
    const found = /(\d+) points? not applied/.exec(text);
    return sum + (found ? Number(found[1]) : 0);
  }, 0);

const shownScores = async (page: Page): Promise<[number, number]> => {
  const values = await page.locator('.score-card__score').allTextContents();
  return [Number(values[0]?.trim() || '0'), Number(values[1]?.trim() || '0')];
};

const apiScores = async (tournamentId: string, matchId: string): Promise<[number, number]> => {
  const match = await readMatch(tournamentId, matchId);
  const game = match.scores?.[0];
  return [Number(game?.score1 ?? 0), Number(game?.score2 ?? 0)];
};

const tap = async (page: Page, side: 0 | 1): Promise<void> => {
  await page.locator('.score-card').nth(side).click();
};

/**
 * Taps and waits until the device has taken the tap: its own side moved (optimistic point) or it toasted a refusal.
 * A second tap while the first is still being saved is ignored by the per-tap guard, so taps are paced by this
 * event instead of a fixed wait (TO-08).
 */
const tapTaken = async (page: Page, side: 0 | 1): Promise<void> => {
  const shownBefore = (await shownScores(page))[side];
  const droppedBefore = droppedReported(await toasts(page));
  await tap(page, side);
  await expect
    .poll(async () => (await shownScores(page))[side] !== shownBefore || droppedReported(await toasts(page)) !== droppedBefore)
    .toBe(true);
};

const openScorer = async (page: Page, tournamentId: string, matchId: string): Promise<void> => {
  await page.goto(`/tournaments/${tournamentId}/matches/${matchId}/score`);
  await expect(page.locator('.score-card').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.score-card__score').first()).toHaveText('0', { timeout: 30_000 });
};

const converged = async (pages: readonly Page[], tournamentId: string, matchId: string): Promise<[number, number]> => {
  let server: [number, number] = [0, 0];
  await expect.poll(async () => {
    server = await apiScores(tournamentId, matchId);
    const views = await Promise.all(pages.map((p) => shownScores(p)));
    return views.every((v) => v[0] === server[0] && v[1] === server[1]);
  }, { timeout: 45_000, intervals: [500, 1000, 2000] }).toBe(true);
  return server;
};

test('two devices on one match: no lost or duplicated points, refusals toasted, offline replay converges', async ({ browser }) => {
  const scenario = await seedScoringScenario('ready');
  const { tournamentId, matchId } = scenario;
  await new TournamentClient(tournamentId, await tokenFor('admin')).command('POST', matchId, '/start', {});

  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  try {
    await recordToasts(contextA);
    await recordToasts(contextB);
    const a = await contextA.newPage();
    const b = await contextB.newPage();
    // Two different credentials: the API limits score writes per credential.
    await loginWithCredentials(a, 'admin@courtmastr.com', 'admin123', 30_000);
    await loginWithCredentials(b, 'scorekeeper@courtmastr.com', 'score123', 30_000);
    await openScorer(a, tournamentId, matchId);
    await openScorer(b, tournamentId, matchId);

    // 1. Both devices tap at the same time: A for participant 1, B for participant 2.
    const taps = 4;
    await Promise.all([
      (async () => { for (let i = 0; i < taps; i += 1) await tapTaken(a, 0); })(),
      (async () => { for (let i = 0; i < taps; i += 1) await tapTaken(b, 1); })(),
    ]);
    let server = await converged([a, b], tournamentId, matchId);
    const droppedConcurrent = droppedReported(await toasts(a)) + droppedReported(await toasts(b));
    // Every tap is accounted for exactly once: applied on the server or reported as dropped.
    expect(server[0] + server[1] + droppedConcurrent).toBe(taps * 2);
    expect(server[0]).toBeLessThanOrEqual(taps);
    expect(server[1]).toBeLessThanOrEqual(taps);
    test.info().annotations.push({ type: 'concurrent', description: `server=${server.join('-')} dropped=${droppedConcurrent}` });

    // 2. B goes offline, taps twice, comes back: the queued taps replay once each.
    const before = server;
    await contextB.setOffline(true);
    await tap(b, 1);
    await expect.poll(() => shownScores(b)).toEqual([before[0], before[1] + 1]);
    await tap(b, 1);
    await expect.poll(() => shownScores(b)).toEqual([before[0], before[1] + 2]);
    await expect.poll(async () => (await toasts(b)).some((t) => t.startsWith('Offline'))).toBe(true);
    expect(await apiScores(tournamentId, matchId)).toEqual(before);
    await contextB.setOffline(false);
    server = await converged([a, b], tournamentId, matchId);
    expect(server).toEqual([before[0], before[1] + 2]);

    // 3. B offline taps once; meanwhile A scores online. B's queued tap is refused on reconnect and that is toasted.
    const beforeConflict = server;
    const droppedBefore = droppedReported(await toasts(b));
    await contextB.setOffline(true);
    await tap(b, 1);
    await expect.poll(() => shownScores(b)).toEqual([beforeConflict[0], beforeConflict[1] + 1]);
    await tap(a, 0);
    await expect.poll(() => apiScores(tournamentId, matchId), { timeout: 30_000 }).toEqual([beforeConflict[0] + 1, beforeConflict[1]]);
    await contextB.setOffline(false);
    server = await converged([a, b], tournamentId, matchId);
    expect(server).toEqual([beforeConflict[0] + 1, beforeConflict[1]]);
    await expect.poll(async () => droppedReported(await toasts(b)) - droppedBefore, { timeout: 30_000 }).toBe(1);

    // 4. The server applies a tap but the answer is lost: the outbox retries with the same Idempotency-Key and the
    //    point is applied once, not twice.
    const beforeLost = server;
    const keys: string[] = [];
    let dropped = false;
    await b.route('**/matches/*/points', async (route) => {
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      if (!dropped) {
        dropped = true;
        await route.fetch();
        await route.abort('connectionreset');
        return;
      }
      await route.continue();
    });
    // The aborted answer never reaches the page, so the first response it sees is the retry's.
    const retried = b.waitForResponse((r) => r.url().includes('/points') && r.request().method() === 'POST', { timeout: 30_000 });
    await tap(b, 1);
    // The retry (same key) follows the aborted answer after the outbox's backoff.
    await retried;
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(1);
    server = await converged([a, b], tournamentId, matchId);
    expect(server).toEqual([beforeLost[0], beforeLost[1] + 1]);
    await b.unroute('**/matches/*/points');
  } finally {
    await contextA.close();
    await contextB.close();
  }
});
