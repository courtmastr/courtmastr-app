/**
 * Multi-club demo data for a deployed CourtMastr API (staging) or the local API stack. Everything goes through the
 * public API as real users, like a client would, so it exercises authn, authz and validation.
 *
 * Three badminton clubs (separate orgs), each with tournaments in mixed states and at least one LIVE tournament:
 *   Lakeside Badminton Club    COMPLETED MS / LIVE MD / REG_OPEN WS+XD                     (the original demo club)
 *   Riverside Shuttlers Academy COMPLETED WS+WD / LIVE MS pools + XD / REG_OPEN WS+MD
 *   Summit Smash Badminton Club COMPLETED MD pools->knockout / LIVE MS+WS+MD+WD+XD / DRAFT
 * Each club gets an owner (org admin), an organizer, and scorekeeper/check-in volunteers on its live tournament.
 * Accounts are listed in scripts/seed/demo-accounts.json; tester.outsider@ has no memberships at all.
 *
 * Re-running is safe: orgs are found by slug, tournaments by name, memberships tolerate 409. Calls are sequential
 * (one in flight) and paced by SEED_PACE_MS, so staging's Lambda concurrency cap is never the bottleneck.
 *
 * Run (staging, from CI): API_URL=https://<app> DEMO_TOKENS_JSON='{"admin":"<jwt>",...}' npx tsx scripts/seed/demo-api.ts
 * Run (local):            npm run api:dev   then   DEMO_DEV_TOKENS=1 npx tsx scripts/seed/demo-api.ts
 * Tokens are Cognito access tokens keyed by account key. The admin token's user must be in the Cognito `admin` group.
 * DEMO_SECRETS_OUT=<path> writes the volunteer PINs it sets (JSON) so CI can store them in SSM; nothing is printed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.API_URL ?? 'http://127.0.0.1:3010').replace(/\/$/, '');
const PACE_MS = Number(process.env.SEED_PACE_MS ?? (API.includes('127.0.0.1') || API.includes('localhost') ? 0 : 40));

interface Account {
  readonly key: string;
  readonly email: string;
  readonly displayName: string;
  readonly groups: readonly string[];
  readonly club: string | null;
  readonly role: 'platform-admin' | 'no-membership' | 'org-admin' | 'org-organizer' | 'scorekeeper' | 'checkin';
}

const ACCOUNTS: readonly Account[] = (
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'demo-accounts.json'), 'utf8')) as { accounts: Account[] }
).accounts;

interface Result {
  readonly status: number;
  readonly body: unknown;
}

interface ApiMatch {
  readonly id: string;
  readonly status: string;
  readonly round: number;
  readonly matchNumber: number;
  readonly groupId?: string | number | null;
  readonly stageId?: string | null;
  readonly participant1Id?: string | null;
  readonly participant2Id?: string | null;
  readonly version: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One call. A 429 (per-credential limits) or a 503 (Lambda throttled) waits with backoff, up to two minutes. */
const request = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> => {
  const deadline = Date.now() + 120_000;
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 10_000)) {
    if (PACE_MS > 0) await sleep(PACE_MS);
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if ((res.status === 429 || res.status === 503) && Date.now() < deadline) {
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

// ------------------------------------------------------------------ users

interface User {
  readonly account: Account;
  readonly token: string;
  readonly userId: string;
}

const devToken = async (account: Account): Promise<string> => {
  const sub = `dev-${account.email.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);
  return expectOk<{ accessToken: string }>(`dev token ${account.email}`, await request('POST', '/__dev/token', undefined, { sub, email: account.email, groups: account.groups }), [200]).accessToken;
};

const loadTokens = async (): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  if (process.env.DEMO_DEV_TOKENS === '1') {
    for (const a of ACCOUNTS) out.set(a.key, await devToken(a));
    return out;
  }
  const json = process.env.DEMO_TOKENS_JSON;
  if (json) for (const [k, v] of Object.entries(JSON.parse(json) as Record<string, string>)) out.set(k, v);
  // The original two-user contract still works (Lakeside only gets what those two users can create).
  if (process.env.DEMO_ADMIN_TOKEN) out.set('admin', process.env.DEMO_ADMIN_TOKEN);
  if (process.env.DEMO_ORGANIZER_TOKEN) out.set('organizer', process.env.DEMO_ORGANIZER_TOKEN);
  if (!out.has('admin')) throw new Error('Set DEMO_TOKENS_JSON (or DEMO_DEV_TOKENS=1 locally).');
  return out;
};

/** Creates the caller's profile on first use and returns the user id. */
const ensureProfile = async (token: string, displayName: string): Promise<string> => {
  const me = await request('GET', '/v1/me', token);
  if (me.status === 200) return (me.body as { user: { id: string } }).user.id;
  return expectOk<{ user: { id: string } }>(`create profile ${displayName}`, await request('POST', '/v1/me', token, { displayName })).user.id;
};

// ------------------------------------------------------------------ tournaments

class Tournament {
  constructor(
    readonly id: string,
    readonly token: string,
  ) {}

  as(user: User): Tournament {
    return new Tournament(this.id, user.token);
  }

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

type Gender = 'men' | 'women' | 'mixed';
type Format = 'single_elimination' | 'round_robin' | 'pool_to_elimination';

interface CategoryPlan {
  readonly name: string;
  readonly type: 'singles' | 'doubles';
  readonly gender: Gender;
  readonly entries: number;
  readonly format?: Format;
  /** pool_to_elimination: players per pool. */
  readonly teamsPerPool?: number;
  /** LIVE only: how far the category got. Omitted on a LIVE tournament means "first round half played". */
  readonly live?: { readonly completed: number; readonly inProgress: number };
}

type Stage = 'DRAFT' | 'REG_OPEN' | 'LIVE' | 'COMPLETED';

interface TournamentPlan {
  readonly name: string;
  readonly stage: Stage;
  readonly startOffsetDays: number;
  readonly courts: number;
  readonly categories: readonly CategoryPlan[];
}

interface ClubPlan {
  readonly key: string;
  readonly name: string;
  readonly slug: string;
  readonly venue: string;
  readonly timezone: string;
  /** Who creates the club's tournaments (Lakeside predates club owners, so the platform admin did). */
  readonly creator: 'admin' | 'owner';
  readonly nameOffset: number;
  readonly tournaments: readonly TournamentPlan[];
}

// Realistic, varied names. Mixed doubles pairs one man and one woman.
const MEN = ['Arjun', 'Wei', 'Kenji', 'Marcus', 'Daniel', 'Ravi', 'Tomas', 'Ethan', 'Omar', 'Viktor', 'Samuel', 'Lucas', 'Hiroshi', 'Anders', 'Rohan', 'Jonas', 'Mateo', 'Kevin', 'Aditya', 'Felix', 'Liam', 'Haruto', 'Nikhil', 'Sebastian'];
const WOMEN = ['Priya', 'Mei', 'Aiko', 'Elena', 'Sofia', 'Hannah', 'Lucia', 'Grace', 'Nadia', 'Leila', 'Chloe', 'Ingrid', 'Ananya', 'Yuki', 'Isabel', 'Freya', 'Meera', 'Lin', 'Zara', 'Camila', 'Sakura', 'Olivia', 'Kavya', 'Emma'];
const LAST = ['Chen', 'Patel', 'Tanaka', 'Nguyen', 'Okafor', 'Rossi', 'Singh', 'Kim', 'Muller', 'Silva', 'Haddad', 'Johansson', 'Kowalski', 'Moreau', 'Reddy', 'Lee', 'Novak', 'Hassan', 'Wong', 'Larsen', 'Ito', 'Fernandes', 'Lim', 'Brennan'];

class Names {
  private men = 0;
  private women = 0;
  constructor(private readonly offset: number) {}

  private pick(list: readonly string[], i: number): { first: string; last: string } {
    const lap = Math.floor(i / list.length);
    return { first: list[(i + this.offset) % list.length], last: LAST[(i * 7 + this.offset * 3 + lap * 5) % LAST.length] };
  }

  next(gender: 'men' | 'women'): { first: string; last: string } {
    if (gender === 'men') return this.pick(MEN, this.men++);
    return this.pick(WOMEN, this.women++);
  }
}

/** One name sequence per club across its tournaments, so a club never seeds two different people with one name. */
const clubNames = new Map<string, Names>();
const namesOf = (club: ClubPlan): Names => {
  const existing = clubNames.get(club.key) ?? new Names(club.nameOffset);
  clubNames.set(club.key, existing);
  return existing;
};

const genderOf = (c: CategoryPlan, member: number): 'men' | 'women' => (c.gender === 'mixed' ? (member === 0 ? 'men' : 'women') : c.gender);

/** A tournament with its courts, categories, players and approved registrations. */
const createTournament = async (creator: User, club: ClubPlan, orgId: string, plan: TournamentPlan, tag: string): Promise<{ t: Tournament; categoryIds: string[]; courtIds: string[] }> => {
  const start = new Date();
  start.setUTCHours(14, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() + plan.startOffsetDays);
  const created = expectOk<{ id: string }>(
    `create ${plan.name}`,
    await request('POST', '/v1/tournaments', creator.token, {
      name: plan.name,
      description: `${club.name} demo tournament (scripts/seed/demo-api.ts).`,
      sport: 'badminton',
      format: plan.categories[0]?.format ?? 'single_elimination',
      startDate: start.toISOString(),
      endDate: new Date(start.getTime() + 9 * 3_600_000).toISOString(),
      location: club.venue,
      timezone: club.timezone,
      maxParticipants: 128,
      orgId,
      settings: { minRestTimeMinutes: 0, matchDurationMinutes: 30, allowSelfRegistration: plan.stage === 'REG_OPEN', requireApproval: false, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 },
    }, idem()),
  );
  const t = new Tournament(created.id, creator.token);
  const courtIds: string[] = [];
  for (let i = 0; i < plan.courts; i += 1) courtIds.push((await t.send<{ id: string }>('POST', '/courts', { name: `Court ${i + 1}`, number: i + 1 })).id);
  if (plan.stage === 'DRAFT') return { t, categoryIds: [], courtIds };
  await t.transition('REG_OPEN');

  const names = namesOf(club);
  const categoryIds: string[] = [];
  for (const [ci, c] of plan.categories.entries()) {
    const format = c.format ?? 'single_elimination';
    const category = await t.send<{ id: string }>('POST', '/categories', {
      name: c.name,
      type: c.type,
      gender: c.gender,
      ageGroup: 'open',
      format,
      seedingEnabled: true,
      maxParticipants: 32,
      ...(format === 'pool_to_elimination' ? { teamsPerPool: c.teamsPerPool ?? 4, poolQualifiersPerGroup: 2 } : {}),
    });
    categoryIds.push(category.id);
    for (let e = 0; e < c.entries; e += 1) {
      const people = Array.from({ length: c.type === 'singles' ? 1 : 2 }, (_, m) => names.next(genderOf(c, m)));
      const playerIds: string[] = [];
      for (const [p, person] of people.entries()) {
        const player = await t.send<{ id: string }>('POST', '/players', {
          firstName: person.first,
          lastName: person.last,
          email: `${person.first}.${person.last}.${tag}${ci}${e}${p}@example.com`.toLowerCase(),
          phone: `555-0${String(100 + ci * 30 + e * 2 + p).slice(-3)}`,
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

const checkInAll = async (t: Tournament, categoryId: string, leaveOut = 0): Promise<void> => {
  await t.send('PUT', `/categories/${categoryId}/check-in-window`, { open: true }, [200]);
  const regs = expectOk<{ items: { id: string }[] }>('list registrations', await request('GET', `/v1/tournaments/${t.id}/registrations?limit=100&categoryId=${categoryId}`, t.token), [200]);
  for (const r of regs.items.slice(0, regs.items.length - leaveOut)) await t.send('PUT', `/registrations/${r.id}/check-in`, {}, [200, 201, 409]);
};

/** Closes registration, generates every category's bracket, locks and goes LIVE. */
const goLive = async (t: Tournament, categoryIds: readonly string[]): Promise<void> => {
  await t.transition('REG_CLOSED');
  await t.transition('SEEDING');
  for (const id of categoryIds) await t.send('POST', `/categories/${id}/bracket`, {}, [200, 201]);
  await t.transition('BRACKET_GENERATED');
  await t.transition('BRACKET_LOCKED');
  await t.transition('LIVE');
};

/** Plausible best-of-three scores (21 points, win by 2, cap 30); the higher seed (participant 1) usually wins. */
const GAME_SETS: Array<Array<[number, number]>> = [
  [[21, 17], [21, 15]],
  [[19, 21], [21, 18], [21, 16]],
  [[21, 12], [23, 21]],
  [[21, 19], [17, 21], [22, 20]],
  [[15, 21], [21, 14], [18, 21]],
  [[21, 9], [21, 13]],
  [[30, 29], [21, 18]],
];

let scoreTurn = 0;
/** Score writes are limited per credential, so the club's scorers take turns. */
const finish = async (scorers: readonly Tournament[], match: ApiMatch): Promise<void> => {
  const games = GAME_SETS[(match.round * 3 + match.matchNumber + scoreTurn) % GAME_SETS.length];
  scoreTurn += 1;
  await scorers[scoreTurn % scorers.length].command(match.id, 'PUT', '/scores', {
    scores: games.map(([score1, score2], i) => ({ gameNumber: i + 1, score1, score2 })),
    complete: true,
  });
};

const IN_PROGRESS_SCORES = [
  [{ gameNumber: 1, score1: 21, score2: 18 }, { gameNumber: 2, score1: 11, score2: 9 }],
  [{ gameNumber: 1, score1: 16, score2: 21 }, { gameNumber: 2, score1: 7, score2: 4 }],
  [{ gameNumber: 1, score1: 14, score2: 12 }],
];

const playable = (m: ApiMatch): boolean => Boolean(m.participant1Id && m.participant2Id) && !['completed', 'walkover', 'cancelled', 'in_progress'].includes(m.status);
const byOrder = (a: ApiMatch, b: ApiMatch): number => a.round - b.round || a.matchNumber - b.matchNumber;

/** Plays every match of the category to the end; pool categories go on to a knockout of the top two per pool. */
const playAll = async (t: Tournament, scorers: readonly Tournament[], categoryId: string, format: Format): Promise<void> => {
  const drain = async (): Promise<void> => {
    for (let pass = 0; pass < 12; pass += 1) {
      const open = (await t.matches(categoryId)).filter(playable).sort(byOrder);
      if (open.length === 0) return;
      for (const m of open) await finish(scorers, m);
    }
  };
  await drain();
  if (format === 'pool_to_elimination') {
    // Seeded pools can end level on every tie-break; settle each tie by lot, as an organizer would (#286).
    const preview = expectOk<{ ties?: { poolId: string; places: number; registrationIds: string[] }[] }>(
      'preview pool cut',
      await request('GET', `/v1/tournaments/${t.id}/categories/${categoryId}/pool-cut?mode=top_n_per_pool&count=2`, t.token),
      [200],
    );
    const tieResolutions = (preview.ties ?? []).map((tie) => ({ poolId: tie.poolId, advancingRegistrationIds: tie.registrationIds.slice(0, tie.places), method: 'lots' as const }));
    await t.send('POST', `/categories/${categoryId}/elimination`, { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2, eliminationFormat: 'single_elimination', ...(tieResolutions.length > 0 ? { tieResolutions } : {}) }, [200, 201]);
    await drain();
  }
};

let courtCursor = 0;
/** Plays `completed` matches, then puts `inProgress` matches on court mid-game. */
const playPartly = async (t: Tournament, scorers: readonly Tournament[], categoryId: string, courtIds: readonly string[], live: { completed: number; inProgress: number }): Promise<void> => {
  let done = 0;
  for (let pass = 0; pass < 12 && done < live.completed; pass += 1) {
    const open = (await t.matches(categoryId)).filter(playable).sort(byOrder);
    if (open.length === 0) break;
    for (const m of open.slice(0, live.completed - done)) {
      await finish(scorers, m);
      done += 1;
    }
  }
  const next = (await t.matches(categoryId)).filter(playable).sort(byOrder).slice(0, live.inProgress);
  for (const [i, m] of next.entries()) {
    const courtId = courtIds[courtCursor % courtIds.length];
    courtCursor += 1;
    await t.command(m.id, 'PUT', '/court-assignment', { courtId, force: true, overrideReason: 'Demo seed' });
    await t.command(m.id, 'POST', '/start', {});
    await t.command(m.id, 'PUT', '/scores', { scores: IN_PROGRESS_SCORES[i % IN_PROGRESS_SCORES.length], complete: false });
  }
};

interface ApiCourt {
  readonly id: string;
  readonly status: string;
  readonly currentMatchId?: string | null;
  readonly onDeckMatchId?: string | null;
}

/** Every match of the tournament, all pages: the same read the demo checks (TC-02) use. */
const allMatches = async (t: Tournament): Promise<ApiMatch[]> => {
  const out: ApiMatch[] = [];
  let cursor: string | undefined;
  do {
    const page = expectOk<{ items: ApiMatch[]; nextCursor?: string | null }>('list matches', await request('GET', `/v1/tournaments/${t.id}/matches?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, t.token), [200]);
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
};

/**
 * Re-seed of an existing LIVE tournament: testers may have finished the matches that were on court.
 * Works with the floor (a court is busy while it holds a called, on-court or playing match):
 *   'kept'       a match is already in progress
 *   'topped-up'  started the match a court already holds, or put the next playable match on a free court
 *   'exhausted'  nothing is left to play (the caller archives and rebuilds the tournament)
 *   'stuck'      playable matches exist but no court can take one (warn, change nothing)
 */
const keepMatchInPlay = async (t: Tournament): Promise<'kept' | 'topped-up' | 'exhausted' | 'stuck'> => {
  const matches = await allMatches(t);
  if (matches.some((m) => m.status === 'in_progress')) return 'kept';
  const byId = new Map(matches.map((m) => [m.id, m]));
  const courts = expectOk<{ items: ApiCourt[] }>('list courts', await request('GET', `/v1/tournaments/${t.id}/courts?limit=100`, t.token), [200]).items;
  const startIt = async (matchId: string, courtId: string): Promise<void> => {
    await t.command(matchId, 'POST', '/start', { courtId, force: true, overrideReason: 'Demo seed' });
    await t.command(matchId, 'PUT', '/scores', { scores: IN_PROGRESS_SCORES[0], complete: false });
  };
  // 1. A court already holds a match that is not finished: start it where it stands.
  const held = courts.find((c) => c.currentMatchId && byId.get(c.currentMatchId) && playable(byId.get(c.currentMatchId) as ApiMatch));
  if (held?.currentMatchId) {
    await startIt(held.currentMatchId, held.id);
    return 'topped-up';
  }
  // 2. A match called to a court (on deck) whose court is empty: walk it on and start.
  const deck = courts.find((c) => !c.currentMatchId && c.onDeckMatchId && byId.get(c.onDeckMatchId) && playable(byId.get(c.onDeckMatchId) as ApiMatch));
  if (deck?.onDeckMatchId) {
    await startIt(deck.onDeckMatchId, deck.id);
    return 'topped-up';
  }
  // 3. The next playable match onto a free court.
  const next = matches.filter(playable).sort(byOrder)[0];
  if (!next) return 'exhausted';
  const free = courts.find((c) => c.status === 'available' && !c.currentMatchId && !c.onDeckMatchId);
  if (!free) return 'stuck';
  await startIt(next.id, free.id);
  return 'topped-up';
};

// ------------------------------------------------------------------ the three clubs

const CLUBS: readonly ClubPlan[] = [
  {
    key: 'lakeside',
    name: 'Lakeside Badminton Club',
    slug: 'lakeside-badminton',
    venue: 'Lakeside Sports Centre',
    timezone: 'America/Chicago',
    creator: 'admin',
    nameOffset: 0,
    tournaments: [
      { name: 'Lakeside Spring Open 2026', stage: 'COMPLETED', startOffsetDays: -60, courts: 4, categories: [{ name: "Men's Singles", type: 'singles', gender: 'men', entries: 8 }] },
      { name: 'Lakeside Autumn Classic 2026', stage: 'LIVE', startOffsetDays: 0, courts: 4, categories: [{ name: "Men's Doubles", type: 'doubles', gender: 'men', entries: 8, live: { completed: 3, inProgress: 1 } }] },
      {
        name: 'Lakeside Winter Cup 2027',
        stage: 'REG_OPEN',
        startOffsetDays: 45,
        courts: 6,
        categories: [
          { name: "Women's Singles", type: 'singles', gender: 'women', entries: 6 },
          { name: 'Mixed Doubles', type: 'doubles', gender: 'mixed', entries: 5 },
        ],
      },
    ],
  },
  {
    key: 'riverside',
    name: 'Riverside Shuttlers Academy',
    slug: 'riverside-shuttlers',
    venue: 'Riverside Community Arena',
    timezone: 'America/New_York',
    creator: 'owner',
    nameOffset: 7,
    tournaments: [
      {
        name: 'Riverside Junior Open 2026',
        stage: 'COMPLETED',
        startOffsetDays: -30,
        courts: 4,
        categories: [
          { name: "Women's Singles", type: 'singles', gender: 'women', entries: 8 },
          { name: "Women's Doubles", type: 'doubles', gender: 'women', entries: 4 },
        ],
      },
      {
        name: 'Riverside City Championships 2026',
        stage: 'LIVE',
        startOffsetDays: 0,
        courts: 6,
        categories: [
          { name: "Men's Singles", type: 'singles', gender: 'men', entries: 12, format: 'pool_to_elimination', teamsPerPool: 4, live: { completed: 12, inProgress: 2 } },
          { name: 'Mixed Doubles', type: 'doubles', gender: 'mixed', entries: 8, live: { completed: 2, inProgress: 1 } },
        ],
      },
      {
        name: 'Riverside New Year Smash 2027',
        stage: 'REG_OPEN',
        startOffsetDays: 35,
        courts: 6,
        categories: [
          { name: "Women's Singles", type: 'singles', gender: 'women', entries: 5 },
          { name: "Men's Doubles", type: 'doubles', gender: 'men', entries: 4 },
        ],
      },
    ],
  },
  {
    key: 'summit',
    name: 'Summit Smash Badminton Club',
    slug: 'summit-smash',
    venue: 'Summit Hall, Courts A-H',
    timezone: 'America/Denver',
    creator: 'owner',
    nameOffset: 13,
    tournaments: [
      {
        name: 'Summit Masters 2026',
        stage: 'COMPLETED',
        startOffsetDays: -14,
        courts: 4,
        categories: [{ name: "Men's Doubles", type: 'doubles', gender: 'men', entries: 8, format: 'pool_to_elimination', teamsPerPool: 4 }],
      },
      {
        name: 'Summit Grand Prix 2026',
        stage: 'LIVE',
        startOffsetDays: 0,
        courts: 8,
        categories: [
          { name: "Men's Singles", type: 'singles', gender: 'men', entries: 8, live: { completed: 4, inProgress: 1 } },
          { name: "Women's Singles", type: 'singles', gender: 'women', entries: 8, live: { completed: 5, inProgress: 1 } },
          { name: "Men's Doubles", type: 'doubles', gender: 'men', entries: 8, live: { completed: 2, inProgress: 1 } },
          { name: "Women's Doubles", type: 'doubles', gender: 'women', entries: 4, live: { completed: 1, inProgress: 0 } },
          { name: 'Mixed Doubles', type: 'doubles', gender: 'mixed', entries: 8, format: 'round_robin', live: { completed: 6, inProgress: 1 } },
        ],
      },
      { name: 'Summit Winter League 2027', stage: 'DRAFT', startOffsetDays: 60, courts: 8, categories: [] },
    ],
  },
];

// ------------------------------------------------------------------ main

const ensureOrg = async (admin: User, club: ClubPlan): Promise<string> => {
  const created = await request('POST', '/v1/orgs', admin.token, { name: club.name, slug: club.slug }, idem());
  if (created.status === 200 || created.status === 201) return (created.body as { id: string }).id;
  const orgs = expectOk<{ items: { id: string; slug: string }[] }>('list orgs', await request('GET', '/v1/orgs?limit=100', admin.token), [200]);
  const found = orgs.items.find((o) => o.slug === club.slug);
  if (!found) throw new Error(`create org ${club.slug}: HTTP ${created.status} ${JSON.stringify(created.body)}`);
  return found.id;
};

/** A 409 means the membership already exists; anything else outside 2xx is a real failure. */
const addMember = async (label: string, path: string, token: string, userId: string, role: string): Promise<void> => {
  const res = await request('POST', path, token, { userId, role }, idem());
  if (res.status !== 409) expectOk(label, res);
};

interface SeedSummary {
  clubs: Array<{ key: string; name: string; slug: string; orgId: string; tournaments: Array<{ name: string; id: string; stage: Stage; slug?: string }> }>;
}

const main = async (): Promise<void> => {
  console.log(`Seeding multi-club demo data at ${API} (pace ${PACE_MS} ms)`);
  const tokens = await loadTokens();
  const users = new Map<string, User>();
  for (const account of ACCOUNTS) {
    const token = tokens.get(account.key);
    if (!token) {
      console.warn(`  no token for ${account.key}: skipped`);
      continue;
    }
    users.set(account.key, { account, token, userId: await ensureProfile(token, account.displayName) });
  }
  const admin = users.get('admin');
  if (!admin) throw new Error('The admin account is required.');
  const clubUser = (club: string, role: Account['role']): User[] => [...users.values()].filter((u) => u.account.club === club && u.account.role === role);

  const summary: SeedSummary = { clubs: [] };
  let publishing = true;
  const secrets: Record<string, string> = {};

  for (const club of CLUBS) {
    console.log(`${club.name}`);
    const orgId = await ensureOrg(admin, club);
    const owners = clubUser(club.key, 'org-admin');
    const organizers = clubUser(club.key, 'org-organizer');
    const scorekeepers = clubUser(club.key, 'scorekeeper');
    const checkins = clubUser(club.key, 'checkin');
    for (const u of owners) await addMember(`org admin ${u.account.email}`, `/v1/orgs/${orgId}/members`, admin.token, u.userId, 'admin');
    for (const u of organizers) await addMember(`org organizer ${u.account.email}`, `/v1/orgs/${orgId}/members`, admin.token, u.userId, 'organizer');
    for (const u of [...owners, ...organizers, ...scorekeepers, ...checkins]) await request('PATCH', '/v1/me', u.token, { activeOrgId: orgId });

    const creator = club.creator === 'owner' && owners[0] ? owners[0] : admin;
    const listed = expectOk<{ items: { id: string; name: string; slug?: string; state?: string }[] }>('list tournaments', await request('GET', `/v1/tournaments?limit=100&orgId=${orgId}`, admin.token), [200]).items;
    const clubSummary: SeedSummary['clubs'][number] = { key: club.key, name: club.name, slug: club.slug, orgId, tournaments: [] };

    for (const [ti, plan] of club.tournaments.entries()) {
      let t: Tournament;
      // Prefer a same-named tournament in the planned state (testers may have made copies).
      let existing = listed.find((x) => x.name === plan.name && x.state === plan.stage) ?? listed.find((x) => x.name === plan.name);
      if (existing && plan.stage === 'LIVE') {
        const live = new Tournament(existing.id, creator.token);
        const state = await keepMatchInPlay(live);
        if (state === 'exhausted') {
          // Every match was played: complete and archive it, so the block below rebuilds a fresh live tournament.
          await live.transition('COMPLETED');
          expectOk('archive played-out live tournament', await request('DELETE', `/v1/tournaments/${live.id}`, creator.token, undefined, idem()), [200, 204]);
          console.log(`  ${plan.name}: played out, archived and rebuilt`);
          existing = undefined;
        } else if (state === 'topped-up') {
          console.log(`  ${plan.name}: a match put back in play`);
        } else if (state === 'stuck') {
          console.warn(`  ${plan.name}: no match in play and no free court; left as is`);
        }
      }
      if (existing) {
        t = new Tournament(existing.id, creator.token);
        console.log(`  ${plan.name}: exists, data kept`);
      } else {
        const tag = `${club.key.slice(0, 2)}${ti}`;
        const built = await createTournament(creator, club, orgId, plan, tag);
        t = built.t;
        // Staff first, so the volunteers can score below.
        for (const u of organizers) await addMember(`organizer ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'organizer');
        if (plan.stage === 'LIVE') {
          for (const u of scorekeepers) await addMember(`scorekeeper ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'scorekeeper');
          for (const u of checkins) await addMember(`checkin ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'checkin');
        }
        const scorers = [t, ...organizers.map((u) => t.as(u)), ...(plan.stage === 'LIVE' ? scorekeepers.map((u) => t.as(u)) : [])];
        if (plan.stage === 'COMPLETED') {
          for (const id of built.categoryIds) await checkInAll(t, id);
          await goLive(t, built.categoryIds);
          for (const [ci, id] of built.categoryIds.entries()) await playAll(t, scorers, id, plan.categories[ci].format ?? 'single_elimination');
          await t.transition('COMPLETED');
        } else if (plan.stage === 'LIVE') {
          for (const id of built.categoryIds) await checkInAll(t, id);
          await goLive(t, built.categoryIds);
          for (const [ci, id] of built.categoryIds.entries()) {
            await playPartly(t, scorers, id, built.courtIds, plan.categories[ci].live ?? { completed: 2, inProgress: 1 });
          }
        } else if (plan.stage === 'REG_OPEN') {
          // Half the entries already checked in, so the check-in volunteer has real work and real history.
          for (const id of built.categoryIds) await checkInAll(t, id, 3);
        }
        console.log(`  ${plan.name}: ${plan.stage.toLowerCase()}`);
      }
      // Volunteer memberships are re-applied on every run (also to tournaments seeded before these accounts existed).
      if (plan.stage === 'LIVE') {
        for (const u of organizers) await addMember(`organizer ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'organizer');
        for (const u of scorekeepers) await addMember(`scorekeeper ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'scorekeeper');
        for (const u of checkins) await addMember(`checkin ${u.account.email}`, `/v1/tournaments/${t.id}/members`, creator.token, u.userId, 'checkin');
        // Volunteer PIN access (kiosk-style scoring without an account). Needs the PIN pepper secret; warn if missing.
        for (const role of ['scorekeeper', 'checkin'] as const) {
          const pin = String(100000 + Math.floor(Math.random() * 900000));
          const res = await request('PUT', `/v1/tournaments/${t.id}/volunteer-access/${role}`, creator.token, { enabled: true, pin, generate: false }, idem());
          if (res.status === 200) secrets[`${club.key}-${role}-pin`] = pin;
          else console.warn(`  volunteer ${role} PIN not set: HTTP ${res.status}`);
        }
      }
      // The public page (/t/:slug) shows "Not published yet" until the organizer publishes a snapshot.
      // A deployment without the publishing path answers 503 PUBLISHING_UNAVAILABLE: warn once and keep seeding.
      if (plan.stage !== 'DRAFT' && publishing) {
        const published = await request('POST', `/v1/tournaments/${t.id}/public-snapshot`, creator.token, undefined, idem());
        if (published.status === 503 && (published.body as { code?: string } | undefined)?.code === 'PUBLISHING_UNAVAILABLE') {
          publishing = false;
          console.warn('  public snapshots are not available in this deployment: /t/:slug pages will show "Not published yet"');
        } else {
          expectOk('publish public snapshot', published);
        }
      }
      const detail = expectOk<{ slug?: string }>('read tournament', await request('GET', `/v1/tournaments/${t.id}`, admin.token), [200]);
      clubSummary.tournaments.push({ name: plan.name, id: t.id, stage: plan.stage, slug: detail.slug });
    }
    summary.clubs.push(clubSummary);
  }

  if (process.env.DEMO_SECRETS_OUT) writeFileSync(process.env.DEMO_SECRETS_OUT, JSON.stringify(secrets), { mode: 0o600 });
  if (process.env.DEMO_SUMMARY_OUT) writeFileSync(process.env.DEMO_SUMMARY_OUT, `${JSON.stringify(summary, null, 2)}\n`);
  for (const c of summary.clubs) for (const t of c.tournaments) console.log(`  ${c.slug.padEnd(20)} ${t.stage.padEnd(9)} /t/${t.slug ?? '?'}  ${t.name}`);
  console.log('Demo data ready.');
};

main().catch((err: unknown) => {
  console.error('Error seeding demo data:', err);
  process.exitCode = 1;
});
