import { test, expect } from './fixtures/auth-fixtures';
import { seedLeaderboardPoolToEliminationScenario } from './utils/api-scenarios';

// Seeded through the API (E8): 40 players in 10 pools, every pool match finished, the top 3 per pool cut to an
// elimination bracket and its first round finished. Seeding waits out the per-credential score-write limit.
test.describe.configure({ timeout: 240_000 });

test.describe('Leaderboard UI - pool to elimination category', () => {
  test('shows pool and category leaderboard views and exports CSV', async ({ page }) => {
    const { tournamentId, categoryId, poolMatches, completedMatches } = await seedLeaderboardPoolToEliminationScenario();

    await page.goto(`/tournaments/${tournamentId}/categories/${categoryId}/leaderboard`);

    // Round 2 (#295): one "Leaderboard" title on both the tournament and the category page.
    await expect(page.getByRole('heading', { level: 1, name: 'Leaderboard', exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.v-skeleton-loader')).not.toBeVisible({ timeout: 15000 });

    // The summary is one row of figures; read the Matches Played figure itself.
    const matchesPlayedCard = page.locator('.leaderboard-summary__figure').filter({ hasText: 'Matches Played' });
    const poolScopeButton = page.getByRole('button', { name: 'Pool', exact: true });
    if ((await poolScopeButton.count()) > 0) {
      await poolScopeButton.click();
      await expect(matchesPlayedCard).toContainText(String(poolMatches));
      await page.getByRole('button', { name: 'Category', exact: true }).click();
    }

    await expect(matchesPlayedCard).toContainText(String(completedMatches));

    const exportButton = page.getByRole('button', { name: /export/i });
    await expect(exportButton).toBeVisible();
    await exportButton.click();

    const downloadPromise = page.waitForEvent('download');
    await page.locator('.v-overlay-container').getByText('CSV', { exact: true }).first().click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(/leaderboard-.*\.csv/i);
  });
});
