// Pool -> level assignment rules (pool summaries, ranking, recommended mode, band/position assignment).
// Moved from src/composables/usePoolLeveling.ts (ADR-001 E4). The Firestore fetch stays in the composable.
import type { LevelingMode } from './types';
import {
  buildPoolStandingsEntries,
  type PoolStandingsEntry,
  type PoolStandingsMatch,
  toPoolStandingsParticipants,
} from '../standings/poolStandings';

/** Minimal registration shape needed for pool ranking (the SPA Registration satisfies it). */
export interface PoolLevelRegistration {
  id: string;
  registeredAt?: unknown;
  teamName?: string;
  playerId?: string;
  seed?: number;
}

/** Minimal player shape needed for pool ranking (the SPA Player satisfies it). */
export interface PoolLevelPlayer {
  id: string;
  firstName: string;
  lastName: string;
}

export interface PoolStoredRound {
  id: number | string;
  group_id?: number | string;
}

export interface PoolStoredGroup {
  id: number | string;
  number?: number;
}

export interface PoolStoredOpponent {
  id: number | string | null;
  result?: 'win' | 'loss' | 'draw';
}

export interface PoolStoredMatch {
  id: number | string;
  stage_id: number | string;
  round_id?: number | string;
  group_id?: number | string;
  opponent1?: PoolStoredOpponent | null;
  opponent2?: PoolStoredOpponent | null;
  status: number;
}

export interface PoolStoredScore {
  id: string;
  status?: string;
  winnerId?: string;
  scores?: Array<{
    gameNumber?: number;
    score1: number;
    score2: number;
    winnerId?: string;
    isComplete?: boolean;
  }>;
}

export interface PoolSummary {
  id: string;
  label: string;
  participantCount: number;
}

export interface PoolMapping {
  poolId: string;
  rank1LevelId: string;
  rank2LevelId: string;
  rank3PlusLevelId: string;
}

export interface PoolLevelParticipant extends PoolStandingsEntry {
  poolId: string;
  poolLabel: string;
  poolRank: number;
  globalRank: number;
  seed: number | null;
  winRate: number;
}

export interface PoolLevelPreview {
  pools: PoolSummary[];
  participants: PoolLevelParticipant[];
  recommendedMode: LevelingMode;
  recommendationReason: string;
  suggestedGlobalBands: number[];
  defaultPoolMappings: PoolMapping[];
  pendingMatches: number;
}

export interface LevelAssignmentResult {
  assignments: Map<string, string>;
  countsByLevelId: Record<string, number>;
}

function toStringId(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

export const DEFAULT_LEVEL_NAMES = ['Advanced', 'Intermediate', 'Beginner', 'Level 4', 'Level 5'];

export function getDefaultLevelNames(levelCount: number): string[] {
  return DEFAULT_LEVEL_NAMES.slice(0, levelCount);
}

export function getSuggestedGlobalBands(total: number, levelCount: number): number[] {
  const base = Math.floor(total / levelCount);
  let remainder = total % levelCount;

  return Array.from({ length: levelCount }, () => {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder -= 1;
    return base + extra;
  });
}

export function resolvePoolParticipantName(registration: PoolLevelRegistration, playersById: Map<string, PoolLevelPlayer>): string {
  if (registration.teamName) return registration.teamName;
  if (registration.playerId) {
    const player = playersById.get(registration.playerId);
    if (player) {
      return `${player.firstName} ${player.lastName}`;
    }
  }
  return 'Unknown';
}

export function buildPoolSummaries(
  matches: PoolStoredMatch[],
  rounds: PoolStoredRound[],
  groups: PoolStoredGroup[],
  participantById: Map<number, string>
): { pools: PoolSummary[]; participantPoolByRegistrationId: Map<string, string>; poolLabelById: Map<string, string> } {
  const roundGroupByRoundId = new Map<string, string>();
  for (const round of rounds) {
    const groupId = toStringId(round.group_id);
    if (groupId) {
      roundGroupByRoundId.set(String(round.id), groupId);
    }
  }

  const poolLabelById = new Map<string, string>();
  groups
    .slice()
    .sort((a, b) => Number(a.number ?? 0) - Number(b.number ?? 0))
    .forEach((group, index) => {
      const id = String(group.id);
      const label = group.number ? `Pool ${group.number}` : `Pool ${index + 1}`;
      poolLabelById.set(id, label);
    });

  const participantPoolByRegistrationId = new Map<string, string>();
  for (const match of matches) {
    const groupId =
      toStringId(match.group_id) ??
      roundGroupByRoundId.get(String(match.round_id ?? '')) ??
      'pool-default';

    const p1Id = match.opponent1?.id !== null && match.opponent1?.id !== undefined ? Number(match.opponent1.id) : null;
    const p2Id = match.opponent2?.id !== null && match.opponent2?.id !== undefined ? Number(match.opponent2.id) : null;

    if (p1Id !== null && participantById.has(p1Id)) {
      participantPoolByRegistrationId.set(participantById.get(p1Id) as string, groupId);
    }
    if (p2Id !== null && participantById.has(p2Id)) {
      participantPoolByRegistrationId.set(participantById.get(p2Id) as string, groupId);
    }
  }

  const countByPoolId = new Map<string, number>();
  for (const poolId of participantPoolByRegistrationId.values()) {
    countByPoolId.set(poolId, (countByPoolId.get(poolId) || 0) + 1);
  }

  const pools: PoolSummary[] = [...countByPoolId.entries()]
    .map(([id, participantCount], index) => ({
      id,
      label: poolLabelById.get(id) || `Pool ${index + 1}`,
      participantCount,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return { pools, participantPoolByRegistrationId, poolLabelById };
}

export function isCompletedPoolMatch(match: PoolStoredMatch, score: PoolStoredScore | undefined): boolean {
  const hasParticipants =
    match.opponent1?.id !== null &&
    match.opponent1?.id !== undefined &&
    match.opponent2?.id !== null &&
    match.opponent2?.id !== undefined;

  if (!hasParticipants) return true;
  if (score?.status === 'completed' || score?.status === 'walkover') return true;
  return match.status === 4;
}

export function buildResolvedPoolMatches(
  matches: PoolStoredMatch[],
  scoresByMatchId: Map<string, PoolStoredScore>,
  participantById: Map<number, string>
): { matches: PoolStandingsMatch[]; pendingMatches: number } {
  const resolved: PoolStandingsMatch[] = [];
  let pendingMatches = 0;

  for (const match of matches) {
    const score = scoresByMatchId.get(String(match.id));
    const completed = isCompletedPoolMatch(match, score);

    const p1ParticipantId =
      match.opponent1?.id !== null && match.opponent1?.id !== undefined
        ? Number(match.opponent1.id)
        : null;
    const p2ParticipantId =
      match.opponent2?.id !== null && match.opponent2?.id !== undefined
        ? Number(match.opponent2.id)
        : null;

    if (!completed) {
      if (p1ParticipantId !== null && p2ParticipantId !== null) {
        pendingMatches += 1;
      }
      continue;
    }

    const p1RegistrationId =
      p1ParticipantId !== null ? participantById.get(p1ParticipantId) : undefined;
    const p2RegistrationId =
      p2ParticipantId !== null ? participantById.get(p2ParticipantId) : undefined;

    if ((p1ParticipantId !== null && !p1RegistrationId) || (p2ParticipantId !== null && !p2RegistrationId)) {
      continue;
    }

    const winnerId =
      score?.winnerId ||
      (match.opponent1?.result === 'win'
        ? p1RegistrationId
        : match.opponent2?.result === 'win'
          ? p2RegistrationId
          : undefined);

    if (!winnerId) continue;

    resolved.push({
      participant1Id: p1RegistrationId,
      participant2Id: p2RegistrationId,
      winnerId,
      status:
        score?.status === 'walkover' || p1ParticipantId === null || p2ParticipantId === null
          ? 'walkover'
          : 'completed',
      scores: (score?.scores || []).map((game) => ({
        score1: game.score1,
        score2: game.score2,
      })),
    });
  }

  return { matches: resolved, pendingMatches };
}

export function rankPools(
  registrations: PoolLevelRegistration[],
  players: PoolLevelPlayer[],
  pools: PoolSummary[],
  participantPoolByRegistrationId: Map<string, string>,
  resolvedPoolMatches: PoolStandingsMatch[],
  poolLabelById: Map<string, string>
): PoolLevelParticipant[] {
  const playersById = new Map(players.map((player) => [player.id, player]));
  const registrationsById = new Map(registrations.map((registration) => [registration.id, registration]));
  const participants: PoolLevelParticipant[] = [];
  const rankedCategoryParticipants = buildPoolStandingsEntries(
    toPoolStandingsParticipants(
      registrations.filter((registration) => participantPoolByRegistrationId.has(registration.id)),
      (registration) => resolvePoolParticipantName(registration, playersById),
    ),
    resolvedPoolMatches,
  );
  const globalRankByRegistrationId = new Map<string, number>(
    rankedCategoryParticipants.map((entry, index) => [entry.registrationId, index + 1]),
  );

  for (const pool of pools) {
    const registrationIds = registrations
      .map((registration) => registration.id)
      .filter((registrationId) => participantPoolByRegistrationId.get(registrationId) === pool.id);

    const poolRegistrations = registrations.filter((registration) => registrationIds.includes(registration.id));
    const poolMatches = resolvedPoolMatches.filter(
      (match) =>
        (!match.participant1Id || registrationIds.includes(match.participant1Id)) &&
        (!match.participant2Id || registrationIds.includes(match.participant2Id))
    );

    const sorted = buildPoolStandingsEntries(
      toPoolStandingsParticipants(
        poolRegistrations,
        (registration) => resolvePoolParticipantName(registration, playersById),
      ),
      poolMatches,
    );

    sorted.forEach((entry, index) => {
      const registration = registrationsById.get(entry.registrationId);
      participants.push({
        ...entry,
        registrationId: entry.registrationId,
        poolId: pool.id,
        poolLabel: poolLabelById.get(pool.id) || pool.label,
        poolRank: index + 1,
        globalRank: globalRankByRegistrationId.get(entry.registrationId) ?? 0,
        seed: registration?.seed ?? null,
        winRate: entry.played > 0
          ? Math.round((entry.matchesWon / entry.played) * 10000) / 100
          : 0,
      });
    });
  }

  return participants.sort((a, b) => a.globalRank - b.globalRank || a.poolRank - b.poolRank);
}

export function recommendMode(pools: PoolSummary[]): { mode: LevelingMode; reason: string } {
  if (pools.length === 0) {
    return {
      mode: 'global_bands',
      reason: 'No pools found. Global bands is recommended.',
    };
  }

  const sizes = pools.map((pool) => pool.participantCount);
  const maxSize = Math.max(...sizes);
  const minSize = Math.min(...sizes);
  const balanced = maxSize - minSize <= 1;

  if (balanced) {
    return {
      mode: 'pool_position',
      reason: 'Pools are balanced. Pool-position assignment is recommended.',
    };
  }

  return {
    mode: 'global_bands',
    reason: 'Pools are uneven. Global bands should produce fairer levels.',
  };
}

export function buildDefaultPoolMappings(pools: PoolSummary[], levelIds: string[]): PoolMapping[] {
  const rank1LevelId = levelIds[0];
  const rank2LevelId = levelIds[Math.min(1, levelIds.length - 1)];
  const rank3PlusLevelId = levelIds[Math.min(2, levelIds.length - 1)];

  return pools.map((pool) => ({
    poolId: pool.id,
    rank1LevelId,
    rank2LevelId,
    rank3PlusLevelId,
  }));
}

export function assignByPoolPosition(
  participants: PoolLevelParticipant[],
  poolMappings: PoolMapping[]
): LevelAssignmentResult {
  const mappingByPool = new Map(poolMappings.map((mapping) => [mapping.poolId, mapping]));
  const assignments = new Map<string, string>();
  const countsByLevelId: Record<string, number> = {};

  for (const participant of participants) {
    const mapping = mappingByPool.get(participant.poolId);
    if (!mapping) continue;

    let levelId = mapping.rank3PlusLevelId;
    if (participant.poolRank === 1) {
      levelId = mapping.rank1LevelId;
    } else if (participant.poolRank === 2) {
      levelId = mapping.rank2LevelId;
    }

    assignments.set(participant.registrationId, levelId);
    countsByLevelId[levelId] = (countsByLevelId[levelId] || 0) + 1;
  }

  return { assignments, countsByLevelId };
}

export function assignByGlobalBands(
  participants: PoolLevelParticipant[],
  globalBands: number[],
  levelIds: string[]
): LevelAssignmentResult {
  const sorted = participants.slice().sort((a, b) => a.globalRank - b.globalRank);
  const assignments = new Map<string, string>();
  const countsByLevelId: Record<string, number> = {};

  let cursor = 0;
  for (let i = 0; i < levelIds.length; i++) {
    const levelId = levelIds[i];
    const slots = globalBands[i] || 0;

    for (let j = 0; j < slots && cursor < sorted.length; j++) {
      const participant = sorted[cursor++];
      assignments.set(participant.registrationId, levelId);
      countsByLevelId[levelId] = (countsByLevelId[levelId] || 0) + 1;
    }
  }

  while (cursor < sorted.length) {
    const fallbackLevel = levelIds[levelIds.length - 1];
    const participant = sorted[cursor++];
    assignments.set(participant.registrationId, fallbackLevel);
    countsByLevelId[fallbackLevel] = (countsByLevelId[fallbackLevel] || 0) + 1;
  }

  return { assignments, countsByLevelId };
}
