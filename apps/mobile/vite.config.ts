import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };

// Local dev: same proxy as the web app, so the app talks to `npm run api:dev` without CORS.
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://127.0.0.1:3010';
const apiProxy = {
  '/v1': { target: apiProxyTarget, changeOrigin: true },
  '/__dev': { target: apiProxyTarget, changeOrigin: true },
  '/ws': { target: apiProxyTarget, changeOrigin: true, ws: true },
};

export default defineConfig({
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(process.env.VITE_APP_VERSION ?? `mobile-${packageJson.version ?? '0.0.0'}`),
  },
  plugins: [vue()],
  resolve: {
    alias: {
      // The web app's sign-in providers (local dev issuer and Cognito) are reused as they are.
      '@web-auth': fileURLToPath(new URL('../../src/services/auth', import.meta.url)),
      // The Cognito provider logs through the web app's logger.
      '@/utils/logger': fileURLToPath(new URL('../../src/utils/logger.ts', import.meta.url)),
    },
  },
  server: { port: 3100, host: true, proxy: apiProxy },
  preview: { port: 3100, proxy: apiProxy },
  // The bundle ships inside the app, not over the network, so Ionic's single large chunk is acceptable.
  build: { sourcemap: true, target: 'es2022', chunkSizeWarningLimit: 1600 },
});
