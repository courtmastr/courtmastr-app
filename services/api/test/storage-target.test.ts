// Guards the integration target: with DDB_ENDPOINT set, the harness must run on DynamoDB Local (not silently on the
// in-process fake), with the table and its GSIs created from table-schema.ts (DYNAMODB_DESIGN sections 0 and 2).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DescribeTableCommand, type DescribeTableCommandOutput } from '@aws-sdk/client-dynamodb';
import { tableDefinition } from '../src/data/table-schema';
import { startHarness, type Harness } from './support/harness';

describe('integration storage target', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness();
  });

  afterAll(async () => {
    await h.close();
  });

  it('uses DynamoDB Local exactly when DDB_ENDPOINT is set', () => {
    expect(h.runtime.storage).toBe(process.env.DDB_ENDPOINT ? 'dynamodb-local' : 'in-process-fake');
  });

  it('creates the table with the designed key schema and GSIs', async () => {
    const out = (await h.runtime.client.send(new DescribeTableCommand({ TableName: h.runtime.tableName }))) as DescribeTableCommandOutput;
    const expected = tableDefinition(h.runtime.tableName);
    expect(out.Table?.KeySchema).toEqual(expected.KeySchema);
    const names = (out.Table?.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName).sort();
    expect(names).toEqual((expected.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName).sort());
  });
});
