// @vitest-environment node
// Behavior tests for the fake. With DDB_ENDPOINT set (e.g. http://localhost:8000 for DynamoDB Local) the same
// assertions run against the real engine, which is how the fake's fidelity is checked.
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeDocumentClient } from '../src';

interface Sender {
  send(command: object): Promise<unknown>;
}

const endpoint = process.env.DDB_ENDPOINT;
const TABLE = `fake-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const makeClient = (): Sender => {
  if (!endpoint) return createFakeDocumentClient();
  const raw = new DynamoDBClient({ endpoint, region: 'local', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
  return DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } }) as unknown as Sender;
};

const client = makeClient();
const send = <T>(command: object): Promise<T> => client.send(command) as Promise<T>;

const errorName = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'none';
  } catch (err) {
    return (err as Error).name;
  }
};

describe(`ddb-local-fake (${endpoint ? `DynamoDB Local at ${endpoint}` : 'in-process fake'})`, () => {
  beforeAll(async () => {
    await send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
          { AttributeName: 'GSI1PK', AttributeType: 'S' },
          { AttributeName: 'GSI1SK', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'GSI1',
            KeySchema: [
              { AttributeName: 'GSI1PK', KeyType: 'HASH' },
              { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['name'] },
          },
        ],
      }),
    );
  });

  afterAll(async () => {
    await send(new DeleteTableCommand({ TableName: TABLE }));
  });

  it('puts conditionally and reads back', async () => {
    const put = (): Promise<unknown> =>
      send(new PutCommand({ TableName: TABLE, Item: { PK: 'A', SK: '1', n: 1 }, ConditionExpression: 'attribute_not_exists(PK)' }));
    await put();
    expect(await errorName(put())).toBe('ConditionalCheckFailedException');
    const got = await send<{ Item?: Record<string, unknown> }>(new GetCommand({ TableName: TABLE, Key: { PK: 'A', SK: '1' } }));
    expect(got.Item).toEqual({ PK: 'A', SK: '1', n: 1 });
  });

  it('applies SET/ADD/REMOVE with if_not_exists and conditions', async () => {
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'U', SK: '1', ver: 1, gone: 'x', nested: { a: 1 } } }));
    const result = await send<{ Attributes: Record<string, unknown> }>(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: 'U', SK: '1' },
        UpdateExpression: 'SET #ver = #ver + :one, #c = if_not_exists(#c, :zero) + :one, #nested.#b = :two REMOVE #gone ADD #n :one',
        ConditionExpression: '#ver = :expected AND attribute_exists(PK)',
        ExpressionAttributeNames: { '#ver': 'ver', '#c': 'c', '#gone': 'gone', '#n': 'n', '#nested': 'nested', '#b': 'b' },
        ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':two': 2, ':expected': 1 },
        ReturnValues: 'ALL_NEW',
      }),
    );
    expect(result.Attributes).toEqual({ PK: 'U', SK: '1', ver: 2, c: 1, n: 1, nested: { a: 1, b: 2 } });
    const stale = send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: 'U', SK: '1' },
        UpdateExpression: 'SET #ver = :v',
        ConditionExpression: '#ver = :expected',
        ExpressionAttributeNames: { '#ver': 'ver' },
        ExpressionAttributeValues: { ':v': 9, ':expected': 1 },
      }),
    );
    expect(await errorName(stale)).toBe('ConditionalCheckFailedException');
  });

  it('rejects unused expression attribute values and key updates', async () => {
    const unused = send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: 'U', SK: '1' },
        UpdateExpression: 'SET a = :a',
        ExpressionAttributeValues: { ':a': 1, ':b': 2 },
      }),
    );
    expect(await errorName(unused)).toBe('ValidationException');
    const keyUpdate = send(
      new UpdateCommand({ TableName: TABLE, Key: { PK: 'U', SK: '1' }, UpdateExpression: 'SET SK = :a', ExpressionAttributeValues: { ':a': '2' } }),
    );
    expect(await errorName(keyUpdate)).toBe('ValidationException');
  });

  it('queries with begins_with, order, limit, pagination and filters', async () => {
    for (const sk of ['M#3', 'M#1', 'M#2', 'X#1']) {
      await send(new PutCommand({ TableName: TABLE, Item: { PK: 'Q', SK: sk, keep: sk !== 'M#2' } }));
    }
    const page1 = await send<{ Items: { SK: string }[]; LastEvaluatedKey?: Record<string, unknown> }>(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)',
        ExpressionAttributeValues: { ':pk': 'Q', ':p': 'M#' },
        ScanIndexForward: false,
        Limit: 2,
      }),
    );
    expect(page1.Items.map((i) => i.SK)).toEqual(['M#3', 'M#2']);
    const page2 = await send<{ Items: { SK: string }[]; LastEvaluatedKey?: Record<string, unknown> }>(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)',
        ExpressionAttributeValues: { ':pk': 'Q', ':p': 'M#' },
        ScanIndexForward: false,
        Limit: 2,
        ExclusiveStartKey: page1.LastEvaluatedKey,
      }),
    );
    expect(page2.Items.map((i) => i.SK)).toEqual(['M#1']);
    const filtered = await send<{ Items: { SK: string }[] }>(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: '#keep = :t',
        ExpressionAttributeNames: { '#keep': 'keep' },
        ExpressionAttributeValues: { ':pk': 'Q', ':t': true },
      }),
    );
    expect(filtered.Items.map((i) => i.SK)).toEqual(['M#1', 'M#3', 'X#1']);
  });

  it('serves sparse GSIs with the declared projection', async () => {
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'G', SK: '1', GSI1PK: 'IDX', GSI1SK: 'b', name: 'B', secret: 's' } }));
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'G', SK: '2', GSI1PK: 'IDX', GSI1SK: 'a', name: 'A', secret: 's' } }));
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'G', SK: '3', name: 'not indexed' } }));
    const result = await send<{ Items: Record<string, unknown>[] }>(
      new QueryCommand({ TableName: TABLE, IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk', ExpressionAttributeValues: { ':pk': 'IDX' } }),
    );
    expect(result.Items).toEqual([
      { PK: 'G', SK: '2', GSI1PK: 'IDX', GSI1SK: 'a', name: 'A' },
      { PK: 'G', SK: '1', GSI1PK: 'IDX', GSI1SK: 'b', name: 'B' },
    ]);
  });

  it('commits transactions all-or-nothing and reports cancellation reasons', async () => {
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'T', SK: 'exists' } }));
    let reasons: { Code: string }[] = [];
    try {
      await send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: TABLE, Item: { PK: 'T', SK: 'new' } } },
            { ConditionCheck: { TableName: TABLE, Key: { PK: 'T', SK: 'exists' }, ConditionExpression: 'attribute_not_exists(PK)' } },
          ],
        }),
      );
    } catch (err) {
      expect((err as Error).name).toBe('TransactionCanceledException');
      reasons = (err as { CancellationReasons: { Code: string }[] }).CancellationReasons;
    }
    expect(reasons.map((r) => r.Code)).toEqual(['None', 'ConditionalCheckFailed']);
    const missing = await send<{ Item?: unknown }>(new GetCommand({ TableName: TABLE, Key: { PK: 'T', SK: 'new' } }));
    expect(missing.Item).toBeUndefined();

    await send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: { PK: 'T', SK: 'new' } } },
          { Delete: { TableName: TABLE, Key: { PK: 'T', SK: 'exists' }, ConditionExpression: 'attribute_exists(PK)' } },
          {
            Update: {
              TableName: TABLE,
              Key: { PK: 'T', SK: 'counter' },
              UpdateExpression: 'ADD #n :one',
              ExpressionAttributeNames: { '#n': 'n' },
              ExpressionAttributeValues: { ':one': 1 },
            },
          },
        ],
      }),
    );
    const batch = await send<{ Responses: Record<string, { SK: string }[]> }>(
      new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: [{ PK: 'T', SK: 'new' }, { PK: 'T', SK: 'exists' }, { PK: 'T', SK: 'counter' }] } } }),
    );
    expect(batch.Responses[TABLE].map((i) => i.SK).sort()).toEqual(['counter', 'new']);

    const twice = send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: { PK: 'T', SK: 'dup' } } },
          { Delete: { TableName: TABLE, Key: { PK: 'T', SK: 'dup' } } },
        ],
      }),
    );
    expect(await errorName(twice)).toBe('ValidationException');
  });

  it('deletes conditionally', async () => {
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'D', SK: '1', role: 'a' } }));
    const wrong = send(
      new DeleteCommand({ TableName: TABLE, Key: { PK: 'D', SK: '1' }, ConditionExpression: '#r = :r', ExpressionAttributeNames: { '#r': 'role' }, ExpressionAttributeValues: { ':r': 'b' } }),
    );
    expect(await errorName(wrong)).toBe('ConditionalCheckFailedException');
    await send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'D', SK: '1' } }));
  });
  it('batch-writes puts and deletes, and rejects duplicates and oversized batches', async () => {
    await send(new PutCommand({ TableName: TABLE, Item: { PK: 'BW', SK: 'old' } }));
    await send(
      new BatchWriteCommand({
        RequestItems: {
          [TABLE]: [
            { PutRequest: { Item: { PK: 'BW', SK: 'a', n: 1 } } },
            { PutRequest: { Item: { PK: 'BW', SK: 'b', n: 2 } } },
            { DeleteRequest: { Key: { PK: 'BW', SK: 'old' } } },
          ],
        },
      }),
    );
    const out = await send<{ Items: Record<string, unknown>[] }>(
      new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': 'BW' }, ConsistentRead: true }),
    );
    expect(out.Items.map((i) => i.SK)).toEqual(['a', 'b']);
    const dup = send(
      new BatchWriteCommand({
        RequestItems: { [TABLE]: [{ PutRequest: { Item: { PK: 'BW', SK: 'a' } } }, { DeleteRequest: { Key: { PK: 'BW', SK: 'a' } } }] },
      }),
    );
    expect(await errorName(dup)).toBe('ValidationException');
    const tooMany = send(
      new BatchWriteCommand({
        RequestItems: { [TABLE]: Array.from({ length: 26 }, (_, i) => ({ PutRequest: { Item: { PK: 'BW', SK: `x${i}` } } })) },
      }),
    );
    expect(await errorName(tooMany)).toBe('ValidationException');
  });
});
