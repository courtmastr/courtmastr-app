// Fixtures for the E6 bracket and match suites: categories, rosters and brackets created through the API itself.
import { expect } from 'vitest';
import type { ApiResult, Harness, TestUser } from './harness';
import { uuid } from './harness';

export interface MatchView {
  readonly id: string;
  readonly status: string;
  readonly participant1Id: string | null;
  readonly participant2Id: string | null;
  readonly winnerId: string | null;
  readonly courtId: string | null;
  readonly round: number;
  readonly matchNumber: number;
  readonly stageId: string;
  readonly groupId: string | null;
  readonly levelId: string | null;
  readonly isLosersBracket: boolean;
  readonly scores: { gameNumber: number; score1: number; score2: number; isComplete: boolean; winnerId?: string }[];
  readonly version: number;
  readonly lastSeq?: number;
  /** Current result revision (spec 04): If-Match of a correction or a reset of a final match. */
  readonly resultRevision?: number | null;
  readonly [extra: string]: unknown;
}

export interface BracketView {
  readonly version: number;
  readonly matches: MatchView[];
  readonly participants: { id: string; registrationId: string; seed: number | null }[];
  readonly stages: { id: string; type: string; name: string }[];
  readonly [extra: string]: unknown;
}

export interface Workspace {
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly registrationIds: string[];
}

/** Command headers: a fresh Idempotency-Key, and If-Match when a version is given. */
export const cmd = (version?: number, key: string = uuid()): Record<string, string> => ({
  'idempotency-key': key,
  ...(version !== undefined ? { 'if-match': `"${version}"` } : {}),
});

export const expectStatus = <T>(res: ApiResult<T>, status: number): ApiResult<T> => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res;
};

export const createCategory = async (h: Harness, actor: TestUser, tournamentId: string, overrides: Record<string, unknown> = {}): Promise<string> => {
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/categories`, {
    token: actor.token,
    body: { name: `Cat ${uuid().slice(0, 6)}`, type: 'singles', gender: 'open', ageGroup: 'open', format: 'single_elimination', ...overrides },
  });
  return expectStatus(res, 201).body.id;
};

export const createPlayer = async (h: Harness, actor: TestUser, tournamentId: string, name: string): Promise<string> => {
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/players`, { token: actor.token, body: { firstName: name, lastName: 'Test' } });
  return expectStatus(res, 201).body.id;
};

export const register = async (h: Harness, actor: TestUser, tournamentId: string, categoryId: string, playerId: string, seed?: number): Promise<string> => {
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/registrations`, {
    token: actor.token,
    body: { categoryId, participantType: 'player', playerId, status: 'approved', ...(seed !== undefined ? { seed } : {}) },
  });
  return expectStatus(res, 201).body.id;
};

/** A category with `count` approved singles registrations (seeded 1..count when `seeded`). */
export const workspace = async (
  h: Harness,
  actor: TestUser,
  tournamentId: string,
  count: number,
  options: { category?: Record<string, unknown>; seeded?: boolean } = {},
): Promise<Workspace> => {
  const categoryId = await createCategory(h, actor, tournamentId, { ...(options.seeded ? { seedingEnabled: true } : {}), ...options.category });
  const registrationIds: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const playerId = await createPlayer(h, actor, tournamentId, `P${i}`);
    registrationIds.push(await register(h, actor, tournamentId, categoryId, playerId, options.seeded ? i : undefined));
  }
  return { tournamentId, categoryId, registrationIds };
};

export const generate = async (h: Harness, actor: TestUser, ws: Workspace, body: Record<string, unknown> = {}): Promise<BracketView> => {
  const res = await h.call<BracketView>('POST', `/v1/tournaments/${ws.tournamentId}/categories/${ws.categoryId}/bracket`, {
    token: actor.token,
    body: { rngSeed: 'fixed', ...body },
    headers: cmd(),
  });
  return expectStatus(res, 201).body;
};

export const getMatch = async (h: Harness, actor: TestUser, tournamentId: string, matchId: string): Promise<MatchView> => {
  const res = await h.call<MatchView>('GET', `/v1/tournaments/${tournamentId}/matches/${matchId}`, { token: actor.token });
  return expectStatus(res, 200).body;
};

export const createCourt = async (h: Harness, actor: TestUser, tournamentId: string, number: number): Promise<string> => {
  const res = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/courts`, { token: actor.token, body: { name: `Court ${number}`, number } });
  return expectStatus(res, 201).body.id;
};

/** Playable matches (both participants known, not final: not a BYE, not a cancelled grand-final reset). */
export const playable = (bracket: BracketView): MatchView[] =>
  bracket.matches.filter((m) => m.participant1Id && m.participant2Id && m.status !== 'walkover' && m.status !== 'completed' && m.status !== 'cancelled');

/** Completes a match with straight `points`-0 games for `winner` (best of 3 needs two games). */
export const completeWith = async (
  h: Harness,
  actor: TestUser,
  tournamentId: string,
  match: MatchView,
  winner: 'participant1' | 'participant2' = 'participant1',
  points = 21,
): Promise<ApiResult<Record<string, unknown>>> => {
  const current = await getMatch(h, actor, tournamentId, match.id);
  const games = [1, 2].map((gameNumber) => (winner === 'participant1' ? { gameNumber, score1: points, score2: 0 } : { gameNumber, score1: 0, score2: points }));
  return h.call('POST', `/v1/tournaments/${tournamentId}/matches/${match.id}/complete`, { token: actor.token, body: { scores: games }, headers: cmd(current.version) });
};

/** The 8-byte PNG signature plus padding: passes completeUpload's magic-byte check. */
export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array<number>(24).fill(0)]);

/** createUpload, the presigned PUT (signed headers sent as given) and completeUpload; returns the upload id. */
export const uploadFile = async (
  h: Harness,
  actor: TestUser,
  request: Record<string, unknown>,
  bytes: Uint8Array = PNG_BYTES,
  options: { complete?: boolean } = {},
): Promise<{ uploadId: string; complete: ApiResult<Record<string, unknown>> | null }> => {
  const ticket = await h.call<{ uploadId: string; url: string; headers: Record<string, string> }>('POST', '/v1/uploads', {
    token: actor.token,
    body: { contentType: 'image/png', contentLength: bytes.length, ...request },
  });
  expectStatus(ticket, 201);
  const put = await fetch(ticket.body.url, { method: 'PUT', headers: ticket.body.headers, body: bytes });
  expect(put.status).toBe(200);
  if (options.complete === false) return { uploadId: ticket.body.uploadId, complete: null };
  const complete = await h.call('POST', `/v1/uploads/${ticket.body.uploadId}/complete`, { token: actor.token });
  return { uploadId: ticket.body.uploadId, complete };
};

/** Turns a tournament's live scores on or off (spec 01) through the platform-admin route. */
export const entitle = async (h: Harness, tournamentId: string, liveScores: boolean | null = true, freeDisplayLimit?: number | null): Promise<void> => {
  const admin = await h.user(`platform-admin-${uuid().slice(0, 8)}`, { groups: ['admin'] });
  const body = { liveScores, ...(freeDisplayLimit !== undefined ? { freeDisplayLimit } : {}) };
  expectStatus(await h.call('PUT', `/v1/tournaments/${tournamentId}/entitlements`, { token: admin.token, body, headers: cmd() }), 200);
};
