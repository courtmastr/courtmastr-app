import { defineConfig, devices } from '@playwright/test';
import type { PlaywrightTestConfig, ReporterDescription } from '@playwright/test';

const isProduction = process.env.TEST_ENV === 'production';
const baseURL = isProduction
  ? process.env.PRODUCTION_URL || 'https://your-app.web.app'
  : 'http://localhost:3000';

const reporters: ReporterDescription[] = [
  ['list'],
  ['html', { outputFolder: 'e2e-report/html', open: 'never' }],
  ['json', { outputFile: 'e2e-report/results.json' }],
];

if (process.env.CI) {
  reporters.push(['junit', { outputFile: 'e2e-report/results.xml' }]);
}

const AUTH_STORAGE = 'e2e/.auth/admin.json';

/** Base URL of a deployed environment for the read-only smoke (e2e/deployed); unset means the local stack. */
const smokeBaseUrl = process.env.SMOKE_BASE_URL;

/** Base URL of a deployed environment for the multi-club demo checks (e2e/demo); unset means the local stack. */
const demoBaseUrl = process.env.DEMO_BASE_URL;

/**
 * Every run starts the local API stack (E8): `npm run api:dev` (in-process DynamoDB fake, dev token issuer, /ws,
 * static public read models) plus Vite with VITE_BACKEND=local, seeded through the API by scripts/seed/api-e2e.ts.
 * The SPA has no Firebase SDK, so no Firebase emulator is started. See docs/migration/E8_BACKEND_SPLIT.md.
 */
const apiStackServers: NonNullable<PlaywrightTestConfig['webServer']> = [
  {
    command: 'npm run api:dev',
    url: 'http://127.0.0.1:3010/v1/public/health',
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
    // Presigned upload and asset URLs go through the Vite proxy, so the browser stays same-origin.
    env: { API_PUBLIC_URL: 'http://localhost:3000' },
  },
  {
    command: 'npx vite --port 3000 --strictPort',
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
    // Live tickets on, as on staging (spec 01); only tournaments with live scores or a display key take one.
    env: { VITE_BACKEND: 'local', VITE_PUBLIC_WS_ENABLED: 'true' },
  },
  {
    // The player and scorer app (apps/mobile) for the 'mobile' project; it proxies /v1 to the same local API.
    command: 'npm run mobile:dev',
    url: 'http://localhost:3100',
    reuseExistingServer: !process.env.CI,
    timeout: 60000,
  },
];

/**
 * Every project's testMatch must match an existing file, and every e2e spec must belong to a project
 * (TO-07). tests/unit/playwright-config.test.ts enforces both.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The API stack and seeded E2E flows share mutable state.
  // Run serially so the suite measures product behavior instead of lock contention.
  workers: 1,
  reporter: reporters,
  outputDir: 'test-results/e2e',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
    actionTimeout: 15000,
    navigationTimeout: 30000,
    viewport: { width: 1280, height: 720 },
  },
  projects: [
    {
      name: 'setup',
      testMatch: /.*\.setup\.ts/,
    },
    {
      name: 'feature-smoke',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [/smoke\.spec\.ts$/],
    },
    {
      name: 'feature-auth',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [/p0-auth-and-role-guards\.spec\.ts$/, /p0-user-management\.spec\.ts$/],
    },
    {
      name: 'feature-registration',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [
        /user-registration\.spec\.ts$/,
        /p0-front-desk-checkin\.spec\.ts$/,
        /p0-self-checkin-kiosk\.spec\.ts$/,
        /volunteer-checkin\.spec\.ts$/,
        /checkin-history-tab\.spec\.ts$/,
        /p0-search-and-filter\.spec\.ts$/,
        /p0-import-email-validation\.spec\.ts$/,
        /a11y-staff-screens\.spec\.ts$/,
        /contrast-gate\.spec\.ts$/,
      ],
    },
    {
      name: 'feature-scoring',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [
        /scorekeeper-flow\.spec\.ts$/,
        /p0-match-control-scoring\.spec\.ts$/,
        /p0-score-entry-routing\.spec\.ts$/,
        /p0-score-correction\.spec\.ts$/,
        /concurrent-five-scorers\.spec\.ts$/,
        /same-match-concurrency\.spec\.ts$/,
      ],
    },
    {
      name: 'feature-tournament-admin',
      use: {
        ...devices['Desktop Chrome'],
        storageState: AUTH_STORAGE,
      },
      dependencies: ['setup'],
      testMatch: [
        /p0-bracket-game-scores\.spec\.ts$/,
        /p0-category-management\.spec\.ts$/,
        /p0-court-management\.spec\.ts$/,
        /p0-org-branding-public-home\.spec\.ts$/,
        /p0-seeding-management\.spec\.ts$/,
        /p0-start-tournament\.spec\.ts$/,
        /p0-tournament-lifecycle-pool-to-elimination\.spec\.ts$/,
        /p0-tournament-settings\.spec\.ts$/,
        /pool-cut-advance\.spec\.ts$/,
      ],
    },
    {
      name: 'feature-public-leaderboard',
      use: {
        ...devices['Desktop Chrome'],
        storageState: AUTH_STORAGE,
      },
      dependencies: ['setup'],
      testMatch: [
        /p0-post-completion-outcomes\.spec\.ts$/,
        /p0-public-views\.spec\.ts$/,
        /p0-public-live\.spec\.ts$/,
        /leaderboard\.spec\.ts$/,
        /leaderboard-pool-to-elimination\.spec\.ts$/,
        /p0-player-profile\.spec\.ts$/,
      ],
    },
    {
      name: 'feature-regression',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [/negative-tests\.spec\.ts$/, /edge-cases\.spec\.ts$/],
    },
    {
      // GA tester personas (E9): one end-to-end journey per persona on the local API stack.
      name: 'personas',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [/personas\/.+\.journey\.spec\.ts$/],
    },
    {
      // The mobile app (apps/mobile) at phone size: scorer and player flows on the local API stack.
      name: 'mobile',
      use: {
        ...devices['Pixel 7'],
        baseURL: 'http://localhost:3100',
      },
      dependencies: ['setup'],
      testMatch: [/mobile\/.+\.mobile\.spec\.ts$/],
    },
    {
      // Read-only smoke of a deployed environment (TO-11 prep). Skipped unless SMOKE_BASE_URL is set; no setup.
      name: 'deployed-smoke',
      use: {
        ...devices['Desktop Chrome'],
        ...(smokeBaseUrl ? { baseURL: smokeBaseUrl } : {}),
      },
      testMatch: [/deployed\/.+\.readonly\.spec\.ts$/],
    },
    {
      // Multi-club demo checks (docs/testing/DEMO_TESTER_GUIDE.md): isolation, roles, concurrent scoring, public pages.
      // Staging with DEMO_BASE_URL; otherwise the local stack, seeded by scripts/seed/demo-api.ts. No setup project.
      name: 'demo-multiclub',
      use: {
        ...devices['Desktop Chrome'],
        ...(demoBaseUrl ? { baseURL: demoBaseUrl } : {}),
      },
      testMatch: [/demo\/.+\.demo\.spec\.ts$/],
    },
    {
      name: 'compat-desktop-chrome',
      use: {
        ...devices['Desktop Chrome'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-desktop-firefox',
      use: {
        ...devices['Desktop Firefox'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-desktop-webkit',
      use: {
        ...devices['Desktop Safari'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-mobile-chrome',
      use: {
        ...devices['Pixel 5'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-mobile-webkit',
      use: {
        ...devices['iPhone 13'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-tablet-webkit',
      use: {
        ...devices['iPad (gen 7)'],
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
    {
      name: 'compat-landscape-chrome',
      use: {
        ...devices['Pixel 5'],
        isMobile: true,
        viewport: { width: 915, height: 412 },
      },
      dependencies: ['setup'],
      testMatch: [/browser-compat-cache-recovery\.spec\.ts$/],
    },
  ],
  // A deployed-environment run (smoke or demo checks) needs no local stack.
  webServer: isProduction || smokeBaseUrl || demoBaseUrl ? undefined : apiStackServers,
});
