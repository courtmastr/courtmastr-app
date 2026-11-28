// @vitest-environment node
// The fake's DynamoDB Streams emulation (NEW_AND_OLD_IMAGES change feed) that the local stream pump replays.
import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DeleteCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeDocumentClient, type FakeDocumentClient } from '../src';

const TABLE = 'stream-test';
let client: FakeDocumentClient;

beforeEach(async () => {
  client = createFakeDocumentClient();
  await client.send(
    new CreateTableCommand({
      TableName: TABLE,
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
});

describe('change feed', () => {
  it('records INSERT, MODIFY and REMOVE with both images, in commit order', async () => {
    await client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'A', SK: '1', n: 1 } }));
    await client.send(new UpdateCommand({ TableName: TABLE, Key: { PK: 'A', SK: '1' }, UpdateExpression: 'SET n = :two', ExpressionAttributeValues: { ':two': 2 } }));
    await client.send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'A', SK: '1' } }));
    const records = client.changeFeed(TABLE).read();
    expect(records.map((r) => r.eventName)).toEqual(['INSERT', 'MODIFY', 'REMOVE']);
    expect(records[0].newImage).toEqual({ PK: 'A', SK: '1', n: 1 });
    expect(records[0].oldImage).toBeUndefined();
    expect(records[1]).toMatchObject({ oldImage: { n: 1 }, newImage: { n: 2 }, keys: { PK: 'A', SK: '1' } });
    expect(records[2].newImage).toBeUndefined();
    expect(records[2].oldImage).toEqual({ PK: 'A', SK: '1', n: 2 });
    const sequences = records.map((r) => r.sequenceNumber);
    expect([...sequences].sort()).toEqual(sequences);
  });

  it('emits nothing for a write that changes nothing, a failed condition or a delete of a missing item', async () => {
    await client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'A', SK: '1', n: 1 } }));
    await client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'A', SK: '1', n: 1 } }));
    await client.send(new DeleteCommand({ TableName: TABLE, Key: { PK: 'missing', SK: '1' } }));
    await expect(client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'A', SK: '1', n: 9 }, ConditionExpression: 'attribute_not_exists(PK)' }))).rejects.toThrow();
    expect(client.changeFeed(TABLE).read()).toHaveLength(1);
  });

  it('emits one record per changed item of a transaction and nothing for a cancelled one', async () => {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: { PK: 'T', SK: '1' } } },
          { Put: { TableName: TABLE, Item: { PK: 'T', SK: '2' } } },
          { ConditionCheck: { TableName: TABLE, Key: { PK: 'T', SK: '3' }, ConditionExpression: 'attribute_not_exists(PK)' } },
        ],
      }),
    );
    await expect(
      client.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: TABLE, Item: { PK: 'T', SK: '4' } } },
            { ConditionCheck: { TableName: TABLE, Key: { PK: 'T', SK: '1' }, ConditionExpression: 'attribute_not_exists(PK)' } },
          ],
        }),
      ),
    ).rejects.toThrow();
    await client.send(new BatchWriteCommand({ RequestItems: { [TABLE]: [{ DeleteRequest: { Key: { PK: 'T', SK: '2' } } }, { PutRequest: { Item: { PK: 'T', SK: '5' } } }] } }));
    expect(client.changeFeed(TABLE).read().map((r) => `${r.eventName}:${String(r.keys.SK)}`)).toEqual(['INSERT:1', 'INSERT:2', 'REMOVE:2', 'INSERT:5']);
  });

  it('reads after a checkpoint, with a limit, and wakes listeners on append', async () => {
    const feed = client.changeFeed(TABLE);
    let wakes = 0;
    const stop = feed.onAppend(() => {
      wakes += 1;
    });
    for (let i = 0; i < 5; i += 1) await client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'P', SK: String(i) } }));
    stop();
    await client.send(new PutCommand({ TableName: TABLE, Item: { PK: 'P', SK: 'late' } }));
    expect(wakes).toBe(5);
    const first = feed.read(undefined, 2);
    expect(first.map((r) => r.keys.SK)).toEqual(['0', '1']);
    expect(feed.read(first[1].sequenceNumber).map((r) => r.keys.SK)).toEqual(['2', '3', '4', 'late']);
    expect(feed.read(feed.latestSequence)).toEqual([]);
  });
});
