import { defineConfig, devices } from '@playwright/test';
import type { ReporterDescription } from '@playwright/test';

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

/**
 * The SPA signs in and reads tournaments, registrations, check-in, players and orgs through the API (E8), so every
 * run starts the local API stack: `npm run api:dev` (in-process DynamoDB fake, dev token issuer, /ws, static public
 * read models) plus Vite with VITE_BACKEND=local, seeded through the API by scripts/seed/api-e2e.ts.
 *
 * E2E_BACKEND=hybrid also starts the Firebase emulators, for the areas that still read Firestore until E8 part 2:
 * brackets, matches, scoring, public views, notifications and audit, and the spec helpers that write Firestore
 * directly (lifecycle and pool-cut scenarios). See docs/migration/E8_BACKEND_SPLIT.md.
 */
const backend = process.env.E2E_BACKEND === 'hybrid' ? 'hybrid' : 'api';

const apiStackServers = [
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
    env: { VITE_BACKEND: 'local' },
  },
];

const firebaseEmulatorServer = {
  command: 'npm run emulators',
  url: 'http://localhost:4000',
  reuseExistingServer: !process.env.CI,
  timeout: 120000,
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The Firebase emulator and seeded E2E flows share mutable state.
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
        /p0-search-and-filter\.spec\.ts$/,
        /p0-import-email-validation\.spec\.ts$/,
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
        /match-day-score-propagation\.spec\.ts$/,
        /game-completion-warnings\.spec\.ts$/,
        /scorekeeper-full-workflow\.spec\.ts$/,
        /multi-game-match-scoring\.spec\.ts$/,
        /p0-match-control-scoring\.spec\.ts$/,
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
        /p0-category-management\.spec\.ts$/,
        /p0-court-management\.spec\.ts$/,
        /p0-org-branding-public-home\.spec\.ts$/,
        /p0-seeding-management\.spec\.ts$/,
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
  webServer: isProduction ? undefined : backend === 'hybrid' ? [firebaseEmulatorServer, ...apiStackServers] : apiStackServers,
});
