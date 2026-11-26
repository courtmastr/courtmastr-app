// Audit entries for membership commands. The AuditAction enum in the spec has no membership actions yet; these
// internal action names are recorded for the audit trail and need a spec update before the audit-log route ships.
import type { RequestContext } from '../context';
import type { AuditInput } from '../data/repositories/tournaments';

export const auditFor = (
  ctx: RequestContext,
  input: { tournamentId: string; actorId: string; action: string; entityId: string; description: string; metadata?: Record<string, unknown> },
): AuditInput => ({
  id: ctx.deps.ids.next(),
  tournamentId: input.tournamentId,
  actorId: input.actorId,
  actorRole: ctx.authz.grantedBy ?? 'unknown',
  action: input.action,
  entityType: 'tournament_member',
  entityId: input.entityId,
  description: input.description,
  metadata: input.metadata,
  now: ctx.now.toISOString(),
});
