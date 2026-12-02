// Redesign PR 5b: "Score" on a match in play opens the rally pad, staff also get "Enter final score", and leaving the
// pad goes to one place per role: organizer to Match Control, signed-in scorekeeper to the match list, PIN volunteer
// to the scoring kiosk; the court-scorer page stays on its court.
import { test, expect, type Page } from '@playwright/test';
import { waitForPostLoginLanding } from './utils/auth';
import { seedScoringScenario, tokenFor } from './utils/api-scenarios';
import { setVolunteerPin } from './personas/support';

test.describe.configure({ timeout: 180_000 });

const PIN = '731954';

const signIn = async (page: Page, email: string, password: string): Promise<void> => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await waitForPostLoginLanding(page, 15000);
};

const padUrl = (matchId: string, categoryId: string): RegExp => new RegExp(`/matches/${matchId}/score\\?category=${categoryId}`);
const back = (page: Page) => page.getByRole('button', { name: 'Back to match list' }).first();

test.describe('P0 - Score entry routing', () => {
  test('organizer: Score on a live court opens the rally pad without side nav, Back returns to Match Control', async ({ page }) => {
    const s = await seedScoringScenario('in_progress');
    await signIn(page, 'admin@courtmastr.com', 'admin123');
    await page.goto(`/tournaments/${s.tournamentId}/match-control`);

    const card = page.locator('.court-card', { hasText: s.courtName }).first();
    await expect(card.getByTestId('court-enter-final-score')).toBeVisible({ timeout: 30000 });
    await card.getByRole('button', { name: 'Score', exact: true }).click();

    await expect(page).toHaveURL(padUrl(s.matchId, s.categoryId));
    await expect(back(page)).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('button', { name: 'Toggle navigation' })).toHaveCount(0);
    await expect(page.getByPlaceholder('Global Search')).toHaveCount(0);

    await back(page).click();
    await expect(page).toHaveURL(new RegExp(`/tournaments/${s.tournamentId}/match-control`));
  });

  test('organizer: Enter final score on a live court opens the dialog', async ({ page }) => {
    const s = await seedScoringScenario('in_progress');
    await signIn(page, 'admin@courtmastr.com', 'admin123');
    await page.goto(`/tournaments/${s.tournamentId}/match-control`);

    await page.locator('.court-card', { hasText: s.courtName }).first().getByTestId('court-enter-final-score').click();
    await expect(page.getByText('Enter final score').last()).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /Save Scores/i })).toBeVisible();
    await expect(page).toHaveURL(/match-control/);
  });

  test('signed-in scorekeeper: Score opens the rally pad, Back returns to the match list, no final-score action', async ({ page }) => {
    const s = await seedScoringScenario('in_progress');
    await signIn(page, 'scorekeeper@courtmastr.com', 'score123');
    await page.goto(`/tournaments/${s.tournamentId}/matches`);

    const row = page.getByRole('listitem').filter({ hasText: s.participantOneTeamName }).first();
    await expect(row).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('match-enter-final-score')).toHaveCount(0);
    await row.getByRole('button', { name: 'Score', exact: true }).click();

    await expect(page).toHaveURL(padUrl(s.matchId, s.categoryId));
    await back(page).click();
    await expect(page).toHaveURL(new RegExp(`/tournaments/${s.tournamentId}/matches$`));
  });

  test('PIN volunteer: Back returns to the scoring kiosk; the court-scorer page stays on its court', async ({ page }) => {
    const s = await seedScoringScenario('in_progress');
    await setVolunteerPin(s.tournamentId, 'scorekeeper', PIN, await tokenFor('admin'));

    await page.goto(`/tournaments/${s.tournamentId}/scoring-access`);
    await page.getByLabel('PIN').fill(PIN);
    await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
    await expect(page).toHaveURL(/scoring-kiosk$/);

    const row = page.getByRole('listitem').filter({ hasText: s.participantOneTeamName }).first();
    await row.getByRole('button', { name: 'Score', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/scoring-kiosk/matches/${s.matchId}/score`));
    await back(page).click();
    await expect(page).toHaveURL(/scoring-kiosk$/);

    const courtPath = new RegExp(`/scoring-kiosk/court/${s.courtId}(/${s.matchId})?$`);
    await page.goto(`/tournaments/${s.tournamentId}/scoring-kiosk/court/${s.courtId}`);
    await expect(page).toHaveURL(courtPath);
    await expect(page.getByText(s.participantOneTeamName).first()).toBeVisible({ timeout: 30000 });
    await expect(page).toHaveURL(courtPath);
  });
});
