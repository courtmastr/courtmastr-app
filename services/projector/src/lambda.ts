// AWS Lambda entry: DynamoDB Streams (NEW_AND_OLD_IMAGES, batching window 5 s, event filter on PROJECTED_TYPES)
// -> one rebuild per tournament in the batch -> S3 public/* (PUBLIC_BUCKET).
import { connectDynamo, createLogger, Table } from '@courtmastr/services-api';
import { Projector } from './projector';
import { S3PublicStore } from './store';
import { changesOf, type DynamoStreamEvent } from './stream';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let projector: Projector | undefined;

export const handler = async (event: DynamoStreamEvent): Promise<void> => {
  projector ??= new Projector({
    table: new Table(connectDynamo({ region: process.env.AWS_REGION }).client, required('TABLE_NAME')),
    store: new S3PublicStore(required('PUBLIC_BUCKET')),
    logger: createLogger({ serviceName: 'courtmastr-projector' }),
  });
  await projector.handleBatch(changesOf(event));
};
