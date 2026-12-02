// Shared helpers for the persona journeys (e2e/personas). Setup goes through the local API as the dev personas,
// exactly like e2e/utils/api-scenarios.ts; the journey itself goes through the SPA.
import { expect, type Page } from '@playwright/test';
import { expectOk, idem, request, tokenFor } from '../utils/api-scenarios';

/** The dev issuer's subject for an email, as LocalDevAuthProvider derives it. */
const subjectOf = (email: string): string =>
  `dev-${email.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);

export interface DevUser {
  readonly email: string;
  readonly token: string;
  readonly userId: string;
}

/** A fresh signed-in user (no staff role) with a profile, as the SPA creates one on first sign-in. */
export const devUser = async (email: string, displayName: string): Promise<DevUser> => {
  const issued = expectOk<{ accessToken: string }>(
    `token ${email}`,
    await request('POST', '/__dev/token', undefined, { sub: subjectOf(email), email, groups: [] }),
    [200],
  );
  const token = issued.accessToken;
  const me = await request('GET', '/v1/me', token);
  const profile = me.status === 200
    ? (me.body as { user: { id: string } })
    : expectOk<{ user: { id: string } }>(`POST /me ${email}`, await request('POST', '/v1/me', token, { displayName }));
  return { email, token, userId: profile.user.id };
};

/** Signs in through the login form (the dev issuer accepts any password of valid length). */
export const signIn = async (page: Page, email: string): Promise<void> => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.locator('input[type="password"]').fill('persona-pass-1');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).not.toBe('/login');
};

/** Calls the API and asserts the status. */
export const api = async <T>(method: string, path: string, token: string, body?: unknown, ok: readonly number[] = [200, 201]): Promise<T> =>
  expectOk<T>(`${method} ${path}`, await request(method, path, token, body, method === 'GET' ? {} : idem()), ok);

export const uniqueStamp = (): string => Date.now().toString(36);

/** A letters-only token, so seeded names stay unique per run and searchable by name. */
export const uniqueWord = (): string => {
  const letters = Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
  return letters[0].toUpperCase() + letters.slice(1);
};

/** Sets a volunteer PIN for a tournament role (check-in or scorekeeper), as the organizer does in Settings. */
export const setVolunteerPin = async (tournamentId: string, role: 'checkin' | 'scorekeeper', pin: string, adminToken: string): Promise<void> => {
  await api('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/${role}`, adminToken, { enabled: true, pin, generate: false }, [200]);
};

export const registrationStatus = async (tournamentId: string, registrationId: string, token: string): Promise<string> =>
  (await api<{ status: string }>('GET', `/v1/tournaments/${tournamentId}/registrations/${registrationId}`, token, undefined, [200])).status;

export const stateOf = async (tournamentId: string): Promise<string> =>
  (await api<{ state?: string }>('GET', `/v1/tournaments/${tournamentId}`, await tokenFor('admin'))).state ?? '';

/** Confirms each lifecycle step in Match Control's banner until the tournament is Live; returns the dialog titles. */
export const stepToLive = async (page: Page, tournamentId: string): Promise<string[]> => {
  const titles: string[] = [];
  for (let step = 0; step < 6 && (await stateOf(tournamentId)) !== 'LIVE'; step += 1) {
    const before = await stateOf(tournamentId);
    await page.getByRole('button', { name: /^Move to / }).click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByTestId('state-change-confirm') });
    await expect(dialog).toBeVisible();
    titles.push((await dialog.locator('.v-card-title, h2').first().innerText()).trim());
    const ack = dialog.getByTestId('state-change-ack');
    if (await ack.isVisible()) await ack.locator('input').check();
    await dialog.getByTestId('state-change-confirm').click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => stateOf(tournamentId)).not.toBe(before);
  }
  return titles;
};
