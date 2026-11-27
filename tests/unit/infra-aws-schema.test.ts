// @vitest-environment node
// Terraform (infra/terraform/aws) and the service code must describe the same table and stream filters: the table
// the local runner and the tests create (tableDefinition) is the one modules/dynamodb-table/schema.json deploys, and
// the event source mapping filters are exactly the item types the consumers handle.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { tableDefinition, TTL_ATTRIBUTE } from '@courtmastr/services-api';
import { PROJECTED_TYPES } from '@courtmastr/services-projector';
import { BROADCAST_TYPES, PUSH_TYPES } from '@courtmastr/services-realtime';
import { describe, expect, it } from 'vitest';

const MODULES = path.resolve(__dirname, '..', '..', 'infra', 'terraform', 'aws', 'modules');

interface SchemaJson {
  hashKey: string;
  rangeKey: string;
  attributes: string[];
  globalSecondaryIndexes: { name: string; hashKey: string; rangeKey: string; projectionType: string; nonKeyAttributes: string[] }[];
  ttlAttribute: string;
  streamViewType: string;
}

const schema = JSON.parse(readFileSync(path.join(MODULES, 'dynamodb-table', 'schema.json'), 'utf8')) as SchemaJson;
const filters = JSON.parse(readFileSync(path.join(MODULES, 'courtmastr', 'stream-filters.json'), 'utf8')) as { projector: string[]; broadcaster: string[]; push: string[] };

describe('DynamoDB table: Terraform schema.json = tableDefinition', () => {
  const local = tableDefinition('t');

  it('has the same keys, attributes, TTL attribute and stream view', () => {
    expect(local.KeySchema).toEqual([
      { AttributeName: schema.hashKey, KeyType: 'HASH' },
      { AttributeName: schema.rangeKey, KeyType: 'RANGE' },
    ]);
    expect(local.AttributeDefinitions?.map((a) => [a.AttributeName, a.AttributeType])).toEqual(schema.attributes.map((name) => [name, 'S']));
    expect(TTL_ATTRIBUTE).toBe(schema.ttlAttribute);
    expect(local.StreamSpecification).toEqual({ StreamEnabled: true, StreamViewType: schema.streamViewType });
    expect(local.BillingMode).toBe('PAY_PER_REQUEST');
  });

  it('has the same GSIs and projections (GSI3 cannot return contact fields, SEC-09)', () => {
    const fromTerraform = schema.globalSecondaryIndexes.map((g) => ({
      IndexName: g.name,
      KeySchema: [
        { AttributeName: g.hashKey, KeyType: 'HASH' },
        { AttributeName: g.rangeKey, KeyType: 'RANGE' },
      ],
      Projection: g.projectionType === 'INCLUDE' ? { ProjectionType: 'INCLUDE', NonKeyAttributes: g.nonKeyAttributes } : { ProjectionType: g.projectionType },
    }));
    expect(local.GlobalSecondaryIndexes).toEqual(fromTerraform);
    const gsi3 = schema.globalSecondaryIndexes.find((g) => g.name === 'GSI3');
    expect(gsi3?.nonKeyAttributes).not.toContain('email');
    expect(gsi3?.nonKeyAttributes).not.toContain('phone');
  });
});

describe('Stream event filters: Terraform stream-filters.json = the consumers', () => {
  it('projector filter is PROJECTED_TYPES', () => {
    expect([...filters.projector].sort()).toEqual([...PROJECTED_TYPES].sort());
  });

  it('broadcaster filter is BROADCAST_TYPES', () => {
    expect([...filters.broadcaster].sort()).toEqual([...BROADCAST_TYPES].sort());
  });

  it('push filter is PUSH_TYPES', () => {
    expect([...filters.push].sort()).toEqual([...PUSH_TYPES].sort());
  });
});
