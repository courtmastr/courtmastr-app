// Contrast gate (redesign PR 2, spec 02 section 3.1). Scans the required screens at 1440 and 390 on the local stack
// and fails on any text pair under 4.5:1 (3:1 large), any focus indicator, control boundary or selected marker under
// 3:1, or more "not counted" elements than scripts/testing/contrast-scan.baseline.json allows.
// CONTRAST_GATE_UPDATE=1 records new page views in the baseline and lowers existing counts (never raises them).
import { mkdirSync, writeFileSync } from 'node:fs';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { evaluateGate, type ScanView } from '../scripts/testing/contrast-gate.mjs';
import { probePage, readBaseline, report, unnamedControls, writeBaseline } from '../scripts/testing/contrast-scan.mjs';
import { request, seedScoringScenario, tokenFor, type ScoringScenario } from './utils/api-scenarios';

const ADMIN = 'e2e/.auth/admin.json';
const WIDTHS = [1440, 390];

interface Screen {
  readonly name: string;
  readonly path: (s: ScoringScenario, slug: string) => string;
  readonly anon?: boolean;
  readonly open?: (page: Page) => Promise<void>;
}

const SCREENS: Screen[] = [
  { name: 'Login', path: () => '/login', anon: true },
  { name: 'Overview', path: () => '/dashboard' },
  { name: 'Tournament dashboard', path: (s) => `/tournaments/${s.tournamentId}` },
  { name: 'Match Control', path: (s) => `/tournaments/${s.tournamentId}/match-control` },
  { name: 'Registrations', path: (s) => `/tournaments/${s.tournamentId}/registrations` },
  { name: 'Check-in desk', path: (s) => `/tournaments/${s.tournamentId}/checkin` },
  { name: 'Planner', path: (s) => `/tournaments/${s.tournamentId}/planner` },
  { name: 'Score pad', path: (s) => `/tournaments/${s.tournamentId}/matches/${s.matchId}/score?category=${s.categoryId}` },
  {
    name: 'Manual score dialog',
    path: (s) => `/tournaments/${s.tournamentId}/matches/${s.matchId}/score?category=${s.categoryId}`,
    open: async (page) => {
      // Desktop shows the button; phone width keeps it in the "More scoring actions" menu.
      const button = page.locator('.manual-entry-button').first();
      if (await button.isVisible().catch(() => false)) await button.click();
      else {
        await page.getByRole('button', { name: 'More scoring actions' }).click();
        await page.getByRole('menuitem', { name: 'Manual Entry' }).or(page.locator('.v-overlay--active .v-list-item', { hasText: 'Manual Entry' })).first().click();
      }
      await expect(page.locator('.v-overlay--active .v-card').first()).toBeVisible({ timeout: 15000 });
    },
  },
  { name: 'Public tournament page', path: (_s, slug) => `/t/${slug}`, anon: true },
  { name: 'TV board', path: (s) => `/overlay/${s.tournamentId}/board`, anon: true },
  { name: 'Platform admin Users', path: () => '/super/users' },
];

const settle = async (page: Page): Promise<void> => {
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => undefined);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await expect(page.locator('h1, .v-overlay--active, .login-card, main').first()).toBeVisible({ timeout: 15000 });
};

const scanAt = async (browser: Browser, width: number, s: ScoringScenario, slug: string): Promise<ScanView[]> => {
  const out: ScanView[] = [];
  for (const screen of SCREENS) {
    const context = await browser.newContext({
      viewport: { width, height: width < 600 ? 844 : 900 },
      colorScheme: 'light',
      ...(screen.anon ? {} : { storageState: ADMIN }),
    });
    const page = await context.newPage();
    try {
      await page.goto(screen.path(s, slug));
      await settle(page);
      expect(new URL(page.url()).pathname.startsWith('/login') && screen.name !== 'Login', `${screen.name} redirected to sign-in`).toBe(false);
      if (screen.open) {
        await screen.open(page);
        await settle(page);
      }
      const probe = await page.evaluate(probePage);
      const unnamed = await unnamedControls(page);
      out.push({ page: screen.name, width, theme: probe.dark ? 'dark' : 'light', ...probe, unnamed } as ScanView);
    } finally {
      await context.close();
    }
  }
  return out;
};

test('contrast gate on the required screens', async ({ browser }) => {
  test.setTimeout(600_000);
  const scenario = await seedScoringScenario('ready');
  const admin = await tokenFor('admin');
  const t = (await request('GET', `/v1/tournaments/${scenario.tournamentId}`, admin)).body as { slug?: string };
  const results: ScanView[] = [];
  for (const width of WIDTHS) results.push(...(await scanAt(browser, width, scenario, t.slug ?? scenario.tournamentId)));

  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/contrast-gate.md', `${report(results as Parameters<typeof report>[0])}\n`);
  if (process.env.CONTRAST_GATE_UPDATE === '1') writeBaseline(results);

  const gate = evaluateGate(results, readBaseline());
  expect(gate.unbaselined, 'page views missing from contrast-scan.baseline.json (run with CONTRAST_GATE_UPDATE=1)').toEqual([]);
  expect(gate.failures, 'contrast gate failures (report: test-results/contrast-gate.md)').toEqual([]);
});
