// AWS Lambda entry: DynamoDB Streams (NEW_AND_OLD_IMAGES, batching window 5 s, event filter on PROJECTED_TYPES)
// -> one rebuild per tournament in the batch -> S3 public/* (PUBLIC_BUCKET). The event source mapping must set
// FunctionResponseTypes [ReportBatchItemFailures], BisectBatchOnFunctionError, MaximumRetryAttempts 3 and an SQS
// on-failure destination (ADR-001 4.5): a failing tournament is reported, not thrown, so it cannot block the shard.
import { beginInvocation, connectDynamo, createLogger, metricsFromEnv, Table } from '@courtmastr/services-api';
import { Projector } from './projector';
import { S3PublicStore } from './store';
import { batchItemFailures, changesOf, type DynamoStreamEvent, type StreamBatchResponse } from './stream';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
};

let projector: Projector | undefined;

export const handler = async (event: DynamoStreamEvent, context?: { readonly awsRequestId?: string }): Promise<StreamBatchResponse> => {
  beginInvocation(context);
  projector ??= new Projector({
    table: new Table(connectDynamo({ region: process.env.AWS_REGION }).client, required('TABLE_NAME')),
    store: new S3PublicStore(required('PUBLIC_BUCKET')),
    logger: createLogger({ serviceName: 'courtmastr-projector' }),
    metrics: metricsFromEnv(process.env),
  });
  const { failed } = await projector.handleBatchIsolated(changesOf(event));
  return batchItemFailures(failed);
};
