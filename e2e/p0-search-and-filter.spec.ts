import { test, expect } from './fixtures/auth-fixtures';
import { getTournamentId } from './utils/test-data';

test.describe('P0 - Search and Filter', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  test.beforeEach(async ({ page }) => {
    await page.goto('/tournaments');
    await page.waitForSelector('text=Tournaments', { timeout: 10000 });
  });

  test.describe('Registration Filters', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/tournaments/${tournamentId}/registrations`);
      await page.waitForLoadState('domcontentloaded');
    });

    test('should filter by category', async ({ page }) => {
      const categoryFilter = page.getByRole('combobox', { name: 'Category' }).first();
      await expect(categoryFilter).toBeVisible();
      await categoryFilter.click();
      await page.getByRole('option').first().click();

      await expect(page.locator('table').first()).toBeVisible();
    });

    test('should search by participant name', async ({ page }) => {
      const searchInput = page.getByPlaceholder('Search participant name');
      await expect(searchInput).toBeVisible();

      // The table shows a "Loading items" row until the first load ends (CP-192); read a real registration row.
      const firstRow = page.locator('tbody tr:not(.v-data-table-rows-loading):not(.v-data-table-rows-no-data)').first();
      await expect(firstRow).toBeVisible();
      const firstRowText = (await firstRow.innerText()).trim();
      const firstToken = firstRowText.split(/\s+/).find((token) => token.length >= 3) || 'a';

      await searchInput.fill(firstToken);
      await expect(page.locator('tbody tr').first()).toContainText(new RegExp(firstToken, 'i'));
    });
  });
});
