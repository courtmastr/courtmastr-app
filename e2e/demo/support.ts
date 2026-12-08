// Shared helpers for the multi-club demo tests (e2e/demo). They run against the seeded demo data from
// scripts/seed/demo-api.ts, either on staging or on the local API stack.
//
//   Staging: DEMO_BASE_URL=https://<app> DEMO_COGNITO_CLIENT_ID=<spa client> DEMO_PASSWORDS_JSON='{"<key>":"<password>"}'
//            npx playwright test --project=demo-multiclub
//   Local:   npx playwright test --project=demo-multiclub   (starts the local stack and seeds it first)
//
// Accounts and their keys: scripts/seed/demo-accounts.json. Passwords come from SSM /courtmastr/staging/demo/<key>-password.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';

export const STAGING_BASE = (process.env.DEMO_BASE_URL ?? '').replace(/\/$/, '');
export const IS_STAGING = STAGING_BASE !== '';
/** API root without /v1 (staging serves the API under the app's /v1 route). */
const API_ROOT = IS_STAGING ? STAGING_BASE : 'http://127.0.0.1:3010';
const REGION = process.env.DEMO_COGNITO_REGION ?? 'us-east-1';

export type AccountRole = 'platform-admin' | 'no-membership' | 'org-admin' | 'org-organizer' | 'scorekeeper' | 'checkin';

export interface Account {
  readonly key: string;
  readonly email: string;
  readonly displayName: string;
  readonly groups: readonly string[];
  readonly club: string | null;
  readonly role: AccountRole;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ACCOUNTS: readonly Account[] = (
  JSON.parse(readFileSync(path.join(ROOT, 'scripts/seed/demo-accounts.json'), 'utf8')) as { accounts: Account[] }
).accounts;

export const account = (key: string): Account => {
  const found = ACCOUNTS.find((a) => a.key === key);
  if (!found) throw new Error(`Unknown demo account ${key}`);
  return found;
};

export const clubAccount = (club: string, role: AccountRole): Account => {
  const found = ACCOUNTS.find((a) => a.club === club && a.role === role);
  if (!found) throw new Error(`No ${role} for ${club}`);
  return found;
};

export interface Result {
  readonly status: number;
  readonly body: unknown;
}

export const call = async (method: string, apiPath: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> => {
  const res = await fetch(`${API_ROOT}${apiPath}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // keep raw text
  }
  return { status: res.status, body: parsed };
};

export const ok = <T>(label: string, result: Result, statuses: readonly number[] = [200]): T => {
  expect(statuses, `${label}: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`).toContain(result.status);
  return result.body as T;
};

/** Denied means the API refused or hid the resource. Both are correct for another tenant. */
export const DENIED = [401, 403, 404];

const passwords = (): Record<string, string> => JSON.parse(process.env.DEMO_PASSWORDS_JSON ?? '{}') as Record<string, string>;

export const passwordOf = (key: string): string => {
  if (!IS_STAGING) return 'persona-pass-1'; // the local dev issuer accepts any password of valid length
  const pw = passwords()[key];
  if (!pw) throw new Error(`DEMO_PASSWORDS_JSON has no password for ${key}`);
  return pw;
};

const tokenCache = new Map<string, string>();

/** An access token for a demo account: Cognito USER_PASSWORD_AUTH on staging, the dev issuer locally. */
export const tokenFor = async (key: string): Promise<string> => {
  const cached = tokenCache.get(key);
  if (cached) return cached;
  const a = account(key);
  let token: string;
  if (IS_STAGING) {
    const clientId = process.env.DEMO_COGNITO_CLIENT_ID;
    if (!clientId) throw new Error('Set DEMO_COGNITO_CLIENT_ID for staging runs.');
    const res = await fetch(`https://cognito-idp.${REGION}.amazonaws.com/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
      body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: clientId, AuthParameters: { USERNAME: a.email, PASSWORD: passwordOf(key) } }),
    });
    const json = (await res.json()) as { AuthenticationResult?: { AccessToken: string }; message?: string };
    if (!json.AuthenticationResult) throw new Error(`Cognito sign-in for ${a.email} failed: ${json.message ?? res.status}`);
    token = json.AuthenticationResult.AccessToken;
  } else {
    const sub = `dev-${a.email.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);
    token = ok<{ accessToken: string }>(`dev token ${a.email}`, await call('POST', '/__dev/token', undefined, { sub, email: a.email, groups: a.groups })).accessToken;
  }
  tokenCache.set(key, token);
  return token;
};

export interface DemoTournament {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly state: string;
}

export interface DemoClub {
  readonly key: string;
  readonly slug: string;
  readonly orgId: string;
  readonly tournaments: readonly DemoTournament[];
}

export const CLUB_SLUGS: Record<string, string> = { lakeside: 'lakeside-badminton', riverside: 'riverside-shuttlers', summit: 'summit-smash' };

let seeded = false;
/** Locally the stack starts empty, so the demo seed runs once per test run (it is idempotent). */
export const ensureSeeded = (): void => {
  if (IS_STAGING || seeded) return;
  execFileSync('npx', ['tsx', 'scripts/seed/demo-api.ts'], { cwd: ROOT, env: { ...process.env, DEMO_DEV_TOKENS: '1', API_URL: API_ROOT }, stdio: 'pipe', timeout: 240_000 });
  seeded = true;
};

/** The three clubs and their tournaments, read as the platform admin. */
export const discoverClubs = async (): Promise<Record<string, DemoClub>> => {
  const admin = await tokenFor('admin');
  const orgs = ok<{ items: { id: string; slug: string }[] }>('list orgs', await call('GET', '/v1/orgs?limit=100', admin)).items;
  const out: Record<string, DemoClub> = {};
  for (const [key, slug] of Object.entries(CLUB_SLUGS)) {
    const org = orgs.find((o) => o.slug === slug);
    if (!org) throw new Error(`Demo club ${slug} is missing: run scripts/seed/demo-api.ts first.`);
    const items = ok<{ items: DemoTournament[] }>(`tournaments of ${slug}`, await call('GET', `/v1/tournaments?limit=100&orgId=${org.id}`, admin)).items;
    out[key] = { key, slug, orgId: org.id, tournaments: items.map((t) => ({ id: t.id, name: t.name, slug: t.slug, state: t.state })) };
  }
  return out;
};

/** The seeded live tournament of each club (scripts/seed/demo-api.ts). Testers may add other LIVE tournaments. */
const SEEDED_LIVE: Record<string, string> = {
  lakeside: 'Lakeside Autumn Classic 2026',
  riverside: 'Riverside City Championships 2026',
  summit: 'Summit Grand Prix 2026',
};

export const liveOf = (club: DemoClub): DemoTournament => {
  const live = club.tournaments.filter((x) => x.state === 'LIVE');
  const t = live.find((x) => x.name === SEEDED_LIVE[club.key]) ?? live[0];
  if (!t) throw new Error(`${club.slug} has no LIVE tournament`);
  return t;
};

export interface DemoMatch {
  readonly id: string;
  readonly status: string;
  readonly version: number;
  readonly scores?: Array<{ gameNumber: number; score1: number; score2: number }>;
  readonly participant1Id?: string | null;
  readonly participant2Id?: string | null;
}

export const inProgressMatches = async (tournamentId: string, token: string): Promise<DemoMatch[]> => {
  const out: DemoMatch[] = [];
  let cursor: string | undefined;
  do {
    const page = ok<{ items: DemoMatch[]; nextCursor?: string | null }>('list matches', await call('GET', `/v1/tournaments/${tournamentId}/matches?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, token));
    out.push(...page.items.filter((m) => m.status === 'in_progress'));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
};

/** The match's current in-progress score as a scores write body (resending it changes nothing but the version). */
export const sameScores = (m: DemoMatch): { scores: Array<{ gameNumber: number; score1: number; score2: number }>; complete: false } => ({
  scores: (m.scores ?? []).map(({ gameNumber, score1, score2 }) => ({ gameNumber, score1, score2 })),
  complete: false,
});

/** Signs in through the login form with the account's demo password. */
export const signIn = async (page: Page, key: string): Promise<void> => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(account(key).email);
  await page.locator('input[type="password"]').fill(passwordOf(key));
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 20_000 }).not.toBe('/login');
};
