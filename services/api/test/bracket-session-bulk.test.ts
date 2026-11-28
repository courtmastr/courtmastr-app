// @vitest-environment node
// Bulk (leased) flushes of a bracket scope: a foreseeable finalize failure (a caller item whose condition fails,
// e.g. the category changed concurrently) must be detected before any batch write, so nothing is half-written and
// the scope is not left leased.
import { BracketsManager } from 'brackets-manager';
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import { describe, expect, it } from 'vitest';
import { bracketKeys, scopeOf } from '../src/data/bracket/scope';
import { keys } from '../src/data/keys';
import { ensureTable, Table } from '../src/data/table';
import { BracketSession } from '../src/matches/bracket-session';

const T = 'T1';
const NOW = '2026-11-26T12:00:00.000Z';

const setup = async (): Promise<{ table: Table; scope: string }> => {
  const client = createFakeDocumentClient();
  await ensureTable(client, 'bulk');
  return { table: new Table(client, 'bulk'), scope: scopeOf('c1') };
};

const generate = async (session: BracketSession, players: number): Promise<void> => {
  const storage = session.store.asCrud();
  await storage.insert('participant', Array.from({ length: players }, (_, i) => ({ id: i + 1, tournament_id: 'c1', name: `reg${i + 1}` })) as never);
  await new BracketsManager(storage).create.stage({
    tournamentId: 'c1',
    name: 'SE',
    type: 'single_elimination',
    seedingIds: Array.from({ length: players }, (_, i) => i + 1),
    settings: { seedOrdering: ['inner_outer'] },
  });
};

const scopeItems = async (table: Table): Promise<number> =>
  (await table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.bracketPartition(T) }, ConsistentRead: true })).length;

describe('BracketSession bulk commit', () => {
  it('writes nothing and keeps no lease when a caller item would fail at finalize', async () => {
    const { table, scope } = await setup();
    const session = await BracketSession.load(table, T, scope);
    await generate(session, 32);
    const failure = new Error('CATEGORY_CHANGED');
    await expect(
      session.commit({
        now: NOW,
        opId: 'op1',
        bulk: true,
        decorate: (tx) => {
          tx.update({ PK: `TOURN#${T}`, SK: 'CATEGORY#c1' }, 'SET #ver = #ver + :one', { condition: '#ver = :expected', names: { '#ver': 'ver' }, values: { ':one': 1, ':expected': 7 } }, () => failure);
        },
      }),
    ).rejects.toBe(failure);
    expect(await scopeItems(table)).toBe(0);

    // The scope is still free: the same generation commits on the next attempt.
    const retry = await BracketSession.load(table, T, scope);
    retry.assertReady(NOW);
    await generate(retry, 32);
    await retry.commit({ now: NOW, opId: 'op2', bulk: true });
    const loaded = await BracketSession.load(table, T, scope);
    expect(loaded.meta?.state).toBe('ready');
    expect(loaded.meta?.lock).toBeUndefined();
    expect(loaded.store.records('match')).toHaveLength(31);
  });

  it('still refuses a scope leased by another operation', async () => {
    const { table, scope } = await setup();
    const first = await BracketSession.load(table, T, scope);
    await generate(first, 8);
    await first.commit({ now: NOW, opId: 'op1' });
    const a = await BracketSession.load(table, T, scope);
    const b = await BracketSession.load(table, T, scope);
    await table.update({
      Key: { ...bracketKeys.meta(T, scope) },
      UpdateExpression: 'SET #lock = :lock, #state = :g',
      ExpressionAttributeNames: { '#lock': 'lock', '#state': 'state' },
      ExpressionAttributeValues: { ':lock': { opId: 'other', leaseUntil: '2026-11-26T13:00:00.000Z' }, ':g': 'generating' },
    });
    for (const session of [a, b]) {
      session.store.delete('match_game');
      await expect(session.commit({ now: NOW, opId: 'mine', bulk: true })).rejects.toMatchObject({ code: 'BRACKET_BUSY' });
    }
  });
});

describe('BracketSession commit sizing', () => {
  it('falls back to bulk mode when the caller items exceed the transactional reserve', async () => {
    const { table, scope } = await setup();
    const first = await BracketSession.load(table, T, scope);
    await generate(first, 8);
    await first.commit({ now: NOW, opId: 'op1' });

    // A small bracket change, but the caller adds more items than the 12-item reserve leaves room for (a correction
    // that cascades through many downstream matches releases one court per reset match).
    const session = await BracketSession.load(table, T, scope);
    const record = session.store.records('match')[0];
    session.store.update('match', record.id, { ...record, child_count: 3 });
    await session.commit({
      now: NOW,
      opId: 'op2',
      decorate: (tx) => {
        for (let i = 0; i < 99; i += 1) tx.put({ PK: `TOURN#${T}#LOG`, SK: `AUDIT#${i}`, type: 'Audit' }, { condition: 'attribute_not_exists(PK)' });
      },
    });
    const loaded = await BracketSession.load(table, T, scope);
    expect(loaded.meta?.state).toBe('ready');
    expect(loaded.meta?.lock).toBeUndefined();
    expect(loaded.version).toBe(2);
    expect(loaded.store.records('match').find((m) => m.id === record.id)?.child_count).toBe(3);
    expect(await table.get({ PK: `TOURN#${T}#LOG`, SK: 'AUDIT#98' })).toBeDefined();
  });
});
