// Persona journey: anonymous spectator. No account and no token. Follows a live tournament through its public
// pages (org home, tournament home, schedule, bracket, player lookup, live scores) and never receives personal data:
// no response carries a player's email or phone, or any email/phone field.
import { test, expect, type Response } from '@playwright/test';
import { createTournament, generateBracket, tokenFor } from '../utils/api-scenarios';
import { api, uniqueWord } from './support';

test.describe.configure({ mode: 'serial', timeout: 120_000 });

test('anonymous spectator: public pages, and no PII in any network response', async ({ browser }) => {
  const family = uniqueWord();
  const t = await createTournament({
    label: `Spectator Journey ${family}`,
    type: 'singles',
    courts: 2,
    emailPrefix: `spectator.${family.toLowerCase()}`,
    teams: [
      { first: ['Sasha'], last: [family] }, { first: ['Toby'], last: [family] },
      { first: ['Uma'], last: [family] }, { first: ['Victor'], last: [family] },
    ],
  });
  const admin = await tokenFor('admin');
  const matches = await generateBracket(t);
  const playable = matches.filter((m) => m.participant1Id && m.participant2Id);
  const draft = await t.client.send<{ scheduleVersion: number }>('POST', '/schedule', {
    categoryIds: [t.categoryId], courtIds: t.courtIds, startTime: new Date(Date.now() + 10 * 60_000).toISOString(), respectLockedTimes: true,
  }, {}, [200, 201, 202]);
  await t.client.send('POST', '/schedule/publish', { categoryIds: [t.categoryId], scheduleVersion: draft.scheduleVersion }, {}, [200]);
  // One match is live on Court 1 with a score.
  await t.client.command('PUT', playable[0].id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
  await t.client.command('POST', playable[0].id, '/start', {});
  await t.client.command('PUT', playable[0].id, '/scores', { scores: [{ gameNumber: 1, score1: 7, score2: 4 }], complete: false });
  // The organizer pushes the public tournament page (the dashboard's "Push Update").
  await t.client.send('POST', '/public-snapshot', undefined, {}, [200, 201, 202]);

  // The personal data the spectator must never receive.
  const players = await api<{ items: { email?: string | null; phone?: string | null }[] }>('GET', `/v1/tournaments/${t.tournamentId}/players?limit=100`, admin);
  const secrets = players.items.flatMap((p) => [p.email, p.phone]).filter((v): v is string => Boolean(v));
  expect(secrets.length).toBe(8);
  const { slug } = await api<{ slug: string }>('GET', `/v1/tournaments/${t.tournamentId}`, admin);

  const context = await browser.newContext();
  const page = await context.newPage();
  const bodies: { url: string; text: string }[] = [];
  const authorized: string[] = [];
  const pending: Promise<void>[] = [];
  page.on('request', (request) => {
    if (request.headers().authorization) authorized.push(request.url());
  });
  page.on('response', (response: Response) => {
    const url = response.url();
    if (!/\/v1\/|\/__dev\/|\/ws/.test(url)) return;
    pending.push(response.text().then((text) => { bodies.push({ url, text }); }, () => undefined));
  });

  try {
    await page.goto('/demo-club');
    await expect(page.getByText(`Spectator Journey ${family}`).first()).toBeVisible({ timeout: 30_000 });

    await page.goto(`/t/${slug}`);
    await expect(page.getByText(`Spectator Journey ${family}`).first()).toBeVisible({ timeout: 30_000 });

    // The legacy spectator links open the matching tab of the one public page, /t/<slug> (round 2, #277–#304).
    const sections = page.getByRole('navigation', { name: 'Tournament sections' });
    await page.goto(`/tournaments/${t.tournamentId}/schedule`);
    await expect(page).toHaveURL(new RegExp(`/t/${slug}(\\?(?!.*\\btab=)[^#]*)?$`), { timeout: 30_000 });
    await expect(sections.getByRole('button', { name: 'Schedule' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('Sasha').first()).toBeVisible({ timeout: 30_000 });

    await page.goto(`/tournaments/${t.tournamentId}/bracket`);
    await expect(page).toHaveURL(new RegExp(`/t/${slug}\\?(.*&)?tab=bracket(&|$)`), { timeout: 30_000 });
    await expect(sections.getByRole('button', { name: 'Bracket' })).toHaveAttribute('aria-current', 'page');

    await page.goto(`/tournaments/${t.tournamentId}/player`);
    await page.getByRole('textbox', { name: 'Search your name' }).fill('Uma');
    await expect(page.getByText('Your Schedule')).toBeVisible({ timeout: 30_000 });

    await page.goto(`/tournaments/${t.tournamentId}/score`);
    await expect(page).toHaveURL(new RegExp(`/t/${slug}(\\?(?!.*\\btab=)[^#]*)?$`), { timeout: 30_000 });
    // The live match is listed on its court, marked live.
    const liveCard = page.locator('.match-card--live');
    await expect(liveCard).toHaveCount(1, { timeout: 30_000 });
    await expect(liveCard).toContainText('LIVE');
    await expect(liveCard).toContainText('Court 1');

    await Promise.all(pending);
  } finally {
    await context.close();
  }

  expect(authorized, 'an anonymous spectator sends no bearer token').toEqual([]);
  expect(bodies.length).toBeGreaterThan(0);
  const leaks = bodies.flatMap(({ url, text }) => [
    ...secrets.filter((secret) => text.includes(secret)).map((secret) => `${url} contains ${secret}`),
    ...(/"(email|phone|phoneNumber|contactEmail)"\s*:\s*"[^"]+"/.test(text) ? [`${url} has an email/phone field`] : []),
  ]);
  expect(leaks).toEqual([]);
});
