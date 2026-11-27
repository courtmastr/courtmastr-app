import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [vue()],
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['tests/setup/browser-storage.ts'],
    include: ['tests/**/*.test.ts', 'packages/*/test/**/*.test.ts', 'services/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'json', 'html'],
      include: ['src/**/*.ts', 'src/**/*.vue', 'packages/*/src/**/*.ts', 'services/*/src/**/*.ts', 'services/*/dev/**/*.ts'],
      exclude: ['src/main.ts', '**/*.d.ts'],
      // TO-14: set just below the values measured on 2026-11-26 (vitest run --coverage, 3985 tests), so coverage
      // cannot drop unnoticed. Measured: total 57.37/44.11/43.83/58.78, src 40.27/28.51/25.68/41.88,
      // packages 87.61/75.82/89.45/92.03, services 89.56/75.35/91.24/92.36 (statements/branches/functions/lines).
      // Raise these when coverage improves; never lower them to make a change pass.
      thresholds: {
        statements: 57,
        branches: 43.5,
        functions: 43.5,
        lines: 58.5,
        'src/**': { statements: 40, branches: 28, functions: 25.5, lines: 41.5 },
        'packages/*/src/**': { statements: 87, branches: 75.5, functions: 89, lines: 91.5 },
        'services/*/{src,dev}/**': { statements: 89, branches: 75, functions: 91, lines: 92 },
      },
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@tests': fileURLToPath(new URL('./tests', import.meta.url)),
      // apps/mobile reuses the web app's sign-in providers under this alias (apps/mobile/vite.config.ts).
      '@web-auth': fileURLToPath(new URL('./src/services/auth', import.meta.url)),
    },
  },
});
