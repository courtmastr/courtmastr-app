/**
 * E2E: Volunteer Check-In Flow
 *
 * Tests the full volunteer check-in lifecycle:
 *   1. Admin sets a check-in PIN via tournament settings
 *   2. Volunteer enters PIN on the access page → lands on the kiosk
 *   3. Volunteer checks in a player (status: approved → checked_in)
 *   4. Volunteer undoes the check-in (status: checked_in → approved)
 *   5. Wrong PIN is rejected
 *   6. Direct navigation without a session redirects to access page
 */

import { test as adminTest, expect } from './fixtures/auth-fixtures';
import { test } from '@playwright/test';
import { getTournamentId } from './utils/test-data';
import type { Page } from '@playwright/test';

const CHECKIN_PIN = '753146'; // 6-8 digits; matches E2E_PINS.checkin in scripts/seed/api-e2e.ts
/** A volunteer desk cannot list registrations (SEC-08): it searches by name. Several seeded registrations match. */
const SEARCH_QUERY = 'Robert';

// ─── Setup: admin configures the volunteer check-in PIN ──────────────────────

adminTest.describe('Volunteer Check-In — Admin Setup', () => {
  let tournamentId: string;

  adminTest.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  adminTest('admin can set the volunteer check-in PIN via tournament settings', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/settings`);
    await page.getByRole('tab', { name: 'Access' }).click();
    await expect(page.getByText('Volunteer Access')).toBeVisible({ timeout: 15000 });

    // The Check-in role card (outlined, inside the Volunteer Access card; distinct from the Scorekeeper card)
    const checkinCard = page.locator('.v-card--variant-outlined').filter({ hasText: 'Enable Check-in access' });
    await expect(checkinCard).toBeVisible();
    // Wait until the form shows the server's access state (the seed configures a PIN). Reading the toggle before
    // that races the hydration: the click could turn an enabled role off, and the saved PIN would then be refused.
    await expect(checkinCard.getByLabel('Current PIN')).not.toHaveValue('Not set', { timeout: 15000 });

    // Enable the toggle if it isn't already
    const enableToggle = checkinCard.getByLabel('Enable Check-in access');
    const isEnabled = await enableToggle.isChecked();
    if (!isEnabled) {
      await enableToggle.click();
    }

    // Type the PIN and save
    await checkinCard.getByLabel('Set or Reset PIN').fill(CHECKIN_PIN);
    await checkinCard.getByRole('button', { name: 'Save PIN' }).click();

    await expect(page.getByText('Check-in PIN saved')).toBeVisible({ timeout: 10000 });
  });
});

// ─── Volunteer access — PIN entry (no admin auth needed) ─────────────────────

test.describe('Volunteer Check-In — PIN Entry', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  test('shows PIN entry form on the check-in access page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/checkin-access`);
    await expect(page.getByText('Check-in PIN', { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByLabel('PIN')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Enter Volunteer Mode' })).toBeVisible();
  });

  test('rejects an incorrect PIN and shows an error', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/checkin-access`);
    await page.getByLabel('PIN').fill('0000');
    await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();

    await expect(page.locator('.v-alert').filter({ hasText: 'PIN' })).toBeVisible({ timeout: 10000 });
    await expect(page).toHaveURL(/checkin-access/);
  });

  test('accepts the correct PIN and redirects to the kiosk', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/checkin-access`);
    await page.getByLabel('PIN').fill(CHECKIN_PIN);
    await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();

    await page.waitForURL(/checkin-kiosk/, { timeout: 15000 });
    await expect(page.getByTestId('checkin-stats')).toBeVisible({ timeout: 15000 });
  });

  test('direct navigation to checkin-kiosk without a session redirects to access page', async ({ page }) => {
    await page.goto(`/tournaments/${tournamentId}/checkin-kiosk`);
    await expect(page).toHaveURL(/checkin-access/, { timeout: 15000 });
    await expect(page.getByText('Check-in PIN', { exact: true })).toBeVisible({ timeout: 10000 });
  });
});

// ─── Kiosk — check in and undo ───────────────────────────────────────────────

test.describe('Volunteer Check-In — Kiosk Actions', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  async function enterKiosk(page: Page): Promise<void> {
    await page.goto(`/tournaments/${tournamentId}/checkin-access`);
    await page.getByLabel('PIN').fill(CHECKIN_PIN);
    await page.getByRole('button', { name: 'Enter Volunteer Mode' }).click();
    await page.waitForURL(/checkin-kiosk/, { timeout: 15000 });
    await expect(page.getByTestId('checkin-stats')).toBeVisible({ timeout: 15000 });
  }

  /** Types the search; the desk clears the input after each check-in, so the specs search again to see the row. */
  async function search(page: Page): Promise<void> {
    const input = page.getByPlaceholder('Type player name, reg ID, or bib #');
    await input.fill('');
    await input.fill(SEARCH_QUERY);
    await expect(page.getByTestId('rapid-search-results')).toBeVisible({ timeout: 15000 });
  }

  /** Check In buttons of rows that can still be checked in (checked-in rows keep a disabled button). */
  const enabledCheckInButtons = (page: Page) =>
    page.locator('[data-testid="search-suggestion-checkin-btn"]:not([disabled])');

  test('can check in a player — status changes to Checked In', async ({ page }) => {
    await enterKiosk(page);
    await search(page);

    const firstCheckInBtn = enabledCheckInButtons(page).first();
    await expect(firstCheckInBtn).toBeVisible({ timeout: 15000 });
    await firstCheckInBtn.click();
    await expect(page.locator('[data-testid="recent-undo-btn"]').first()).toBeVisible({ timeout: 10000 });

    // Searching again shows the row with a "Checked In" chip
    await search(page);
    await expect(
      page.getByTestId('rapid-search-results').locator('.v-chip').filter({ hasText: 'Checked In' }).first()
    ).toBeVisible({ timeout: 10000 });
  });

  test('can undo a recent check-in — status returns to Approved', async ({ page }) => {
    await enterKiosk(page);
    await search(page);

    const firstCheckInBtn = enabledCheckInButtons(page).first();
    await expect(firstCheckInBtn).toBeVisible({ timeout: 15000 });
    await firstCheckInBtn.click();

    // Wait for the "Recent Check-ins" section with an undo button
    await expect(page.locator('[data-testid="recent-undo-btn"]').first()).toBeVisible({ timeout: 10000 });
    const undoBtn = page.locator('[data-testid="recent-undo-btn"]').first();
    await expect(undoBtn).toBeVisible({ timeout: 10000 });

    await undoBtn.click();

    // Undo button disappears once the action completes
    await expect(undoBtn).not.toBeVisible({ timeout: 10000 });
  });

  test('a checked-in player no longer shows a Check In button', async ({ page }) => {
    await enterKiosk(page);
    await search(page);

    const checkInBtns = enabledCheckInButtons(page);
    await expect(checkInBtns.first()).toBeVisible({ timeout: 15000 });
    const countBefore = await checkInBtns.count();

    await checkInBtns.first().click();
    await expect(page.locator('[data-testid="recent-undo-btn"]').first()).toBeVisible({ timeout: 10000 });

    // The checked-in row loses its enabled button
    await search(page);
    await expect(async () => {
      expect(await checkInBtns.count()).toBeLessThan(countBefore);
    }).toPass({ timeout: 10000 });
  });

  test('checking in then undoing restores the Check In button', async ({ page }) => {
    await enterKiosk(page);
    await search(page);

    const checkInBtns = enabledCheckInButtons(page);
    await expect(checkInBtns.first()).toBeVisible({ timeout: 15000 });
    const countBefore = await checkInBtns.count();

    // Check in
    await checkInBtns.first().click();
    await expect(page.locator('[data-testid="recent-undo-btn"]').first()).toBeVisible({ timeout: 10000 });

    // Undo
    const undoBtn = page.locator('[data-testid="recent-undo-btn"]').first();
    await undoBtn.click();
    await expect(undoBtn).not.toBeVisible({ timeout: 10000 });

    // Undo is per person (slice 2a): the person is absent again in every event, so every row of theirs gets its Check In
    // button back, including an entry that was checked in before this test (the count can end above where it started).
    await search(page);
    await expect(async () => {
      expect(await checkInBtns.count()).toBeGreaterThanOrEqual(countBefore);
    }).toPass({ timeout: 10000 });
  });
});
