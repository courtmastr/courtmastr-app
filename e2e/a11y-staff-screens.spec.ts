// Issue 303 acceptance: Registrations, Match Control, Check-in and the tournament dashboard have no unnamed form
// control and exactly one h1, on desktop and at phone width. Redesign PR 3 adds Courts, Audit log and Overlays.
import { test, expect } from './fixtures/auth-fixtures';
import { getTournamentId } from './utils/test-data';
import { a11yFindings } from './utils/a11y';

const SCREENS = [
  { name: 'Tournament dashboard', path: (id: string) => `/tournaments/${id}` },
  { name: 'Registrations', path: (id: string) => `/tournaments/${id}/registrations` },
  { name: 'Match Control', path: (id: string) => `/tournaments/${id}/match-control` },
  { name: 'Check-in', path: (id: string) => `/tournaments/${id}/checkin` },
  // Redesign PR 3: PageHeader renders the one h1 on these screens.
  { name: 'Courts', path: (id: string) => `/tournaments/${id}/courts` },
  { name: 'Audit log', path: (id: string) => `/tournaments/${id}/audit` },
  { name: 'Overlays', path: (id: string) => `/tournaments/${id}/overlays` },
];

test.describe('Accessible names and headings on staff screens (#303)', () => {
  let tournamentId: string;

  test.beforeAll(async () => {
    tournamentId = await getTournamentId();
  });

  for (const width of [1280, 360]) {
    for (const screen of SCREENS) {
      test(`${screen.name} at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: width < 600 ? 800 : 720 });
        await page.goto(screen.path(tournamentId));
        await expect(page.locator('h1').first()).toBeVisible({ timeout: 15000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => undefined);
        const findings = await a11yFindings(page);
        expect(findings.unnamed, 'controls without an accessible name').toEqual([]);
        expect(findings.h1Count, 'h1 elements').toBe(1);
      });
    }
  }
});
