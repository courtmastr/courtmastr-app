// Audit entries for E3 commands, with the spec's AuditAction / AuditEntityType values. Tournament entries live in
// TOURN#t#LOG; org membership entries in ORG#o#LOG; platform administration entries in PLATFORM#LOG.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import type { AuditInput, ScopedAuditInput } from '../data/repositories/tournaments';

type AuditAction = Schema<'AuditAction'>;
type AuditEntityType = Schema<'AuditEntityType'>;

interface AuditFields {
  readonly actorId: string;
  readonly action: AuditAction;
  readonly entityType?: AuditEntityType;
  readonly entityId: string;
  readonly description: string;
  readonly metadata?: Record<string, unknown>;
}

const scoped = (ctx: RequestContext, input: AuditFields): ScopedAuditInput => ({
  id: ctx.deps.ids.next(),
  actorId: input.actorId,
  actorRole: ctx.authz.grantedBy ?? 'unknown',
  action: input.action,
  entityType: input.entityType ?? 'tournament_member',
  entityId: input.entityId,
  description: input.description,
  metadata: input.metadata,
  now: ctx.now.toISOString(),
});

export const auditFor = (ctx: RequestContext, input: AuditFields & { tournamentId: string }): AuditInput => ({
  ...scoped(ctx, input),
  tournamentId: input.tournamentId,
});

export const scopedAuditFor = (ctx: RequestContext, input: AuditFields & { entityType: AuditEntityType }): ScopedAuditInput => scoped(ctx, input);
