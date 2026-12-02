// Table access over the AWS SDK v3 DocumentClient. Repositories use this facade; it accepts any client with the
// DocumentClient `send(command)` surface: the real DynamoDBDocumentClient (AWS or DynamoDB Local via DDB_ENDPOINT)
// or the in-process @courtmastr/ddb-local-fake.
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, type DescribeTableCommandOutput } from '@aws-sdk/client-dynamodb';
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
  type BatchGetCommandOutput,
  type BatchWriteCommandOutput,
  type DeleteCommandInput,
  type GetCommandOutput,
  type PutCommandInput,
  type QueryCommandInput,
  type QueryCommandOutput,
  type TransactWriteCommandInput,
  type UpdateCommandInput,
  type UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import type { TableKey } from './keys';
import { tableDefinition } from './table-schema';

/** Parallel BatchGetItem chunks (100 keys each). Kept low so a big read does not exhaust on-demand burst capacity. */
export const BATCH_GET_CONCURRENCY = 4;

export type Item = Record<string, unknown>;

/** The DocumentClient surface the data layer needs. */
export interface DocumentSender {
  send(command: object): Promise<unknown>;
}

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** Condition failures surface with the AWS error names; callers match on these. */
export const isConditionalCheckFailed = (err: unknown): boolean => (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';
export const isTransactionCanceled = (err: unknown): err is { name: string; CancellationReasons?: { Code?: string }[] } =>
  (err as { name?: string } | null)?.name === 'TransactionCanceledException';

export interface QueryPage {
  readonly items: Item[];
  readonly lastKey?: Record<string, unknown>;
}

export class Table {
  constructor(
    readonly client: DocumentSender,
    readonly name: string,
  ) {}

  async get(key: TableKey, options: { consistent?: boolean } = {}): Promise<Item | undefined> {
    const out = (await this.client.send(new GetCommand({ TableName: this.name, Key: { ...key }, ConsistentRead: options.consistent }))) as GetCommandOutput;
    return out.Item;
  }

  async put(input: Omit<PutCommandInput, 'TableName'>): Promise<void> {
    await this.client.send(new PutCommand({ ...input, TableName: this.name }));
  }

  async update(input: Omit<UpdateCommandInput, 'TableName'>): Promise<Item | undefined> {
    const out = (await this.client.send(new UpdateCommand({ ...input, TableName: this.name }))) as UpdateCommandOutput;
    return out.Attributes;
  }

  async delete(input: Omit<DeleteCommandInput, 'TableName'>): Promise<void> {
    await this.client.send(new DeleteCommand({ ...input, TableName: this.name }));
  }

  async query(input: Omit<QueryCommandInput, 'TableName'>): Promise<QueryPage> {
    const out = (await this.client.send(new QueryCommand({ ...input, TableName: this.name }))) as QueryCommandOutput;
    return { items: out.Items ?? [], lastKey: out.LastEvaluatedKey };
  }

  /** Reads every page of a query (only for tournament-bounded partitions, DDB rule 0.6). */
  async queryAll(input: Omit<QueryCommandInput, 'TableName' | 'ExclusiveStartKey'>): Promise<Item[]> {
    const items: Item[] = [];
    let lastKey: Record<string, unknown> | undefined;
    do {
      const page = await this.query({ ...input, ExclusiveStartKey: lastKey });
      items.push(...page.items);
      lastKey = page.lastKey;
    } while (lastKey);
    return items;
  }

  /** BatchGetItem in chunks of 100, retrying unprocessed keys. Missing items are simply absent. */
  async batchGet(keys: readonly TableKey[], options: { consistent?: boolean } = {}): Promise<Item[]> {
    const unique = [...new Map(keys.map((k) => [`${k.PK}|${k.SK}`, k])).values()];
    const chunks: TableKey[][] = [];
    for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
    const fetchChunk = async (chunk: TableKey[]): Promise<Item[]> => {
      const got: Item[] = [];
      let pending: Record<string, unknown>[] = chunk.map((k) => ({ ...k }));
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        if (attempt > 5) throw new Error('BatchGet: unprocessed keys after retries');
        const out = (await this.client.send(
          new BatchGetCommand({ RequestItems: { [this.name]: { Keys: pending, ConsistentRead: options.consistent } } }),
        )) as BatchGetCommandOutput;
        got.push(...(out.Responses?.[this.name] ?? []));
        pending = (out.UnprocessedKeys?.[this.name]?.Keys as Record<string, unknown>[] | undefined) ?? [];
        if (pending.length > 0) await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 20));
      }
      return got;
    };
    // Chunks run BATCH_GET_CONCURRENCY at a time: a large org's player list no longer waits on each 100-key round trip.
    const items: Item[] = [];
    for (let i = 0; i < chunks.length; i += BATCH_GET_CONCURRENCY) {
      const results = await Promise.all(chunks.slice(i, i + BATCH_GET_CONCURRENCY).map(fetchChunk));
      for (const r of results) items.push(...r);
    }
    return items;
  }

  /**
   * BatchWriteItem in chunks of 25 (no conditions), retrying unprocessed requests. Only for the bulk bracket flush,
   * which holds the scope lease and writes deterministic keys, so a retry overwrites rather than duplicates (DDB 4.2).
   */
  async batchWrite(requests: readonly ({ put: Item } | { delete: TableKey })[]): Promise<void> {
    for (let i = 0; i < requests.length; i += 25) {
      let pending: Record<string, unknown>[] = requests
        .slice(i, i + 25)
        .map((r) => ('put' in r ? { PutRequest: { Item: r.put } } : { DeleteRequest: { Key: { ...r.delete } } }));
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        if (attempt > 5) throw new Error('BatchWrite: unprocessed items after retries');
        const out = (await this.client.send(new BatchWriteCommand({ RequestItems: { [this.name]: pending } }))) as BatchWriteCommandOutput;
        pending = (out.UnprocessedItems?.[this.name] as Record<string, unknown>[] | undefined) ?? [];
        if (pending.length > 0) await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 20));
      }
    }
  }

  async transactWrite(items: readonly TransactItem[]): Promise<void> {
    await this.client.send(new TransactWriteCommand({ TransactItems: [...items] }));
  }
}

export interface DynamoConnection {
  readonly client: DocumentSender;
  readonly endpoint?: string;
}

/** A DocumentClient for AWS (no endpoint) or DynamoDB Local (endpoint, with throwaway local credentials). */
export const connectDynamo = (options: { endpoint?: string; region?: string } = {}): DynamoConnection => {
  const raw = new DynamoDBClient(
    options.endpoint
      ? { endpoint: options.endpoint, region: options.region ?? 'local', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } }
      : { region: options.region },
  );
  const client = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
  return { client, endpoint: options.endpoint };
};

/** Creates the table with its GSIs if it does not exist (local runner and tests only; Terraform owns real tables). */
export const ensureTable = async (client: DocumentSender, tableName: string): Promise<'created' | 'exists'> => {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
    return 'exists';
  } catch (err) {
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
  }
  await client.send(new CreateTableCommand(tableDefinition(tableName)));
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const out = (await client.send(new DescribeTableCommand({ TableName: tableName }))) as DescribeTableCommandOutput;
    if (out.Table?.TableStatus === 'ACTIVE') return 'created';
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Table ${tableName} did not become ACTIVE`);
};
