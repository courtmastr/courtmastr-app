/**
 * Demo data for a deployed CourtMastr API (staging) or the local API stack. Everything goes through the public API
 * as real users, like a client would, so it exercises authn, authz and validation.
 *
 * Creates one club and three tournaments in different states:
 *   - "Lakeside Spring Open 2026": COMPLETED, men's singles (8), every match scored.
 *   - "Lakeside Autumn Classic 2026": LIVE, men's doubles (8 teams): three quarterfinals done, one in progress on court.
 *   - "Lakeside Winter Cup 2027": registration open, two categories with entries, no bracket yet.
 * Re-running is safe: a tournament whose name already exists in the club is skipped.
 *
 * Run (staging, from CI):  API_URL=https://<app> DEMO_ADMIN_TOKEN=... DEMO_ORGANIZER_TOKEN=... npx tsx scripts/seed/demo-api.ts
 * Run (local):             npm run api:dev   then   DEMO_DEV_TOKENS=1 npx tsx scripts/seed/demo-api.ts
 * Tokens are Cognito access tokens. The admin token's user must be in the Cognito `admin` group.
 */

const API = (process.env.API_URL ?? 'http://127.0.0.1:3010').replace(/\/$/, '');

interface Result {
  readonly status: number;
  readonly body: unknown;
}

interface ApiMatch {
  readonly id: string;
  readonly status: string;
  readonly round: number;
  readonly matchNumber: number;
  readonly participant1Id?: string | null;
  readonly participant2Id?: string | null;
  readonly version: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One call. A 429 (per-credential limits) waits with backoff until the API accepts it, up to two minutes. */
const request = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> => {
  const deadline = Date.now() + 120_000;
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 10_000)) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && Date.now() < deadline) {
      await sleep(delay);
      continue;
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // keep the raw text for the error message
    }
    return { status: res.status, body: parsed };
  }
};

const expectOk = <T>(label: string, result: Result, ok: readonly number[] = [200, 201]): T => {
  if (!ok.includes(result.status)) throw new Error(`${label}: HTTP ${result.status} ${JSON.stringify(result.body)}`);
  return result.body as T;
};

const idem = (): Record<string, string> => ({ 'idempotency-key': crypto.randomUUID() });

const devToken = async (email: string, groups: string[]): Promise<string> => {
  const sub = `dev-${email.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);
  return expectOk<{ accessToken: string }>(`dev token ${email}`, await request('POST', '/__dev/token', undefined, { sub, email, groups }), [200]).accessToken;
};

const tokens = async (): Promise<{ admin: string; organizer: string }> => {
  if (process.env.DEMO_DEV_TOKENS === '1') {
    return { admin: await devToken('demo.admin@example.com', ['admin']), organizer: await devToken('demo.organizer@example.com', []) };
  }
  const admin = process.env.DEMO_ADMIN_TOKEN;
  const organizer = process.env.DEMO_ORGANIZER_TOKEN;
  if (!admin || !organizer) throw new Error('Set DEMO_ADMIN_TOKEN and DEMO_ORGANIZER_TOKEN (or DEMO_DEV_TOKENS=1 locally).');
  return { admin, organizer };
};

/** Creates the caller's profile on first use and returns the user id. */
const ensureProfile = async (token: string, displayName: string): Promise<string> => {
  const me = await request('GET', '/v1/me', token);
  if (me.status === 200) return (me.body as { user: { id: string } }).user.id;
  return expectOk<{ user: { id: string } }>(`create profile ${displayName}`, await request('POST', '/v1/me', token, { displayName })).user.id;
};

class Tournament {
  constructor(
    readonly id: string,
    readonly token: string,
  ) {}

  async send<T>(method: string, path: string, body?: unknown, ok: readonly number[] = [200, 201], headers: Record<string, string> = {}): Promise<T> {
    return expectOk<T>(`${method} ${path}`, await request(method, `/v1/tournaments/${this.id}${path}`, this.token, body, { ...idem(), ...headers }), ok);
  }

  async matches(categoryId: string): Promise<ApiMatch[]> {
    return expectOk<{ items: ApiMatch[] }>('list matches', await request('GET', `/v1/tournaments/${this.id}/matches?limit=100&categoryId=${categoryId}`, this.token), [200]).items;
  }

  async command(matchId: string, method: string, suffix: string, body: unknown): Promise<void> {
    const match = expectOk<ApiMatch>('read match', await request('GET', `/v1/tournaments/${this.id}/matches/${matchId}`, this.token), [200]);
    await this.send(method, `/matches/${matchId}${suffix}`, body, [200, 201], { 'if-match': `"${match.version}"` });
  }

  /** The lifecycle moves one step at a time (DRAFT, REG_OPEN, REG_CLOSED, SEEDING, BRACKET_GENERATED, BRACKET_LOCKED, LIVE, COMPLETED). */
  async transition(to: string): Promise<void> {
    await this.send('POST', '/state-transitions', { to, unlock: false }, [200]);
  }
}

const FIRST = ['James', 'Priya', 'Wei', 'Carlos', 'Aiko', 'Marcus', 'Elena', 'Ravi', 'Sofia', 'Daniel', 'Mei', 'Omar', 'Hannah', 'Kenji', 'Lucia', 'Arjun', 'Grace', 'Tomas', 'Nadia', 'Ethan', 'Leila', 'Viktor', 'Chloe', 'Samuel'];
const LAST = ['Chen', 'Patel', 'Garcia', 'Kim', 'Nguyen', 'Okafor', 'Rossi', 'Singh', 'Tanaka', 'Muller', 'Silva', 'Haddad', 'Johnson', 'Kowalski', 'Moreau', 'Reddy', 'Lee', 'Novak', 'Hassan', 'Brown', 'Ali', 'Petrov', 'Dubois', 'Wright'];
let nameCursor = 0;
const nextName = (): { first: string; last: string } => {
  const i = nameCursor;
  nameCursor += 1;
  return { first: FIRST[i % FIRST.length], last: LAST[(i * 7) % LAST.length] };
};

interface CategoryPlan {
  readonly name: string;
  readonly type: 'singles' | 'doubles';
  readonly gender: 'men' | 'women' | 'mixed';
  readonly entries: number;
}

interface TournamentPlan {
  readonly name: string;
  readonly startOffsetDays: number;
  readonly courts: number;
  readonly categories: readonly CategoryPlan[];
}

/** A tournament with its courts, categories, players and approved, checked-in registrations. */
const createTournament = async (admin: string, orgId: string, organizerId: string, plan: TournamentPlan, tag: string): Promise<{ t: Tournament; categoryIds: string[]; courtIds: string[] }> => {
  const start = new Date();
  start.setUTCHours(14, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() + plan.startOffsetDays);
  const created = expectOk<{ id: string }>(
    `create ${plan.name}`,
    await request('POST', '/v1/tournaments', admin, {
      name: plan.name,
      description: 'Demo tournament created by scripts/seed/demo-api.ts.',
      sport: 'badminton',
      format: 'single_elimination',
      startDate: start.toISOString(),
      endDate: new Date(start.getTime() + 9 * 3_600_000).toISOString(),
      location: 'Lakeside Sports Centre',
      maxParticipants: 64,
      orgId,
      settings: { minRestTimeMinutes: 0, matchDurationMinutes: 30, allowSelfRegistration: false, requireApproval: false, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 },
    }, idem()),
  );
  const t = new Tournament(created.id, admin);
  await t.transition('REG_OPEN');
  await t.send('POST', '/members', { userId: organizerId, role: 'organizer' }, [200, 201, 409]);
  const courtIds: string[] = [];
  for (let i = 0; i < plan.courts; i += 1) courtIds.push((await t.send<{ id: string }>('POST', '/courts', { name: `Court ${i + 1}`, number: i + 1 })).id);

  const categoryIds: string[] = [];
  for (const [ci, c] of plan.categories.entries()) {
    const category = await t.send<{ id: string }>('POST', '/categories', { name: c.name, type: c.type, gender: c.gender, ageGroup: 'open', format: 'single_elimination', seedingEnabled: true, maxParticipants: 32 });
    categoryIds.push(category.id);
    for (let e = 0; e < c.entries; e += 1) {
      const people = Array.from({ length: c.type === 'singles' ? 1 : 2 }, () => nextName());
      const playerIds: string[] = [];
      for (const [p, person] of people.entries()) {
        const player = await t.send<{ id: string }>('POST', '/players', {
          firstName: person.first,
          lastName: person.last,
          email: `${person.first}.${person.last}.${tag}${ci}${e}${p}@example.com`.toLowerCase(),
          phone: `555-01${String(10 + e).slice(-2)}`,
          skillLevel: 3 + ((e * 3 + p) % 6),
        });
        playerIds.push(player.id);
      }
      const teamName = people.map((p) => `${p.first} ${p.last}`).join(' / ');
      await t.send('POST', '/registrations', c.type === 'singles'
        ? { categoryId: category.id, participantType: 'player', playerId: playerIds[0], seed: e + 1, status: 'approved' }
        : { categoryId: category.id, participantType: 'team', playerId: playerIds[0], partnerPlayerId: playerIds[1], teamName, seed: e + 1, status: 'approved' });
    }
  }
  return { t, categoryIds, courtIds };
};

const checkInAll = async (t: Tournament, categoryId: string): Promise<void> => {
  await t.send('PUT', `/categories/${categoryId}/check-in-window`, { open: true }, [200]);
  const regs = expectOk<{ items: { id: string; categoryId: string }[] }>('list registrations', await request('GET', `/v1/tournaments/${t.id}/registrations?limit=100&categoryId=${categoryId}`, t.token), [200]);
  for (const r of regs.items) await t.send('PUT', `/registrations/${r.id}/check-in`, {}, [200, 201, 409]);
};

const startBracket = async (t: Tournament, categoryId: string): Promise<void> => {
  await t.transition('REG_CLOSED');
  await t.transition('SEEDING');
  await t.send('POST', `/categories/${categoryId}/bracket`, {}, [200, 201]);
  await t.transition('BRACKET_GENERATED');
  await t.transition('BRACKET_LOCKED');
  await t.transition('LIVE');
};

/** Plausible best-of-three scores; the higher seed (participant 1) usually wins. */
const GAME_SETS: Array<Array<[number, number]>> = [
  [[21, 17], [21, 15]],
  [[19, 21], [21, 18], [21, 16]],
  [[21, 12], [23, 21]],
  [[21, 19], [17, 21], [22, 20]],
  [[15, 21], [21, 14], [18, 21]],
];

let scoreTurn = 0;
const finish = async (tokensByTurn: readonly Tournament[], match: ApiMatch): Promise<void> => {
  const games = GAME_SETS[(match.round * 3 + match.matchNumber) % GAME_SETS.length];
  scoreTurn += 1;
  // Score writes are limited per credential, so the admin and the organizer take turns.
  await tokensByTurn[scoreTurn % tokensByTurn.length].command(match.id, 'PUT', '/scores', {
    scores: games.map(([score1, score2], i) => ({ gameNumber: i + 1, score1, score2 })),
    complete: true,
  });
};

const playable = (m: ApiMatch): boolean => Boolean(m.participant1Id && m.participant2Id) && !['completed', 'walkover', 'cancelled'].includes(m.status);

const main = async (): Promise<void> => {
  console.log(`Seeding demo data at ${API}`);
  const { admin, organizer } = await tokens();
  await ensureProfile(admin, 'Demo Admin');
  const organizerId = await ensureProfile(organizer, 'Demo Organizer');

  const org = { name: 'Lakeside Badminton Club', slug: 'lakeside-badminton' };
  const created = await request('POST', '/v1/orgs', admin, org, idem());
  let orgId: string;
  if (created.status === 200 || created.status === 201) {
    orgId = (created.body as { id: string }).id;
  } else {
    const orgs = expectOk<{ items: { id: string; slug: string }[] }>('list orgs', await request('GET', '/v1/orgs?limit=100', admin), [200]);
    const found = orgs.items.find((o) => o.slug === org.slug);
    if (!found) throw new Error(`create org: HTTP ${created.status} ${JSON.stringify(created.body)}`);
    orgId = found.id;
  }
  await request('POST', `/v1/orgs/${orgId}/members`, admin, { userId: organizerId, role: 'organizer' }, idem());
  await request('PATCH', '/v1/me', admin, { activeOrgId: orgId });
  await request('PATCH', '/v1/me', organizer, { activeOrgId: orgId });

  const existing = expectOk<{ items: { name: string }[] }>('list tournaments', await request('GET', `/v1/tournaments?limit=100&orgId=${orgId}`, admin), [200]).items.map((x) => x.name);
  const skip = (name: string): boolean => {
    if (!existing.includes(name)) return false;
    console.log(`  ${name}: exists, skipped`);
    return true;
  };

  // 1. Completed.
  const spring: TournamentPlan = { name: 'Lakeside Spring Open 2026', startOffsetDays: -60, courts: 4, categories: [{ name: "Men's Singles", type: 'singles', gender: 'men', entries: 8 }] };
  if (!skip(spring.name)) {
    const { t, categoryIds } = await createTournament(admin, orgId, organizerId, spring, 'sp');
    const scorers = [t, new Tournament(t.id, organizer)];
    await checkInAll(t, categoryIds[0]);
    await startBracket(t, categoryIds[0]);
    for (let round = 0; round < 6; round += 1) {
      const open = (await t.matches(categoryIds[0])).filter(playable);
      if (open.length === 0) break;
      for (const m of open) await finish(scorers, m);
    }
    await t.transition('COMPLETED');
    console.log(`  ${spring.name}: completed`);
  }

  // 2. Live.
  const autumn: TournamentPlan = { name: 'Lakeside Autumn Classic 2026', startOffsetDays: 0, courts: 4, categories: [{ name: "Men's Doubles", type: 'doubles', gender: 'men', entries: 8 }] };
  if (!skip(autumn.name)) {
    const { t, categoryIds, courtIds } = await createTournament(admin, orgId, organizerId, autumn, 'au');
    const scorers = [t, new Tournament(t.id, organizer)];
    await checkInAll(t, categoryIds[0]);
    await startBracket(t, categoryIds[0]);
    const firstRound = (await t.matches(categoryIds[0])).filter(playable).sort((a, b) => a.matchNumber - b.matchNumber);
    for (const m of firstRound.slice(0, 3)) await finish(scorers, m);
    const onCourt = firstRound[3];
    if (onCourt) {
      await t.command(onCourt.id, 'PUT', '/court-assignment', { courtId: courtIds[0], force: true });
      await t.command(onCourt.id, 'POST', '/start', {});
      await t.command(onCourt.id, 'PUT', '/scores', { scores: [{ gameNumber: 1, score1: 21, score2: 18 }, { gameNumber: 2, score1: 11, score2: 9 }], complete: false });
    }
    console.log(`  ${autumn.name}: live`);
  }

  // 3. Registration open.
  const winter: TournamentPlan = {
    name: 'Lakeside Winter Cup 2027',
    startOffsetDays: 45,
    courts: 6,
    categories: [
      { name: "Women's Singles", type: 'singles', gender: 'women', entries: 6 },
      { name: 'Mixed Doubles', type: 'doubles', gender: 'mixed', entries: 5 },
    ],
  };
  if (!skip(winter.name)) {
    await createTournament(admin, orgId, organizerId, winter, 'wi');
    console.log(`  ${winter.name}: registration open`);
  }
  console.log('Demo data ready.');
};

main().catch((err: unknown) => {
  console.error('Error seeding demo data:', err);
  process.exitCode = 1;
});
