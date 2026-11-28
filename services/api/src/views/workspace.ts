// Allow-list serializers for the E6 prerequisite resources (categories, registrations, tournament players), plus the
// offset cursor shared by their in-memory paged lists (the same cursor shape as listTournaments).
import type { Schema } from '@courtmastr/api-types';
import type { CategoryRecord, RegistrationRecord, TournamentPlayerContact, TournamentPlayerRecord } from '../data/repositories';
import { errors } from '../http/problem';

const CATEGORY_FIELDS = [
  'id',
  'tournamentId',
  'name',
  'type',
  'gender',
  'ageGroup',
  'format',
  'maxParticipants',
  'minParticipants',
  'minGamesGuaranteed',
  'seedingEnabled',
  'scoringOverrideEnabled',
  'scoringConfig',
  'eliminationScoringEnabled',
  'eliminationScoringConfig',
  'poolGroupCount',
  'poolQualifiersPerGroup',
  'qualifierCount',
  'qualifierCutMode',
  'teamsPerPool',
  'poolSeedingMethod',
  'levelingEnabled',
  'rankingPresetOverride',
  'progressionModeOverride',
  'order',
  'status',
  'stageId',
  'poolStageId',
  'eliminationStageId',
  'poolPhase',
  'poolQualifiedRegistrationIds',
  'levelingStatus',
  'recommendedLevelMode',
  'selectedLevelMode',
  'levelCount',
  'levelsVersion',
  'poolCompletedAt',
  'checkInOpen',
  'checkInClosedAt',
  'createdAt',
  'updatedAt',
] as const;

const pick = (source: Readonly<Record<string, unknown>>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.filter((f) => source[f] !== undefined).map((f) => [f, source[f]]));

export const categoryToApi = (c: CategoryRecord): Schema<'Category'> => ({ ...pick(c, CATEGORY_FIELDS), version: c.ver }) as Schema<'Category'>;

const REGISTRATION_FIELDS = [
  'id',
  'tournamentId',
  'categoryId',
  'participantType',
  'playerId',
  'partnerPlayerId',
  'teamName',
  'status',
  'paymentStatus',
  'paymentNote',
  'payment',
  'externalRefs',
  'seed',
  'bibNumber',
  'registeredBy',
  'registeredAt',
  'createdAt',
  'approvedAt',
  'approvedBy',
] as const;

export const registrationToApi = (r: RegistrationRecord): Schema<'Registration'> =>
  ({ ...pick(r as unknown as Record<string, unknown>, REGISTRATION_FIELDS), version: r.ver }) as Schema<'Registration'>;

/** Contact fields (SEC-09) are shown only to callers that may read PII; pass `contact` only then. */
export const playerToApi = (p: TournamentPlayerRecord, contact?: TournamentPlayerContact): Schema<'Player'> => ({
  id: p.id,
  firstName: p.firstName,
  lastName: p.lastName,
  userId: p.userId ?? null,
  globalPlayerId: p.globalPlayerId ?? null,
  skillLevel: p.skillLevel ?? null,
  ...(contact ? { email: contact.email ?? null, phone: contact.phone ?? null } : {}),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

export const decodeOffset = (cursor: string | undefined): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) return parsed.o;
  } catch {
    // fall through
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

/** One page of an in-memory list, with the offset cursor of the next page. */
export const offsetPage = <T>(all: readonly T[], cursor: string | undefined, limit: number): { items: T[]; nextCursor: string | null } => {
  const offset = decodeOffset(cursor);
  const items = all.slice(offset, offset + limit);
  const nextCursor = offset + limit < all.length ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null;
  return { items, nextCursor };
};
