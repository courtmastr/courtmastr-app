// Table.batchGet: chunks of 100 keys run in parallel up to BATCH_GET_CONCURRENCY, and unprocessed keys still retry.
import { describe, expect, it } from 'vitest';
import { BATCH_GET_CONCURRENCY, Table } from '../src/data/table';

interface BatchInput {
  input: { RequestItems: Record<string, { Keys: { PK: string; SK: string }[] }> };
}

const keysOf = (n: number): { PK: string; SK: string }[] =>
  Array.from({ length: n }, (_, i) => ({ PK: 'P#1', SK: `S#${i}` }));

describe('Table.batchGet', () => {
  it('runs chunks in parallel, capped, and returns every item', async () => {
    let inFlight = 0;
    let peak = 0;
    const client = {
      send: async (cmd: unknown): Promise<unknown> => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        const keys = (cmd as BatchInput).input.RequestItems.t.Keys;
        return { Responses: { t: keys.map((k) => ({ ...k })) } };
      },
    };
    const items = await new Table(client as never, 't').batchGet(keysOf(950));
    expect(items).toHaveLength(950);
    expect(peak).toBe(BATCH_GET_CONCURRENCY);
  });

  it('retries unprocessed keys within a chunk', async () => {
    let calls = 0;
    const client = {
      send: async (cmd: unknown): Promise<unknown> => {
        calls += 1;
        const keys = (cmd as BatchInput).input.RequestItems.t.Keys;
        if (calls === 1) return { Responses: { t: keys.slice(0, 2) }, UnprocessedKeys: { t: { Keys: keys.slice(2) } } };
        return { Responses: { t: keys } };
      },
    };
    const items = await new Table(client as never, 't').batchGet(keysOf(5));
    expect(items).toHaveLength(5);
    expect(calls).toBe(2);
  });
});
