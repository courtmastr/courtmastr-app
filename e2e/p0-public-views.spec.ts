import { test, expect, type Page } from '@playwright/test';
import { getTournamentId } from './utils/test-data';
import { readScheduleStatus, seedLevelPublishScenario } from './utils/api-scenarios';

// The legacy spectator pages (/tournaments/:id/{bracket,schedule,score}) send viewers to the matching tab
// of the one public home, /t/<slug> (#277–#304 round 2, design review items 8 and 21).
// The page adds the selected division (?category=...) itself; the Schedule tab is the default (no ?tab=).
const SCHEDULE_TAB_URL = /\/t\/[^/?]+(\?(?!.*\btab=)[^#]*)?$/;

const sectionTab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Tournament sections' }).getByRole('button', { name });

test.describe('P0 - Public Views', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  test('legacy public bracket link opens the Bracket tab of the public page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/bracket`);
    await expect(page).toHaveURL(/\/t\/[^/?]+\?(.*&)?tab=bracket(&|$)/);
    await expect(sectionTab(page, 'Bracket')).toHaveAttribute('aria-current', 'page');
  });

  test('legacy public schedule link opens the Schedule tab of the public page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/schedule`);
    await expect(page).toHaveURL(SCHEDULE_TAB_URL);
    await expect(sectionTab(page, 'Schedule')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('searchbox', { name: 'Search schedule' })).toBeVisible();
  });

  test('legacy public scoring link opens the Schedule tab of the public page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/score`);
    await expect(page).toHaveURL(SCHEDULE_TAB_URL);
    await expect(sectionTab(page, 'Schedule')).toHaveAttribute('aria-current', 'page');
  });

  test('publishes a level schedule from Categories and shows it on the public schedule', async ({ page }) => {
    test.setTimeout(180_000);
    const scenario = await seedLevelPublishScenario();

    // The feature-public-leaderboard project already carries the admin session (storageState).
    await page.goto(`/tournaments/${scenario.tournamentId}/categories`);
    await expect(page.getByText(scenario.categoryName)).toBeVisible({ timeout: 30000 });
    const publish = page.getByRole('button', { name: 'Publish schedule' });
    await expect(publish).toBeVisible({ timeout: 30000 });
    await publish.click();

    await expect(page.getByText(/Published schedule/i)).toBeVisible({ timeout: 30000 });

    await expect.poll(() => readScheduleStatus(scenario.tournamentId, scenario.levelMatchId), { timeout: 30000 }).toBe('published');

    // The legacy schedule link keeps the division and lands on the public page's Schedule tab.
    await page.goto(`/tournaments/${scenario.tournamentId}/schedule?category=${scenario.categoryId}`);
    await expect(page).toHaveURL(new RegExp(`/t/[^/?]+\\?category=${scenario.categoryId}$`));
    await expect(sectionTab(page, 'Schedule')).toHaveAttribute('aria-current', 'page');
    // Only published times reach the public page, so the level match's teams prove the publish landed.
    await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(scenario.participantTwoTeamName).first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('No schedule published yet')).toHaveCount(0);
  });
});
