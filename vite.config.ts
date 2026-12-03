import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import vuetify from 'vite-plugin-vuetify';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };

// The local API stack (npm run api:dev) has no CORS: the dev server proxies the API, the dev token issuer,
// presigned upload targets and the realtime socket to it so the SPA stays same-origin.
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://127.0.0.1:3010';
const apiProxy = {
  '/v1': { target: apiProxyTarget, changeOrigin: true },
  '/__dev': { target: apiProxyTarget, changeOrigin: true },
  '/ws': { target: apiProxyTarget, changeOrigin: true, ws: true },
};

/**
 * C-10: Workbox plugin of the `scorer-match` rule. A copy served from the cache (network slower than 3 s, or offline)
 * carries `x-cm-from-cache: 1` (SW_CACHE_HEADER in src/services/api.ts) so the scoring store knows it may be stale.
 * A `cache: 'no-store'` read (the store's re-read past the cache) is never answered from the cache: it waits for the
 * network and fails offline; its network answer still refreshes the cache for an offline reload.
 * generateSW serialises this object with its source text, so the function must not use anything outside its body.
 */
export const scorerMatchCachePlugin = {
  cachedResponseWillBeUsed: async ({ request, cachedResponse }: { request: Request; cachedResponse?: Response }): Promise<Response | null> => {
    if (!cachedResponse || request.cache === 'no-store') return null;
    const headers = new Headers(cachedResponse.headers);
    headers.set('x-cm-from-cache', '1');
    return new Response(cachedResponse.body, { status: cachedResponse.status, statusText: cachedResponse.statusText, headers });
  },
};

// https://vite.dev/config/
export default defineConfig({
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(process.env.VITE_APP_VERSION ?? packageJson.version ?? '0.0.0-dev'),
  },
  plugins: [
    vue(),
    // Imports only the Vuetify components and directives a template uses, instead of registering all of them.
    vuetify({ autoImport: true }),
    VitePWA({
      injectRegister: false,
      registerType: 'autoUpdate',
      includeAssets: ['logo.svg', 'favicon.png', 'apple-touch-icon.png', 'mask-icon.svg'],
      manifest: {
        name: 'CourtMastr Tournament Manager',
        short_name: 'CourtMastr',
        description: 'Tournament management system for badminton and racquet sports',
        theme_color: '#111318',
        background_color: '#FAFAFA',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/',
        start_url: '/',
        icons: [
          {
            src: '/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      // TO-01 / ADR-001 4.6: index.html is precached so the navigation fallback works offline and after install.
      // Every route chunk (the scorer included) is precached with the JS glob. The API is never served from the
      // precache; only GETs are runtime-cached (Workbox matches GET by default), so writes always hit the network.
      workbox: {
        // Spec 06 6d: the new worker takes over at once; open pages get a "New version, reload" snackbar.
        skipWaiting: true,
        clientsClaim: true,
        globPatterns: ['**/*.{html,js,css,ico,png,svg,woff2}'],
        // C-02 / TO-15: the debug pages are removed from dist/ before upload; a precache entry for a missing file
        // fails the whole service-worker install. scripts/aws/check-precache.mjs checks this after each AWS build.
        globIgnores: ['**/node_modules/**/*', 'bracket-test.html', 'generate-icons.html'],
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/v1\//, /^\/__dev\//, /^\/ws/, /^\/developers(\/|$)/],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        runtimeCaching: [
          {
            // Auth and the caller's own records: always fresh.
            urlPattern: ({ url }) => url.pathname.startsWith('/__dev/') || /^\/v1\/me(\/|$)/.test(url.pathname),
            handler: 'NetworkOnly',
          },
          {
            // Live public models (live list, court board, one match) change every few seconds.
            urlPattern: ({ url }) => /^\/v1\/public\/tournaments\/[^/]+\/(live|courts|matches\/[^/]+)$/.test(url.pathname),
            handler: 'NetworkFirst',
            options: { cacheName: 'public-live', networkTimeoutSeconds: 3, expiration: { maxEntries: 100, maxAgeSeconds: 60 * 60 } },
          },
          {
            // C-09: the public store polls these with If-None-Match; a cache-first answer would show the previous
            // poll's data as new. The network answers (200 or 304); the cached copy is only for offline or > 3 s.
            urlPattern: ({ url }) => url.pathname.startsWith('/v1/public/'),
            handler: 'NetworkFirst',
            options: { cacheName: 'public-json', networkTimeoutSeconds: 3, expiration: { maxEntries: 200, maxAgeSeconds: 24 * 60 * 60 } },
          },
          {
            // The scorer's match: last known state when the court has no signal.
            urlPattern: ({ url }) => /^\/v1\/tournaments\/[^/]+\/matches\/[^/]+$/.test(url.pathname),
            handler: 'NetworkFirst',
            options: {
              cacheName: 'scorer-match',
              networkTimeoutSeconds: 3,
              expiration: { maxEntries: 50, maxAgeSeconds: 24 * 60 * 60 },
              plugins: [scorerMatchCachePlugin],
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 3000,
    host: true,
    proxy: apiProxy,
  },
  preview: {
    proxy: apiProxy,
  },
  build: {
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-vue': ['vue', 'vue-router', 'pinia'],
          'vendor-vuetify': ['vuetify'],
          'vendor-api': ['openapi-fetch'],
        },
      },
    },
  },
});
