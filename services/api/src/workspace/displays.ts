// Venue displays (spec 01 section 3a): a TV board, overlay or OBS source proves itself with an organizer-issued key
// and gets live scores on every tournament. The key is `cmdk1_<displayId>.<secret>`, the secret 32 random bytes; the
// item keeps SHA-256(secret) only. A counter item holds the active count so concurrent creates cannot pass the free
// limit.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Schema } from '@courtmastr/api-types';
import { ID_PATTERN, keys } from '../data/keys';
import type { Table } from '../data/table';

export const DISPLAY_KEY_PREFIX = 'cmdk1_';
/** Open connections per display (spec x-websocket limits.maxConnectionsPerDisplay): one OBS machine runs several sources. */
export const MAX_CONNECTIONS_PER_DISPLAY = 4;
const MAX_KEY_LENGTH = 128;

export interface DisplayRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly label: string;
  readonly keyHash: string;
  readonly createdBy?: string;
  readonly createdAt: string;
  readonly revokedAt?: string;
}

export const hashDisplaySecret = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export const newDisplayKey = (displayId: string): { key: string; keyHash: string } => {
  const secret = randomBytes(32).toString('base64url');
  return { key: `${DISPLAY_KEY_PREFIX}${displayId}.${secret}`, keyHash: hashDisplaySecret(secret) };
};

export const parseDisplayKey = (key: string): { displayId: string; secret: string } | null => {
  if (key.length > MAX_KEY_LENGTH || !key.startsWith(DISPLAY_KEY_PREFIX)) return null;
  const [displayId, secret, ...rest] = key.slice(DISPLAY_KEY_PREFIX.length).split('.');
  if (rest.length > 0 || !displayId || !secret || !ID_PATTERN.test(displayId)) return null;
  return { displayId, secret };
};

const strip = (item: Record<string, unknown>): DisplayRecord => {
  const { PK: _pk, SK: _sk, type: _t, ...rest } = item;
  return rest as unknown as DisplayRecord;
};

export const listDisplayRecords = async (table: Table, tournamentId: string): Promise<DisplayRecord[]> =>
  (
    await table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':p': keys.displayPrefix },
      ConsistentRead: true,
    })
  )
    .filter((i) => i.type === 'Display')
    .map(strip)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

export const getDisplay = async (table: Table, tournamentId: string, displayId: string): Promise<DisplayRecord | null> => {
  const item = await table.get(keys.display(tournamentId, displayId), { consistent: true });
  return item?.type === 'Display' ? strip(item) : null;
};

export const activeDisplayIds = async (table: Table, tournamentId: string): Promise<Set<string>> =>
  new Set((await listDisplayRecords(table, tournamentId)).filter((d) => !d.revokedAt).map((d) => d.id));

/** The active display of `tournamentId` that `key` belongs to, or null (wrong tournament, wrong secret, revoked). */
export const verifyDisplayKey = async (table: Table, tournamentId: string, key: string): Promise<DisplayRecord | null> => {
  const parsed = parseDisplayKey(key);
  if (!parsed) return null;
  const display = await getDisplay(table, tournamentId, parsed.displayId);
  if (!display || display.revokedAt) return null;
  const given = Buffer.from(hashDisplaySecret(parsed.secret), 'hex');
  const stored = Buffer.from(display.keyHash, 'hex');
  return given.length === stored.length && timingSafeEqual(given, stored) ? display : null;
};

export const displayToApi = (d: DisplayRecord): Schema<'Display'> => ({
  id: d.id,
  label: d.label,
  active: !d.revokedAt,
  ...(d.createdBy ? { createdBy: d.createdBy } : {}),
  createdAt: d.createdAt,
  ...(d.revokedAt ? { revokedAt: d.revokedAt } : {}),
});
