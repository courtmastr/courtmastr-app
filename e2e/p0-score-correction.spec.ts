import { test, expect } from './fixtures/auth-fixtures';
import { seedScoringScenario } from './utils/api-scenarios';

// Scenarios are seeded through the API, which limits score writes per credential (seeding may wait).
test.describe.configure({ timeout: 180_000 });

test.describe('P0 - Score Correction', () => {
  test('shows correct-score action for admin on scoring interface', async ({ page }) => {
    const scenario = await seedScoringScenario('completed');

    await page.goto(`/tournaments/${scenario.tournamentId}/matches/${scenario.matchId}/score`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.getByRole('button', { name: /Correct Score/i })).toBeVisible();
    await expect(page.getByText('Match Complete')).toBeVisible();
    await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible();
  });
});
