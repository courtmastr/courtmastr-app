// Event bodies shared by the broadcaster and the gateway's replay. One copy of each projection: staff connections get
// the staff Match, public-ticket connections only the PublicMatch projection (no PII).
import type { Schema } from '@courtmastr/api-types';
import { matchToApi, type MatchStateRecord } from '@courtmastr/services-api';
import { toPublicMatch, type ProjectionIndex } from '@courtmastr/services-projector';

export type MatchReason = NonNullable<Schema<'MatchUpdatedEvent'>['reason']>;

export const staffMatchUpdated = (tournamentId: string, ms: MatchStateRecord, reason: MatchReason): Record<string, unknown> => ({
  tournamentId,
  matchId: ms.apiMatchId,
  version: ms.ver,
  match: matchToApi(ms),
  reason,
});

export const publicMatchUpdated = (index: ProjectionIndex, tournamentId: string, ms: MatchStateRecord, reason: MatchReason): Record<string, unknown> => ({
  tournamentId,
  matchId: ms.apiMatchId,
  version: ms.ver,
  match: toPublicMatch(index, ms),
  reason,
});
