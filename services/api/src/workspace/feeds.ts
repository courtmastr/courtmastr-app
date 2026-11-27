// Feed serializers (E5): activity entries (server-written only, SEC-12) and audit entries. Item kinds that the
// public ActivityType enum does not name are mapped onto the closest member.
import type { Schema } from '@courtmastr/api-types';
import { PARTNER_ACTOR_PREFIX } from '../auth/principal';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { Item } from '../data/table';
import { errors } from '../http/problem';

const ACTIVITY_TYPES = new Set<string>([
  'match_completed',
  'match_started',
  'match_ready',
  'court_assigned',
  'court_maintenance',
  'court_available',
  'match_reassigned',
  'bracket_generated',
  'tournament_started',
  'announcement',
]);

const KIND_ALIASES: Record<string, Schema<'ActivityType'>> = { match_walkover: 'match_completed' };

export const activityTypeOf = (kind: unknown): Schema<'ActivityType'> => {
  const value = String(kind ?? '');
  if (ACTIVITY_TYPES.has(value)) return value as Schema<'ActivityType'>;
  return KIND_ALIASES[value] ?? 'announcement';
};

export const activityToApi = (item: Item): Schema<'TournamentActivity'> => {
  const details = item.details as Schema<'TournamentActivity'>['details'] | undefined;
  return {
    id: String(item.id),
    tournamentId: String(item.tournamentId),
    type: activityTypeOf(item.kind),
    message: String(item.message ?? ''),
    ...(details ? { details } : item.entityId && String(item.kind).startsWith('match_') ? { details: { matchId: String(item.entityId) } } : {}),
    createdAt: String(item.createdAt),
  };
};

// ------------------------------------------------------------------ log feeds (AP14)

/**
 * A newest-first page of one TOURN#t#LOG feed (ACT#, AUDIT# or ALERT#) with an in-memory filter. Pages are read until
 * `limit` matches or the feed ends; the cursor is the sort key of the last item returned.
 */
export const logPage = async (
  ctx: RequestContext,
  tournamentId: string,
  prefix: string,
  options: { limit: number; cursor?: string; filter?: (item: Item) => boolean },
): Promise<{ items: Item[]; nextCursor: string | null }> => {
  const partition = keys.tournamentLogPartition(tournamentId);
  let startSk = options.cursor ? decodeLogCursor(options.cursor, prefix) : undefined;
  const out: Item[] = [];
  for (;;) {
    const page = await ctx.deps.table.query({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': partition, ':prefix': prefix },
      ScanIndexForward: false,
      Limit: Math.max(options.limit * 2, 25),
      ...(startSk ? { ExclusiveStartKey: { PK: partition, SK: startSk } } : {}),
    });
    for (const item of page.items) {
      if (options.filter && !options.filter(item)) continue;
      out.push(item);
      if (out.length === options.limit) {
        const more = page.items.indexOf(item) < page.items.length - 1 || Boolean(page.lastKey);
        return { items: out, nextCursor: more ? encodeLogCursor(String(item.SK)) : null };
      }
    }
    if (!page.lastKey) return { items: out, nextCursor: null };
    startSk = String(page.lastKey.SK);
  }
};

const encodeLogCursor = (sk: string): string => Buffer.from(JSON.stringify({ sk })).toString('base64url');

const decodeLogCursor = (cursor: string, prefix: string): string => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { sk?: unknown };
    if (typeof parsed.sk === 'string' && parsed.sk.startsWith(prefix) && parsed.sk.length < 200) return parsed.sk;
  } catch {
    // fall through to the 400 below
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

/** AuditLog view; actor names are resolved from the user profiles (volunteer sessions show as Volunteer, partner keys as Partner integration). */
export const auditPageToApi = async (ctx: RequestContext, items: readonly Item[]): Promise<Schema<'AuditLog'>[]> => {
  const userIds = [...new Set(items.map((i) => String(i.actorId)).filter((a) => !a.startsWith('vol:') && !a.startsWith('sub:') && !a.startsWith(PARTNER_ACTOR_PREFIX) && a !== 'anonymous'))];
  const users = await ctx.deps.repos.users.getUsers(userIds);
  return items.map((i) => {
    const actorId = String(i.actorId);
    const actorName = actorId.startsWith('vol:') ? 'Volunteer' : actorId.startsWith(PARTNER_ACTOR_PREFIX) ? 'Partner integration' : (users.get(actorId)?.displayName ?? 'Unknown');
    return {
      id: String(i.id),
      tournamentId: String(i.tournamentId),
      actorId,
      actorName,
      actorRole: String(i.actorRole),
      action: i.action as Schema<'AuditAction'>,
      entityType: i.entityType as Schema<'AuditEntityType'>,
      entityId: String(i.entityId),
      description: String(i.description ?? ''),
      ...(i.metadata ? { metadata: i.metadata as Record<string, unknown> } : {}),
      createdAt: String(i.createdAt),
    };
  });
};

// ------------------------------------------------------------------ alerts

export const alertToApi = (i: Item): Schema<'LiveOpsAlert'> => {
  const view: Record<string, unknown> = {
    id: i.id,
    tournamentId: i.tournamentId,
    severity: i.severity,
    category: i.category,
    title: i.title,
    status: i.status,
    createdAt: i.createdAt,
  };
  for (const field of ['message', 'details', 'acknowledgedBy', 'acknowledgedAt', 'resolvedBy', 'resolvedAt']) if (i[field] !== undefined && i[field] !== null) view[field] = i[field];
  return view as Schema<'LiveOpsAlert'>;
};
