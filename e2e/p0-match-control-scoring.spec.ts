import { test, expect } from './fixtures/auth-fixtures';
import { readMatch, seedAutoAssignScenario, seedScoringScenario } from './utils/api-scenarios';

// Scenarios are seeded through the API, which limits score writes per credential (seeding may wait).
test.describe.configure({ timeout: 180_000 });

test.describe('P0 - Match Control and Scoring', () => {
  test('opens the manual scoring dialog from a deterministic ready match', async ({ page }) => {
    const scenario = await seedScoringScenario('ready');

    await page.goto(`/tournaments/${scenario.tournamentId}/matches`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible({ timeout: 30000 });
    await page.getByText(scenario.participantOneTeamName).first().click();
    await expect(page.getByText('Enter Match Scores')).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /Save Scores/i })).toBeVisible();
    await expect(page.getByText(scenario.courtName)).toBeVisible({ timeout: 30000 });
  });

  test('records a walkover from the shared manual scoring dialog', async ({ page }) => {
    const scenario = await seedScoringScenario('ready');

    await page.goto(`/tournaments/${scenario.tournamentId}/matches`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible({ timeout: 30000 });
    await page.getByText(scenario.participantOneTeamName).first().click();

    await expect(page.getByText('Enter Match Scores')).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /^End match early$/i })).toBeVisible();

    await page.getByRole('button', { name: /^End match early$/i }).click();
    await expect(page.getByRole('radio', { name: scenario.participantOneTeamName })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /^Record Walkover$/i })).toBeVisible();

    await page.getByRole('radio', { name: scenario.participantOneTeamName }).check();
    await page.getByRole('button', { name: /^Record Walkover$/i }).click();

    await expect(page.getByText('Walkover recorded')).toBeVisible({ timeout: 30000 });

    await expect.poll(async () => {
      const match = await readMatch(scenario.tournamentId, scenario.matchId);
      return { status: match.status, winnerId: match.winnerId };
    }, { timeout: 30000 }).toEqual({
      status: 'walkover',
      winnerId: scenario.participantOneRegistrationId,
    });
  });

  test('skips blocked due matches and auto-assigns the next eligible published match', async ({ page }) => {
    const scenario = await seedAutoAssignScenario();

    await page.goto(`/tournaments/${scenario.tournamentId}/match-control`);
    await expect(page.getByRole('button', { name: /Command Center/i })).toBeVisible({ timeout: 30000 });

    await expect(page.getByText(scenario.blockedCheckInTeamName)).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(scenario.blockedAbsentTeamName)).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(scenario.blockedPublishTeamName)).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('Waiting for check-in').first()).toBeVisible({ timeout: 30000 });
    // Round 2: one short reason for a missing or unpublished time.
    await expect(page.getByText('Needs a published time').first()).toBeVisible({ timeout: 30000 });

    await expect(page.getByText('Auto-assign skipped blocked match')).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(/Auto-assigned .* to Court 1\./i).first()).toBeVisible({ timeout: 30000 });
    // Round 2: the blocked-assignment alert is split by cause (unpublished time / waiting for check-in).
    await expect(page.getByText(/(match has|matches have) no published time/)).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(/(match is|matches are) waiting for check-in/)).toBeVisible({ timeout: 30000 });

    // The server puts an assigned match on its court as `ready`; the scorer starts it.
    await expect.poll(async () => {
      const match = await readMatch(scenario.tournamentId, scenario.assignedMatchId);
      return { status: match.status, courtId: match.courtId };
    }, { timeout: 30000 }).toEqual({
      status: 'ready',
      courtId: scenario.courtId,
    });
  });
});
