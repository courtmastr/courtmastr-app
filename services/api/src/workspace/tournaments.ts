// Tournament META commands of E5: archive, settings merge, lifecycle transitions (legacy forward one-step rule plus
// the audited unlock), branding and sponsors. Every write is a versioned update of META (If-Match or retried).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { TournamentRecord, TournamentSponsorRecord, TournamentStatus } from '../data/repositories/tournaments';
import { transaction, type Transaction } from '../data/transaction';
import { withIdempotency } from '../handler-support';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion } from '../middleware/conditional';
import { applyChanges, tournamentAudit, versionedUpdate, withVersionRetry } from './common';

export const LIFECYCLE = ['DRAFT', 'REG_OPEN', 'REG_CLOSED', 'SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE', 'COMPLETED'] as const;
export type LifecycleState = (typeof LIFECYCLE)[number];

export const statusOfState = (state: LifecycleState): TournamentStatus => {
  if (state === 'DRAFT') return 'draft';
  if (state === 'BRACKET_LOCKED' || state === 'LIVE') return 'active';
  if (state === 'COMPLETED') return 'completed';
  return 'registration';
};

export const MAX_SPONSORS = 50;

export interface TournamentMutation {
  readonly changes: Record<string, unknown>;
  readonly derived?: Record<string, unknown>;
  /** Extra items of the same transaction (audit entries, activity). */
  readonly decorate?: (tx: Transaction, next: TournamentRecord) => void;
  /** The response to cache with the Idempotency-Key, built from the updated record. */
  readonly respond: (next: TournamentRecord) => ApiResponse;
}

/** Read META, check If-Match, build the mutation, write it conditioned on the version (retried without If-Match). */
export const mutateTournament = async (
  ctx: RequestContext,
  tournamentId: string,
  build: (current: TournamentRecord) => TournamentMutation | Promise<TournamentMutation>,
): Promise<{ next: TournamentRecord; response: ApiResponse }> =>
  withVersionRetry(ctx, async () => {
    const current = await ctx.deps.repos.tournaments.get(tournamentId, {
      consistent: true,
    });
    if (!current) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
    assertVersion(ctx.ifMatch, current.ver);
    const mutation = await build(current);
    const now = ctx.now.toISOString();
    const next = applyChanges({ ...current, ...(mutation.derived ?? {}) } as TournamentRecord, mutation.changes, now, current.ver + 1);
    const response = mutation.respond(next);
    const tx = transaction(ctx.deps.table);
    versionedUpdate(tx, keys.tournament(tournamentId), current.ver, mutation.changes, now, { derived: mutation.derived });
    mutation.decorate?.(tx, next);
    withIdempotency(ctx, response)(tx);
    await tx.commit();
    ctx.deps.membershipCache.clear();
    return { next, response };
  });

/**
 * Allowed moves: one step forward, BRACKET_LOCKED -> BRACKET_GENERATED with unlock (legacy tournamentState guard), or
 * COMPLETED -> LIVE with unlock (reopen a completed tournament, PD-1).
 */
/** COMPLETED -> LIVE: reopening a completed tournament (organizers and club admins, audited as tournament_reopen). */
export const isReopen = (from: string, to: string): boolean => from === 'COMPLETED' && to === 'LIVE';

export const assertTransition = (from: string, to: LifecycleState, unlock: boolean): void => {
  const fromIndex = LIFECYCLE.indexOf(from as LifecycleState);
  const toIndex = LIFECYCLE.indexOf(to);
  if (fromIndex === -1) throw errors.conflict('INVALID_STATE', `The tournament is in an unknown state ${from}.`);
  if (toIndex === fromIndex + 1) return;
  if (unlock && from === 'BRACKET_LOCKED' && to === 'BRACKET_GENERATED') return;
  if (unlock && isReopen(from, to)) return;
  if (toIndex < fromIndex && !unlock) throw errors.conflict('INVALID_TRANSITION', `Moving back from ${from} to ${to} requires unlock: true.`);
  throw errors.conflict('INVALID_TRANSITION', `The tournament cannot move from ${from} to ${to}.`);
};

export const statusIndex = (status: TournamentStatus, current: TournamentRecord): Record<string, unknown> =>
  gsiKeys.tournamentByStatus(status, current.startDate, current.id);

export const sponsorsOf = (t: TournamentRecord): TournamentSponsorRecord[] => [...(t.sponsors ?? [])].sort((a, b) => a.displayOrder - b.displayOrder);

export const sponsorNotFound = (): Error => errors.notFound('SPONSOR_NOT_FOUND', 'Sponsor not found.');

export const settingsToApi = (settings: Record<string, unknown>): Schema<'TournamentSettings'> => settings as Schema<'TournamentSettings'>;

export { tournamentAudit };
