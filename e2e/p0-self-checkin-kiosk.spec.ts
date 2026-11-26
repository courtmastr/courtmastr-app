import { test, expect, type Page } from '@playwright/test';
import { getTestData, getTournamentId } from './utils/test-data';

/** Seeded by scripts/seed/api-e2e.ts (E2E_PINS.checkin); the API stack needs a kiosk-mode session to search. */
const KIOSK_PIN = process.env.E2E_CHECKIN_PIN ?? '753146';

/** On the API stack the kiosk starts locked until staff unlock it with the front-desk PIN. */
async function openSelfCheckIn(page: Page, tournamentId: string): Promise<void> {
  await page.goto(`/tournaments/${tournamentId}/self-checkin`);
  const unlock = page.getByTestId('kiosk-unlock');
  const { backend } = await getTestData();
  if (backend === 'api') {
    await expect(unlock).toBeVisible({ timeout: 15000 });
    await unlock.getByLabel('Front-desk PIN').fill(KIOSK_PIN);
    await unlock.getByRole('button', { name: 'Unlock Kiosk' }).click();
    await expect(unlock).toBeHidden({ timeout: 15000 });
  }
}

test.describe('P0 - Self Check-in Kiosk', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  test('renders self-check-in search form', async ({ page }) => {
    await openSelfCheckIn(page, tournamentId);
    await expect(page.getByText('Self Check-In')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Type player name' })).toBeVisible();
  });

  test('shows no-match feedback for unmatched participant query', async ({ page }) => {
    await openSelfCheckIn(page, tournamentId);
    const input = page.getByRole('textbox', { name: 'Type player name' });
    await input.fill('zzzzzz');
    await page.waitForTimeout(300);
    await expect(page.getByText('No matching participants found.')).toBeVisible();
  });
});
