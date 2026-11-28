// Read-only smoke for a deployed environment (staging or prod; ADR-001 4.8 steps 4 and 6, TO-11 prep).
// Skipped unless SMOKE_BASE_URL is set; no CI job points it at a real environment yet.
//
//   SMOKE_BASE_URL=https://staging.example.org npx playwright test --project=deployed-smoke
//   SMOKE_API_URL         API base (default: $SMOKE_BASE_URL/v1, the CloudFront /v1 route)
//   SMOKE_TOURNAMENT_SLUG a published tournament to open on the public pages (optional)
//
// It never writes: the browser may only send GET/HEAD/OPTIONS to the API, and the checks call GET only.
import { test, expect, type Page } from '@playwright/test';

const BASE = (process.env.SMOKE_BASE_URL ?? '').replace(/\/$/, '');
const API = (process.env.SMOKE_API_URL ?? (BASE ? `${BASE}/v1` : '')).replace(/\/$/, '');
const SLUG = process.env.SMOKE_TOURNAMENT_SLUG ?? '';
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

test.skip(!BASE, 'SMOKE_BASE_URL is not set: the deployed-environment smoke runs only against a real environment');
test.describe.configure({ mode: 'serial' });

/** Refuses every API write the page tries, and records it so the test fails. */
const readOnly = async (page: Page): Promise<string[]> => {
  const writes: string[] = [];
  const apiOrigin = new URL(API).origin;
  await page.route((url) => url.origin === apiOrigin || url.pathname.startsWith('/v1/'), async (route) => {
    const request = route.request();
    if (READ_METHODS.has(request.method())) return route.continue();
    writes.push(`${request.method()} ${request.url()}`);
    return route.abort('blockedbyclient');
  });
  return writes;
};

test('the API is healthy', async ({ request }) => {
  const res = await request.get(`${API}/public/health`);
  expect(res.status()).toBe(200);
});

test('the dev token issuer does not exist outside local', async ({ request }) => {
  // CloudFront answers unknown paths with the SPA's index.html (200, text/html), so a 200 alone proves nothing.
  // What matters is that no token comes back: a refusal (4xx/5xx) or the HTML fallback passes, any JSON 200 fails.
  const res = await request.get(`${API.replace(/\/v1$/, '')}/__dev/token`);
  const contentType = res.headers()['content-type'] ?? '';
  const body = await res.text();
  const label = `${res.status()} ${contentType} from /__dev/token`;
  expect(body, label).not.toMatch(/"(accessToken|idToken|access_token|id_token|token)"\s*:/);
  if (res.ok()) expect(contentType, label).toMatch(/^text\/html\b/);
});

test('the SPA shell loads and the sign-in page renders', async ({ page }) => {
  const writes = await readOnly(page);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const home = await page.goto(BASE);
  expect(home?.status()).toBeLessThan(400);
  await expect(page).toHaveTitle(/CourtMastr/);

  await page.goto(`${BASE}/login`);
  await expect(page.getByLabel('Email')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();

  expect(errors).toEqual([]);
  expect(writes).toEqual([]);
});

test('a published tournament renders on its public page without personal data', async ({ page, request }) => {
  test.skip(!SLUG, 'SMOKE_TOURNAMENT_SLUG is not set');
  const model = await request.get(`${API}/public/tournaments/${SLUG}`);
  expect(model.status()).toBe(200);
  const body = await model.text();
  expect(body).not.toMatch(/"(email|phone|phoneNumber)"\s*:\s*"[^"]+"/);
  const { name } = JSON.parse(body) as { name: string };

  const writes = await readOnly(page);
  await page.goto(`${BASE}/t/${SLUG}`);
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
  expect(writes).toEqual([]);
});
