// @vitest-environment node
// E5 reviews and bug reports through the HTTP shim: submissions are always pending (SEC-12), moderation is platform
// only and the public list carries no submitter identity (SEC-09); bug reports are signed-in only, sanitized before
// forwarding, take only app-origin https page URLs and are rate limited (SEC-14).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { expectStatus, uploadFile } from './support/workspace';

let h: Harness;
let admin: TestUser;
let member: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  admin = await h.user('rb-admin', { groups: ['admin'] });
  member = await h.user('rb-member');
  const owner = await h.user('rb-owner');
  tournamentId = (await h.tournament(owner, await h.org(owner), { name: 'Review Open' })).id;
});

afterAll(async () => {
  await h.close();
});

const review = { rating: 5, quote: 'Smooth event, live scores were great.', displayName: 'Pat' };

describe('reviews', () => {
  it('stores submissions pending, moderates them, and lists only approved ones publicly without identity', async () => {
    const signedIn = await h.call<{ reviewId: string; status: string }>('POST', '/v1/reviews', { token: member.token, body: { ...review, tournamentId } });
    expect(expectStatus(signedIn, 201).body.status).toBe('pending');
    expectStatus(await h.call('POST', '/v1/reviews', { token: member.token, body: { ...review, status: 'approved' } }), 400);
    expectStatus(await h.call('POST', '/v1/reviews', { token: member.token, body: { ...review, tournamentId: 'no-such-tournament' } }), 422);
    const anonymous = await h.call<{ reviewId: string; status: string }>('POST', '/v1/public/reviews', { body: { ...review, displayName: 'Anon' }, headers: { 'x-forwarded-for': '198.51.100.7' } });
    expect(expectStatus(anonymous, 201).body.status).toBe('pending');
    expect((await h.call<{ items: unknown[] }>('GET', '/v1/public/reviews')).body.items).toEqual([]);

    expectStatus(await h.call('GET', '/v1/reviews', { token: member.token }), 403);
    const pending = await h.call<{ items: { id: string; source: string; submitterUserId: string | null; tournamentName?: string }[] }>('GET', '/v1/reviews?status=pending', { token: admin.token });
    const mine = expectStatus(pending, 200).body.items.find((r) => r.id === signedIn.body.reviewId);
    expect(mine).toMatchObject({ source: 'authenticated', submitterUserId: member.id, tournamentName: 'Review Open' });
    expect(pending.body.items.find((r) => r.id === anonymous.body.reviewId)).toMatchObject({ source: 'public', submitterUserId: null });

    const path = `/v1/reviews/${signedIn.body.reviewId}`;
    expectStatus(await h.call('PATCH', path, { token: member.token, body: { status: 'approved' } }), 403);
    expectStatus(await h.call('PATCH', path, { token: admin.token, body: { isFeatured: true } }), 422);
    const approved = await h.call<{ status: string; isFeatured: boolean; moderatedByUserId: string }>('PATCH', path, { token: admin.token, body: { status: 'approved', isFeatured: true, moderationNote: 'nice' } });
    expect(expectStatus(approved, 200).body).toMatchObject({ status: 'approved', isFeatured: true, moderatedByUserId: admin.id });
    expect(approved.body).not.toHaveProperty('GSI2PK');

    const publicList = await h.call<{ items: Record<string, unknown>[] }>('GET', '/v1/public/reviews?featured=true');
    expect(expectStatus(publicList, 200).body.items.map((r) => r.id)).toEqual([signedIn.body.reviewId]);
    expect(publicList.body.items[0]).not.toHaveProperty('submitterUserId');
    expect(publicList.body.items[0]).not.toHaveProperty('submitterEmail');
    expect(JSON.stringify(publicList.body)).not.toContain('@');
    const byTournament = await h.call<{ items: unknown[] }>('GET', `/v1/public/reviews?tournamentId=${tournamentId}`);
    expect(byTournament.body.items).toHaveLength(1);

    // Rejecting moves it off the public list; the audit trail records each moderation.
    expectStatus(await h.call('PATCH', path, { token: admin.token, body: { status: 'rejected' } }), 200);
    expect((await h.call<{ items: unknown[] }>('GET', '/v1/public/reviews')).body.items).toEqual([]);
    const audit = (await h.scanTable()).filter((i) => i.PK === 'PLATFORM#LOG' && i.action === 'review_moderate');
    expect(audit).toHaveLength(2);
  });

  it('rate limits anonymous submissions per IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await h.call('POST', '/v1/public/reviews', { body: review, headers: { 'x-forwarded-for': '198.51.100.99' } })).status);
    }
    expect(statuses).toEqual([201, 201, 201, 429]);
  });
});

describe('bug reports (SEC-14)', () => {
  it('requires sign-in, checks the page URL and the screenshot, and forwards a sanitized report', async () => {
    const reporter = await h.user('rb-reporter');
    expectStatus(await h.call('POST', '/v1/bug-reports', { body: { description: 'The bracket does not load.' } }), 401);
    for (const pageUrl of ['http://courtmastr.app/t/x', 'https://evil.example/phish', 'https://user:pw@courtmastr.app/']) {
      expectStatus(await h.call('POST', '/v1/bug-reports', { token: reporter.token, body: { description: 'The bracket does not load.', pageUrl } }), 422);
    }
    const foreign = await uploadFile(h, member, { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 32 });
    expectStatus(await h.call('POST', '/v1/bug-reports', { token: reporter.token, body: { description: 'The bracket does not load.', screenshotUploadId: foreign.uploadId } }), 422);
    const own = await uploadFile(h, reporter, { purpose: 'bug_screenshot', contentType: 'image/png', contentLength: 32 });
    const before = h.runtime.bugReports.forwarded.length;
    const submitted = await h.call<{ id: string; status: string; githubIssueNumber: number }>('POST', '/v1/bug-reports', {
      token: reporter.token,
      body: {
        description: 'Ping @octocat <img src=x onerror=alert(1)> [click](https://evil.example) **bold**',
        pageUrl: 'https://courtmastr.app/t/open?tab=bracket',
        browserInfo: 'Firefox `rm -rf`',
        screenshotUploadId: own.uploadId,
      },
    });
    expect(expectStatus(submitted, 201).body).toMatchObject({ status: 'forwarded', githubIssueNumber: expect.any(Number) });
    const [forwarded] = h.runtime.bugReports.forwarded.slice(before);
    expect(forwarded.body).not.toContain('@octocat');
    expect(forwarded.body).not.toContain('<img');
    expect(forwarded.body).not.toContain('[click](');
    expect(forwarded.body).toContain('\\*\\*bold\\*\\*');
    expect(forwarded.title).not.toContain('@');
    expect(forwarded.body).not.toContain('example.test');

    expectStatus(await h.call('GET', `/v1/bug-reports/${submitted.body.id}`, { token: reporter.token }), 403);
    const detail = await h.call<{ status: string; screenshotUrl: string | null; githubIssueUrl: string }>('GET', `/v1/bug-reports/${submitted.body.id}`, { token: admin.token });
    expect(expectStatus(detail, 200).body).toMatchObject({ status: 'forwarded', githubIssueUrl: expect.stringContaining('github.com') });
    expect(detail.body.screenshotUrl).toMatch(/read=1/);
    const list = await h.call<{ items: { id: string; screenshotUrl: string | null }[] }>('GET', '/v1/bug-reports', { token: admin.token });
    expect(list.body.items.find((b) => b.id === submitted.body.id)?.screenshotUrl).toBeNull();

    // The rate limit counts refused attempts too, so the forwarding failure is reported by another user.
    const second = await h.user('rb-reporter-2');
    h.runtime.bugReports.failNext = true;
    const failed = await h.call<{ status: string }>('POST', '/v1/bug-reports', { token: second.token, body: { description: 'Second problem report here.' } });
    expect(expectStatus(failed, 201).body.status).toBe('failed');
  });

  it('allows five reports per hour per user and IP', async () => {
    const reporter = await h.user('rb-limited');
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await h.call('POST', '/v1/bug-reports', { token: reporter.token, body: { description: `Report number ${i} is here.` }, headers: { 'x-forwarded-for': '203.0.113.50' } })).status);
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});
