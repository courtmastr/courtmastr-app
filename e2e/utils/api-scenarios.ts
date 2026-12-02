import { expect } from '@playwright/test';

// Deterministic E2E scenarios on the local API stack (E8 part 2). Everything is created through the API as the
// dev personas (POST /__dev/token), exactly like a client: tournaments, courts, players, registrations, brackets,
// court assignments and scores. Replaces the Firestore writes of workflow-scenarios.ts for the scoring specs.

const API = (process.env.API_URL ?? 'http://127.0.0.1:3010').replace(/\/$/, '');

export type Persona = 'admin' | 'organizer' | 'scorekeeper' | 'checkin';

const PERSONA_EMAIL: Record<Persona, string> = {
  admin: 'admin@courtmastr.com',
  organizer: 'organizer@courtmastr.com',
  scorekeeper: 'scorekeeper@courtmastr.com',
  checkin: 'checkin@courtmastr.com',
};

interface Result {
  readonly status: number;
  readonly body: unknown;
}

export type ApiMatch = {
  id: string;
  status: string;
  courtId?: string | null;
  winnerId?: string | null;
  participant1Id?: string | null;
  participant2Id?: string | null;
  scores: Array<{ gameNumber: number; score1: number; score2: number; isComplete: boolean }>;
  version: number;
  lastSeq?: number;
  round: number;
  matchNumber: number;
  categoryId: string;
  groupId?: string | null;
  stageId?: string | null;
  levelId?: string | null;
};

/**
 * One HTTP call. A 429 (the API's per-credential limits, e.g. 60 score writes a minute) is retried until the API
 * accepts the call: the wait is the condition "not rate limited", polled with backoff, not a fixed wait (TO-08).
 */
export const request = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> => {
  const send = (): Promise<Response> =>
    fetch(`${API}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await send();
  if (res.status === 429) {
    await expect(async () => {
      res = await send();
      expect(res.status, `${method} ${path} is still rate limited`).not.toBe(429);
    }).toPass({ intervals: [1_000, 2_000, 5_000], timeout: 120_000 });
  }
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // keep the raw text for the error message
  }
  return { status: res.status, body: parsed };
};

export const expectOk = <T>(label: string, result: Result, ok: readonly number[] = [200, 201]): T => {
  if (!ok.includes(result.status)) throw new Error(`${label}: HTTP ${result.status} ${JSON.stringify(result.body)}`);
  return result.body as T;
};

export const idem = (): Record<string, string> => ({ 'idempotency-key': crypto.randomUUID() });

const personaSubject = (email: string): string =>
  `dev-${email.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);

const tokens = new Map<Persona, string>();

export const tokenFor = async (persona: Persona): Promise<string> => {
  const held = tokens.get(persona);
  if (held) return held;
  const email = PERSONA_EMAIL[persona];
  const issued = expectOk<{ accessToken: string }>(
    `token ${persona}`,
    await request('POST', '/__dev/token', undefined, { sub: personaSubject(email), email, groups: persona === 'admin' ? ['admin'] : [] }),
    [200],
  );
  tokens.set(persona, issued.accessToken);
  return issued.accessToken;
};

export const userIdOf = async (persona: Persona): Promise<string> => {
  const me = expectOk<{ user: { id: string } }>(`me ${persona}`, await request('GET', '/v1/me', await tokenFor(persona)), [200]);
  return me.user.id;
};

const demoOrgId = async (admin: string): Promise<string | undefined> => {
  const orgs = expectOk<{ items: { id: string; slug: string }[] }>('list orgs', await request('GET', '/v1/orgs?limit=100', admin), [200]);
  return orgs.items.find((o) => o.slug === 'demo-club')?.id;
};

/** A thin authenticated client for one tournament. */
export class TournamentClient {
  constructor(
    readonly tournamentId: string,
    private readonly token: string,
  ) {}

  private get base(): string {
    return `/v1/tournaments/${this.tournamentId}`;
  }

  async get<T>(path: string, label = `GET ${path}`): Promise<T> {
    return expectOk<T>(label, await request('GET', `${this.base}${path}`, this.token), [200]);
  }

  async send<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, ok: readonly number[] = [200, 201]): Promise<T> {
    return expectOk<T>(`${method} ${path}`, await request(method, `${this.base}${path}`, this.token, body, { ...idem(), ...extraHeaders }), ok);
  }

  async match(matchId: string): Promise<ApiMatch> {
    return this.get<ApiMatch>(`/matches/${matchId}`);
  }

  async matches(categoryId?: string): Promise<ApiMatch[]> {
    const page = await this.get<{ items: ApiMatch[] }>(`/matches?limit=100${categoryId ? `&categoryId=${categoryId}` : ''}`);
    return page.items;
  }

  /** An If-Match command on a match, with the version read just before. */
  async command<T>(method: string, matchId: string, suffix: string, body?: unknown): Promise<T> {
    const { version } = await this.match(matchId);
    return this.send<T>(method, `/matches/${matchId}${suffix}`, body, { 'if-match': `"${version}"` });
  }

  async transition(to: string): Promise<void> {
    await this.send('POST', '/state-transitions', { to, unlock: false }, {}, [200, 409]);
  }
}

export interface TeamSeed {
  /** One name for a singles entry, two for a doubles team. */
  readonly first: string[];
  readonly last: string[];
}

export interface CreatedTournament {
  readonly client: TournamentClient;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly courtIds: string[];
  readonly registrationIds: string[];
  readonly teamNames: string[];
  /** Player ids per registration (one for singles, two for doubles). */
  readonly playerIds: string[][];
}

export interface CreateTournamentOptions {
  readonly label: string;
  readonly format?: 'single_elimination' | 'pool_to_elimination' | 'round_robin';
  readonly teams: readonly TeamSeed[];
  readonly courts?: number;
  readonly gamesPerMatch?: number;
  readonly checkIn?: boolean;
  readonly type?: 'singles' | 'doubles';
  readonly autoAssign?: boolean;
  readonly pointsToWin?: number;
  /** An exact tournament name (default: the label and a timestamp). */
  readonly name?: string;
  /** The owning org (default: demo-club). */
  readonly orgId?: string;
  /** Player email prefix, so a scenario can find its players again (default: names, a stamp and the index). */
  readonly emailPrefix?: string;
  /** Lets signed-in players register themselves (default: off). */
  readonly selfRegistration?: boolean;
}

/**
 * A live tournament with one doubles category, its courts, the given teams (approved, optionally checked in) and the
 * scorekeeper as a member. The bracket is not generated yet.
 */
export const createTournament = async (options: CreateTournamentOptions): Promise<CreatedTournament> => {
  const admin = await tokenFor('admin');
  const orgId = options.orgId ?? (await demoOrgId(admin));
  const start = new Date();
  start.setUTCMinutes(0, 0, 0);
  const created = expectOk<{ id: string }>(
    'create tournament',
    await request(
      'POST',
      '/v1/tournaments',
      admin,
      {
        name: options.name ?? `${options.label} ${Date.now()}`,
        description: 'Deterministic E2E scenario on the API stack',
        sport: 'badminton',
        format: options.format ?? 'single_elimination',
        startDate: start.toISOString(),
        endDate: new Date(start.getTime() + 10 * 3_600_000).toISOString(),
        location: 'E2E Hall',
        maxParticipants: 64,
        ...(orgId ? { orgId } : {}),
        settings: {
          minRestTimeMinutes: 0,
          matchDurationMinutes: 20,
          allowSelfRegistration: options.selfRegistration ?? false,
          requireApproval: false,
          gamesPerMatch: options.gamesPerMatch ?? 1,
          ...(options.autoAssign ? { autoAssignEnabled: true, autoAssignDueWindowMinutes: 10 } : {}),
          pointsToWin: options.pointsToWin ?? 21,
          mustWinBy: options.pointsToWin ? 1 : 2,
          maxPoints: options.pointsToWin ?? 30,
        },
      },
      idem(),
    ),
  );
  const client = new TournamentClient(created.id, admin);
  await client.transition('REG_OPEN');
  for (const persona of ['scorekeeper', 'organizer'] as const) {
    await client.send('POST', '/members', { userId: await userIdOf(persona), role: persona }, {}, [200, 201, 409]);
  }

  const courtIds: string[] = [];
  for (let i = 0; i < (options.courts ?? 1); i += 1) {
    const court = await client.send<{ id: string }>('POST', '/courts', { name: `Court ${i + 1}`, number: i + 1 });
    courtIds.push(court.id);
  }
  const singles = options.type === 'singles';
  const category = await client.send<{ id: string }>('POST', '/categories', {
    name: `${options.label} ${singles ? 'Singles' : 'Doubles'}`,
    type: singles ? 'singles' : 'doubles',
    gender: 'men',
    ageGroup: 'open',
    format: options.format ?? 'single_elimination',
    seedingEnabled: true,
    maxParticipants: 64,
  });

  const stamp = Date.now().toString(36);
  const registrationIds: string[] = [];
  const teamNames: string[] = [];
  const playerIds: string[][] = [];
  for (const [index, team] of options.teams.entries()) {
    const players: string[] = [];
    for (let p = 0; p < (singles ? 1 : 2); p += 1) {
      const player = await client.send<{ id: string }>('POST', '/players', {
        firstName: team.first[p],
        lastName: team.last[p],
        email: (options.emailPrefix
          ? `${options.emailPrefix}.${stamp}.${index}.${p + 1}@e2e.local`
          : `${team.first[p]}.${team.last[p]}.${stamp}.${index}@e2e.local`).toLowerCase(),
        phone: `555-${String(1000 + index * 2 + p).slice(-4)}`,
        skillLevel: 5,
      });
      players.push(player.id);
    }
    const teamName = singles ? `${team.first[0]} ${team.last[0]}` : `${team.first[0]} ${team.last[0]} / ${team.first[1]} ${team.last[1]}`;
    const registration = await client.send<{ id: string }>('POST', '/registrations', singles
      ? { categoryId: category.id, participantType: 'player', playerId: players[0], seed: index + 1, status: 'approved' }
      : {
        categoryId: category.id,
        participantType: 'team',
        playerId: players[0],
        partnerPlayerId: players[1],
        teamName,
        seed: index + 1,
        status: 'approved',
      });
    registrationIds.push(registration.id);
    teamNames.push(teamName);
    playerIds.push(players);
  }

  await client.send('PUT', `/categories/${category.id}/check-in-window`, { open: true }, {}, [200]);
  if (options.checkIn !== false) {
    for (const registrationId of registrationIds) {
      await client.send('PUT', `/registrations/${registrationId}/check-in`, {}, {}, [200, 201, 409]);
    }
  }

  return { client, tournamentId: created.id, categoryId: category.id, courtIds, registrationIds, teamNames, playerIds };
};

/** Generates the category's bracket and moves the tournament to LIVE. */
export const generateBracket = async (t: CreatedTournament, body: Record<string, unknown> = {}): Promise<ApiMatch[]> => {
  await t.client.transition('REG_CLOSED');
  await t.client.send('POST', `/categories/${t.categoryId}/bracket`, body, {}, [200, 201]);
  await t.client.transition('BRACKET_GENERATED');
  await t.client.transition('LIVE');
  return t.client.matches(t.categoryId);
};

export interface ScoringScenario {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly matchId: string;
  readonly courtId: string;
  readonly courtName: string;
  readonly participantOneTeamName: string;
  readonly participantTwoTeamName: string;
  readonly participantOneRegistrationId: string;
  readonly status: 'ready' | 'in_progress' | 'completed';
}

/**
 * One two-team match on Court 1: `ready` (assigned to the court), `in_progress` (started, no points), or
 * `completed` 21-15 for the first team.
 */
export const seedScoringScenario = async (status: 'ready' | 'in_progress' | 'completed' = 'ready'): Promise<ScoringScenario> => {
  const t = await createTournament({
    label: `Workflow Scoring ${status}`,
    teams: [
      { first: ['Scoring', 'Placeholder'], last: ['Home', 'One'] },
      { first: ['Scoring', 'Placeholder'], last: ['Away', 'Two'] },
    ],
  });
  const [match] = await generateBracket(t);
  if (!match) throw new Error('bracket produced no match');
  await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[0], force: true, overrideReason: 'E2E fixture setup' });
  if (status !== 'ready') await t.client.command('POST', match.id, '/start', {});
  if (status === 'completed') {
    const home = match.participant1Id === t.registrationIds[0] ? 'participant1' : 'participant2';
    await t.client.command('PUT', match.id, '/scores', {
      scores: [{ gameNumber: 1, score1: home === 'participant1' ? 21 : 15, score2: home === 'participant1' ? 15 : 21 }],
      complete: true,
    });
  }
  const final = await t.client.match(match.id);
  const p1 = final.participant1Id === t.registrationIds[0] ? 0 : 1;
  return {
    tournamentId: t.tournamentId,
    categoryId: t.categoryId,
    matchId: match.id,
    courtId: t.courtIds[0],
    courtName: 'Court 1',
    participantOneTeamName: t.teamNames[p1],
    participantTwoTeamName: t.teamNames[1 - p1],
    participantOneRegistrationId: t.registrationIds[p1],
    status,
  };
};

/** Reads a match as the admin (the API's view, not the SPA's). */
export const readMatch = async (tournamentId: string, matchId: string): Promise<ApiMatch> =>
  new TournamentClient(tournamentId, await tokenFor('admin')).match(matchId);

let scorerTurn = 0;

/**
 * Enters final scores for a match (games as [score1, score2] pairs). Score writes are limited per credential, so
 * bulk seeding alternates between the admin and the organizer.
 */
export const finishMatch = async (t: { client: TournamentClient }, matchId: string, games: Array<[number, number]>): Promise<void> => {
  scorerTurn += 1;
  const client = new TournamentClient(t.client.tournamentId, await tokenFor(scorerTurn % 2 === 0 ? 'admin' : 'organizer'));
  // Manual score entry completes a match that has not started; no start command needed.
  await client.command('PUT', matchId, '/scores', {
    scores: games.map(([score1, score2], index) => ({ gameNumber: index + 1, score1, score2 })),
    complete: true,
  });
};

export interface PoolCutScenario {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly totalPlayers: number;
  readonly defaultAdvancingCount: number;
  /** Registration id by first name (Alice, Ben, ...). */
  readonly registrationByName: Record<string, string>;
}

const POOL_NAMES = [
  ['Alice', 'Ben', 'Carlos', 'David'],
  ['Eva', 'Frank', 'Greg', 'Henry'],
  ['Ivan', 'Julia', 'Kevin', 'Lily'],
];

/**
 * Scores by (winner rank, loser rank) inside a pool, per pool. Rank 0 wins all three, rank 3 none; the 3-game wins
 * in pools 2 and 3 set the global order Alice, Eva, Ivan, Ben, Frank, Julia, Kevin, Carlos (as the Firebase seed did).
 */
const POOL_SCORES: Array<Record<string, Array<[number, number]>>> = [
  { '0-1': [[21, 18], [21, 16]], '0-2': [[21, 16], [21, 16]], '0-3': [[21, 16], [21, 13]], '1-2': [[21, 18], [21, 19]], '1-3': [[21, 18], [21, 19]], '2-3': [[21, 19], [21, 19]] },
  { '0-1': [[21, 0], [21, 0]], '0-2': [[21, 0], [21, 0]], '0-3': [[0, 21], [21, 0], [21, 0]], '1-2': [[21, 18], [21, 19]], '1-3': [[21, 18], [21, 19]], '2-3': [[21, 19], [21, 19]] },
  { '0-1': [[21, 18], [21, 19]], '0-2': [[0, 21], [21, 19], [21, 19]], '0-3': [[0, 21], [21, 19], [21, 19]], '1-2': [[21, 18], [21, 19]], '1-3': [[0, 21], [21, 19], [21, 19]], '2-3': [[21, 19], [21, 19]] },
];

/**
 * A 12-player pool_to_elimination singles category with three finished pools of four. Pools are drawn by the
 * server; the players are then named by their place in their pool so the expected ranking does not depend on the draw.
 */
export const seedPoolCutScenario = async (): Promise<PoolCutScenario> => {
  const t = await createTournament({
    label: 'Pool Cut',
    format: 'pool_to_elimination',
    type: 'singles',
    gamesPerMatch: 3,
    courts: 2,
    teams: Array.from({ length: 12 }, (_, i) => ({ first: [`Seed${i + 1}`], last: ['Player'] })),
  });
  const matches = await generateBracket(t, { poolGroupCount: 3 });
  const groupIds = [...new Set(matches.map((m) => String(m.groupId)))].sort((a, b) => Number(a) - Number(b));
  if (groupIds.length !== 3) throw new Error(`expected 3 pools, got ${groupIds.length}`);

  const registrationByName: Record<string, string> = {};
  const rankOf = new Map<string, number>();
  for (const [poolIndex, groupId] of groupIds.entries()) {
    const members = [...new Set(matches.filter((m) => String(m.groupId) === groupId).flatMap((m) => [m.participant1Id, m.participant2Id]))]
      .filter((id): id is string => Boolean(id))
      .sort((a, b) => t.registrationIds.indexOf(a) - t.registrationIds.indexOf(b));
    for (const [rank, registrationId] of members.entries()) {
      const name = POOL_NAMES[poolIndex][rank];
      registrationByName[name] = registrationId;
      rankOf.set(registrationId, rank);
      const [playerId] = t.playerIds[t.registrationIds.indexOf(registrationId)];
      await t.client.send('PATCH', `/players/${playerId}`, { firstName: name, lastName: 'Player' }, {}, [200]);
    }
    for (const match of matches.filter((m) => String(m.groupId) === groupId)) {
      const r1 = rankOf.get(match.participant1Id ?? '') ?? 0;
      const r2 = rankOf.get(match.participant2Id ?? '') ?? 0;
      const games = POOL_SCORES[poolIndex][`${Math.min(r1, r2)}-${Math.max(r1, r2)}`];
      await finishMatch(t, match.id, r1 < r2 ? games : games.map(([a, b]) => [b, a] as [number, number]));
    }
  }
  return { tournamentId: t.tournamentId, categoryId: t.categoryId, totalPlayers: 12, defaultAdvancingCount: 8, registrationByName };
};

/** The registrations the pool cut advanced (category.poolQualifiedRegistrationIds), in bracket seed order. */
export const readQualifiedRegistrationIds = async (tournamentId: string, categoryId: string): Promise<string[]> => {
  const client = new TournamentClient(tournamentId, await tokenFor('admin'));
  const category = await client.get<{ poolQualifiedRegistrationIds?: string[] | null }>(`/categories/${categoryId}`);
  return category.poolQualifiedRegistrationIds ?? [];
};

export interface LeaderboardScenario {
  readonly tournamentId: string;
  readonly categoryId: string;
  /** Completed pool matches (10 pools of 4: 60). */
  readonly poolMatches: number;
  /** Completed matches in the category (pools plus the finished elimination round). */
  readonly completedMatches: number;
}

/**
 * 40 singles players in 10 pools of 4, every pool match finished, the top 3 per pool cut to an elimination bracket
 * and its first round (the matches with both players) finished.
 */
export const seedLeaderboardPoolToEliminationScenario = async (): Promise<LeaderboardScenario> => {
  const t = await createTournament({
    label: 'Leaderboard Scenario',
    format: 'pool_to_elimination',
    type: 'singles',
    gamesPerMatch: 1,
    courts: 2,
    teams: Array.from({ length: 40 }, (_, i) => ({ first: ['Player'], last: [String(i + 1)] })),
  });
  const pools = await generateBracket(t, { poolGroupCount: 10 });
  const order = (id: string | null | undefined): number => t.registrationIds.indexOf(id ?? '');
  for (const match of pools) {
    const p1Wins = order(match.participant1Id) < order(match.participant2Id);
    await finishMatch(t, match.id, [p1Wins ? [21, 17] : [17, 21]]);
  }
  await t.client.send('POST', `/categories/${t.categoryId}/elimination`, { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 3 }, {}, [200, 201, 202]);
  const poolIds = new Set(pools.map((m) => m.id));
  const elimination = (await t.client.matches(t.categoryId)).filter((m) => !poolIds.has(m.id));
  const playable = elimination.filter((m) => m.round === Math.min(...elimination.map((e) => e.round)) && m.participant1Id && m.participant2Id && m.status !== 'completed' && m.status !== 'walkover');
  for (const match of playable) await finishMatch(t, match.id, [[21, 16]]);
  const completed = (await t.client.matches(t.categoryId)).filter((m) => m.status === 'completed').length;
  return { tournamentId: t.tournamentId, categoryId: t.categoryId, poolMatches: pools.length, completedMatches: completed };
};

export interface AutoAssignScenario {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly courtId: string;
  readonly courtName: string;
  readonly blockedCheckInTeamName: string;
  readonly blockedAbsentTeamName: string;
  readonly blockedPublishTeamName: string;
  readonly eligibleTeamName: string;
  readonly assignedMatchId: string;
}

/**
 * Four due first-round matches and one free court, in planned order: a team only partly checked in, a team not
 * checked in, a match whose time is not published, and a fully eligible published match (the one auto-assign takes).
 */
export const seedAutoAssignScenario = async (): Promise<AutoAssignScenario> => {
  const t = await createTournament({
    label: 'Workflow Auto Assign',
    checkIn: false,
    autoAssign: true,
    teams: Array.from({ length: 8 }, (_, i) => ({ first: ['Team', 'Mate'], last: [`T${i + 1}`, `M${i + 1}`] })),
  });
  const matches = (await generateBracket(t)).filter((m) => m.round === 1 && m.participant1Id && m.participant2Id);
  if (matches.length !== 4) throw new Error(`expected 4 first-round matches, got ${matches.length}`);
  const [partial, absent, draft, eligible] = matches;
  const indexOf = (id: string | null | undefined): number => t.registrationIds.indexOf(id ?? '');
  const checkIn = (registrationId: string | null | undefined, onlyFirstPlayer = false): Promise<unknown> =>
    t.client.send(
      'PUT',
      `/registrations/${registrationId}/check-in`,
      onlyFirstPlayer ? { participantIds: [t.playerIds[indexOf(registrationId)][0]] } : {},
      {},
      [200, 201],
    );
  await checkIn(partial.participant1Id, true);
  await checkIn(partial.participant2Id);
  await checkIn(absent.participant2Id);
  for (const m of [draft, eligible]) {
    await checkIn(m.participant1Id);
    await checkIn(m.participant2Id);
  }

  // A valid one-court plan: back to back 21 minutes apart (20-minute matches), all already due, in this order, and all on
  // one venue day: just after the venue's midnight there is no room before now, so the plan ends before that midnight.
  const end = await lastDueInstantOnOneDay(t.tournamentId, 4 * 21 * 60_000);
  const slot = (offset: number): number => end - (4 - offset) * 21 * 60_000;
  for (const [offset, m] of [partial, absent, draft, eligible].entries()) {
    // A planned time needs its court since spec 03: the one free court.
    await t.client.command('PATCH', m.id, '/schedule', { plannedStartAt: new Date(slot(offset)).toISOString(), plannedCourtId: t.courtIds[0] });
  }
  const schedule = await t.client.get<{ scheduleVersion?: number | null }>(`/schedule?limit=1&categoryId=${t.categoryId}`);
  await t.client.send('POST', '/schedule/publish', { scheduleVersion: schedule.scheduleVersion, categoryIds: [t.categoryId] }, {}, [200]);
  // Moving the draft match again takes it back to an unpublished (draft) time. The ledger plans in whole minutes, so the
  // move is one minute: a smaller one rounds to the same slot and changes nothing.
  await t.client.command('PATCH', draft.id, '/schedule', { plannedStartAt: new Date(slot(2) + 60_000).toISOString() });

  const nameOf = (id: string | null | undefined): string => t.teamNames[indexOf(id)];
  return {
    tournamentId: t.tournamentId,
    categoryId: t.categoryId,
    courtId: t.courtIds[0],
    courtName: 'Court 1',
    blockedCheckInTeamName: nameOf(partial.participant1Id),
    blockedAbsentTeamName: nameOf(absent.participant1Id),
    blockedPublishTeamName: nameOf(draft.participant1Id),
    eligibleTeamName: nameOf(eligible.participant1Id),
    assignedMatchId: eligible.id,
  };
};

export interface ConcurrentScorersScenario {
  readonly tournamentId: string;
  readonly matches: Array<{ matchId: string; courtId: string; courtNumber: number; participant1Name: string; participant2Name: string; participant1RegistrationId: string }>;
}

/** Five started one-game matches (first to 3) on five courts: one pool of two players per match. */
export const seedConcurrentScorersScenario = async (): Promise<ConcurrentScorersScenario> => {
  const t = await createTournament({
    label: 'Concurrent Scorers',
    format: 'pool_to_elimination',
    type: 'singles',
    courts: 5,
    pointsToWin: 3,
    teams: Array.from({ length: 10 }, (_, i) => ({ first: [`Scorer${i + 1}`], last: ['Player'] })),
  });
  const matches = await generateBracket(t, { poolGroupCount: 5 });
  if (matches.length !== 5) throw new Error(`expected 5 pool matches, got ${matches.length}`);
  const seeded: ConcurrentScorersScenario['matches'] = [];
  for (const [index, match] of matches.entries()) {
    await t.client.command('PUT', match.id, '/court-assignment', { courtId: t.courtIds[index], force: true, overrideReason: 'E2E fixture setup' });
    await t.client.command('POST', match.id, '/start', {});
    const nameOf = (id: string | null | undefined): string => t.teamNames[t.registrationIds.indexOf(id ?? '')];
    seeded.push({
      matchId: match.id,
      courtId: t.courtIds[index],
      courtNumber: index + 1,
      participant1Name: nameOf(match.participant1Id),
      participant2Name: nameOf(match.participant2Id),
      participant1RegistrationId: match.participant1Id ?? '',
    });
  }
  return { tournamentId: t.tournamentId, matches: seeded };
};

export interface LevelPublishScenario {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly categoryName: string;
  readonly levelId: string;
  readonly levelMatchId: string;
  readonly participantOneTeamName: string;
  readonly participantTwoTeamName: string;
}

/**
 * Four doubles teams in one finished pool, one level ("Level A") with its bracket, and the level's matches on a
 * draft schedule: the Categories page then offers "Publish Level Schedule".
 */
export const seedLevelPublishScenario = async (): Promise<LevelPublishScenario> => {
  const t = await createTournament({
    label: 'Level Publish',
    format: 'pool_to_elimination',
    courts: 2,
    teams: [
      { first: ['PublishOne', 'PublishTwo'], last: ['Pair', 'Pair'] },
      { first: ['PublishThree', 'PublishFour'], last: ['Pair', 'Pair'] },
      { first: ['PublishFive', 'PublishSix'], last: ['Pair', 'Pair'] },
      { first: ['PublishSeven', 'PublishEight'], last: ['Pair', 'Pair'] },
    ],
  });
  const pools = await generateBracket(t, { poolGroupCount: 1 });
  const order = (id: string | null | undefined): number => t.registrationIds.indexOf(id ?? '');
  for (const match of pools) {
    const p1Wins = order(match.participant1Id) < order(match.participant2Id);
    await finishMatch(t, match.id, [p1Wins ? [21, 15] : [15, 21]]);
  }
  await t.client.send('POST', `/categories/${t.categoryId}/levels`, { mode: 'global_bands', levelCount: 1, levelNames: ['Level A'] }, {}, [200]);
  const [level] = await t.client.get<Array<{ id: string }>>(`/categories/${t.categoryId}/levels`);
  if (!level) throw new Error('level generation produced no level');
  await t.client.send('POST', `/categories/${t.categoryId}/levels/${level.id}/bracket`, {}, {}, [200, 201]);
  await t.client.send('POST', '/schedule', {
    categoryIds: [t.categoryId],
    courtIds: t.courtIds,
    levelIds: [level.id],
    startTime: scheduleStart(),
    respectLockedTimes: true,
  }, {}, [200, 201, 202]);
  const page = await t.client.get<{ items: ApiMatch[] }>(`/matches?limit=100&categoryId=${t.categoryId}&levelId=${level.id}`);
  const levelMatch = page.items.find((m) => m.participant1Id && m.participant2Id);
  if (!levelMatch) throw new Error('level bracket has no match with both teams');
  const nameOf = (id: string | null | undefined): string => t.teamNames[order(id)];
  const category = await t.client.get<{ name: string }>(`/categories/${t.categoryId}`);
  return {
    tournamentId: t.tournamentId,
    categoryId: t.categoryId,
    categoryName: category.name,
    levelId: level.id,
    levelMatchId: levelMatch.id,
    participantOneTeamName: nameOf(levelMatch.participant1Id),
    participantTwoTeamName: nameOf(levelMatch.participant2Id),
  };
};

/**
 * A schedule run's start: 09:00 today on the runner's clock, never "now". A schedule run covers one venue day, so a
 * start of now + N minutes late in the evening puts the matches past midnight, nothing is planned, and publish
 * returns NO_DRAFT_SCHEDULE.
 */
export const scheduleStart = (): string => new Date(new Date().setHours(9, 0, 0, 0)).toISOString();

/** The venue's time zone as the API resolves it: the venue's own, else its org's, else America/Chicago. */
const venueTimeZoneOf = async (tournamentId: string): Promise<string> => {
  const admin = await tokenFor('admin');
  const t = expectOk<{ venueId?: string | null; orgId?: string | null }>('get tournament', await request('GET', `/v1/tournaments/${tournamentId}`, admin));
  if (t.orgId && t.venueId) {
    const venue = await request('GET', `/v1/orgs/${t.orgId}/venues/${t.venueId}`, admin);
    const zone = venue.status === 200 ? (venue.body as { timezone?: string | null }).timezone : undefined;
    if (zone) return zone;
  }
  if (t.orgId) {
    const org = await request('GET', `/v1/orgs/${t.orgId}`, admin);
    const zone = org.status === 200 ? (org.body as { timezone?: string | null }).timezone : undefined;
    if (zone) return zone;
  }
  return 'America/Chicago';
};

/** Midnight that starts the venue day holding `at`, as epoch ms (whole-minute zones; DST shifts happen away from midnight). */
const venueMidnight = (at: number, timeZone: string): number => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  return at - ((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000 - (at % 1000);
};

/**
 * The end of a block of already-due planned times of length `spanMs` that sits on one venue day: one minute before now,
 * or one minute before the venue's midnight when now is too close after it.
 */
const lastDueInstantOnOneDay = async (tournamentId: string, spanMs: number): Promise<number> => {
  const now = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const midnight = venueMidnight(now, await venueTimeZoneOf(tournamentId));
  return now - spanMs >= midnight ? now : midnight - 60_000;
};

/** The match's schedule state as the API holds it (draft or published). */
export const readScheduleStatus = async (tournamentId: string, matchId: string): Promise<string | null | undefined> =>
  ((await readMatch(tournamentId, matchId)) as ApiMatch & { scheduleStatus?: string | null }).scheduleStatus;
