import { test, expect } from '@playwright/test';
import { getTournamentId } from './utils/test-data';
import { readScheduleStatus, seedLevelPublishScenario } from './utils/api-scenarios';

test.describe('P0 - Public Views', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  test('loads public bracket page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/bracket`);
    await expect(page.getByText('Live Tournament Bracket')).toBeVisible();
  });

  test('loads public schedule page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/schedule`);
    await expect(page.getByText(/Live Tournament Schedule|Tournament not found/i)).toBeVisible();
  });

  test('loads public scoring page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/score`);
    await expect(page.getByText(/Select a match to score|No matches ready to score|Tournament not found/i).first()).toBeVisible();
  });

  test('publishes a level schedule from Categories and clears the draft state on the public schedule', async ({ page }) => {
    test.setTimeout(180_000);
    const scenario = await seedLevelPublishScenario();

    // The feature-public-leaderboard project already carries the admin session (storageState).
    await page.goto(`/tournaments/${scenario.tournamentId}/categories`);
    await expect(page.getByText(scenario.categoryName)).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('button', { name: 'Publish Level Schedule' })).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Publish Level Schedule' }).click();

    await expect(page.getByText(/Published schedule/i)).toBeVisible({ timeout: 30000 });

    await expect.poll(() => readScheduleStatus(scenario.tournamentId, scenario.levelMatchId), { timeout: 30000 }).toBe('published');

    await page.goto(`/tournaments/${scenario.tournamentId}/schedule?category=${scenario.categoryId}`);
    await expect(page.getByText('Live Tournament Schedule')).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(scenario.participantTwoTeamName).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('Schedule is in draft — times may still change before the event starts.')).toHaveCount(0);
  });
});
