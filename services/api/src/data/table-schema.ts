// Table and index definition from DYNAMODB_DESIGN.md sections 0 and 2. Used by the local runner and the tests to
// bootstrap DynamoDB Local (or the in-process fake). The deployed table comes from the Terraform dynamodb-table module
// (infra/terraform/aws/modules/dynamodb-table/schema.json); tests/unit/infra-aws-schema.test.ts fails when the two
// differ, so change both together.
import type { CreateTableCommandInput } from '@aws-sdk/client-dynamodb';

const stringAttributes = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK'];

export const tableDefinition = (tableName: string): CreateTableCommandInput => ({
  TableName: tableName,
  BillingMode: 'PAY_PER_REQUEST',
  AttributeDefinitions: stringAttributes.map((AttributeName) => ({ AttributeName, AttributeType: 'S' })),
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
      Projection: { ProjectionType: 'ALL' },
    },
    {
      IndexName: 'GSI2',
      KeySchema: [
        { AttributeName: 'GSI2PK', KeyType: 'HASH' },
        { AttributeName: 'GSI2SK', KeyType: 'RANGE' },
      ],
      Projection: { ProjectionType: 'ALL' },
    },
    {
      IndexName: 'GSI3',
      KeySchema: [
        { AttributeName: 'GSI3PK', KeyType: 'HASH' },
        { AttributeName: 'GSI3SK', KeyType: 'RANGE' },
      ],
      // The directory index physically cannot return email or phone (SEC-09).
      Projection: {
        ProjectionType: 'INCLUDE',
        NonKeyAttributes: ['firstName', 'lastName', 'isVerified', 'identityStatus', 'mergedIntoPlayerId', 'type'],
      },
    },
  ],
  StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
});

/** TTL attribute (epoch seconds) on idempotency records, rate counters, sessions and other expiring items. */
export const TTL_ATTRIBUTE = 'expiresAt';
