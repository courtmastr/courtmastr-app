// Bracket seeding and brackets-manager <-> registration mapping helpers (deterministic, pure).
// Moved from src/composables/useBracketGenerator.ts (ADR-001 E4). brackets-manager calls and
// Firestore writes stay in the composable; random shuffles (Math.random) stay there too.
// functions/src/bracketHelpers.ts keeps its own copy (separately deployed CommonJS package).
import type { MatchStatus } from '../scoring/types';
import { NOOP_LOGGER, type DomainLogger } from '../logger';

/** Opponent slot of a brackets-manager /match doc. */
export interface BracketStoredOpponent {
  id: number | string | null;
  result?: 'win' | 'loss' | 'draw';
}

/** Minimal brackets-manager /match doc shape used for winner resolution. */
export interface BracketStoredMatch {
  opponent1?: BracketStoredOpponent | null;
  opponent2?: BracketStoredOpponent | null;
}

export function createSeedingArray(
  participantCount: number,
  logger: DomainLogger = NOOP_LOGGER
): (number | null)[] {
  const count = participantCount;
  const bracketSize = Math.pow(2, Math.ceil(Math.log2(Math.max(count, 2))));
  const seeding: (number | null)[] = [];

  for (let i = 0; i < participantCount; i++) {
    seeding.push(i + 1);
  }

  while (seeding.length < bracketSize) {
    seeding.push(null);
  }

  logger.debug('🎯 Seeding array:', seeding.map((s, i) => s ? `Pos${i}:P${s}` : `Pos${i}:BYE`).join(', '));
  logger.debug(`   ${count} participants -> ${bracketSize}-slot bracket (${bracketSize - count} BYEs)`);

  return seeding;
}

export function createSequentialSeeding(participantCount: number): number[] {
  return Array.from({ length: participantCount }, (_, index) => index + 1);
}

export function toNumberId(value: number | string | undefined | null): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function calculatePoolGroupCount(participantCount: number, teamsPerPool?: number): number {
  const size = teamsPerPool && teamsPerPool >= 2 ? Math.floor(teamsPerPool) : 4;
  // Use floor so each pool gets at least `size` players; extras are spread by brackets-manager
  return Math.max(1, Math.ceil(participantCount / size));
}

export function createSeedingFromParticipantIds(participantIds: number[]): (number | null)[] {
  const bracketSize = Math.pow(2, Math.ceil(Math.log2(Math.max(participantIds.length, 2))));
  const seeding: (number | null)[] = [...participantIds];

  while (seeding.length < bracketSize) {
    seeding.push(null);
  }

  return seeding;
}

export function createSeedingArrayWithExistingOrder(
  participantIds: number[],
  maxBracketSize?: number
): (number | null)[] {
  const bracketSize = Math.pow(2, Math.ceil(Math.log2(Math.max(participantIds.length, 2))));
  const targetSize = maxBracketSize || bracketSize;
  const trimmed = participantIds.slice(0, targetSize);
  const seeding: (number | null)[] = [...trimmed];

  while (seeding.length < targetSize) {
    seeding.push(null);
  }

  return seeding;
}

export function convertBracketsStatus(status: number): MatchStatus {
  switch (status) {
    case 3:
      return 'in_progress';
    case 4:
      return 'completed';
    case 0:
    case 1:
    case 2:
    default:
      return 'ready';
  }
}

export function resolveWinnerRegistrationId(
  match: BracketStoredMatch,
  registrationIdByParticipantId: Map<number, string>
): string | undefined {
  const p1Id = toNumberId(match.opponent1?.id ?? null);
  const p2Id = toNumberId(match.opponent2?.id ?? null);

  if (p1Id === null || p2Id === null) {
    return undefined;
  }

  if (match.opponent1?.result === 'win') {
    return registrationIdByParticipantId.get(p1Id);
  }

  if (match.opponent2?.result === 'win') {
    return registrationIdByParticipantId.get(p2Id);
  }

  return undefined;
}
