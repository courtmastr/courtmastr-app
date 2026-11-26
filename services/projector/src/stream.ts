// DynamoDB Streams records -> TableChange. The stream images arrive in DynamoDB JSON; a small decoder unmarshalls
// them (@aws-sdk/util-dynamodb is not an approved direct dependency, ADR-001 4.2).
import type { TableChange } from './projector';

/** The parts of a DynamoDB Streams Lambda event the projector reads. */
export interface DynamoStreamEvent {
  readonly Records: readonly {
    readonly eventName?: string;
    readonly dynamodb?: {
      readonly Keys?: Record<string, unknown>;
      readonly NewImage?: Record<string, unknown>;
      readonly OldImage?: Record<string, unknown>;
    };
  }[];
}

type AttributeValue = Record<string, unknown>;

/** Decodes one DynamoDB JSON attribute value (S, N, BOOL, NULL, M, L, SS, NS, B, BS). */
export const fromAttributeValue = (value: AttributeValue): unknown => {
  const [[tag, inner]] = Object.entries(value) as [string, unknown][];
  switch (tag) {
    case 'S':
    case 'B':
      return inner;
    case 'N':
      return Number(inner);
    case 'BOOL':
      return Boolean(inner);
    case 'NULL':
      return null;
    case 'M':
      return unmarshall(inner as Record<string, AttributeValue>);
    case 'L':
      return (inner as AttributeValue[]).map(fromAttributeValue);
    case 'SS':
    case 'BS':
      return new Set(inner as string[]);
    case 'NS':
      return new Set((inner as string[]).map(Number));
    default:
      throw new Error(`Unknown DynamoDB attribute type ${tag}`);
  }
};

export const unmarshall = (map: Record<string, AttributeValue>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [k, fromAttributeValue(v)]));

type AttributeMap = Record<string, AttributeValue>;

export const changesOf = (event: DynamoStreamEvent): TableChange[] =>
  event.Records.filter((r) => r.dynamodb?.Keys).map((r) => ({
    keys: unmarshall(r.dynamodb?.Keys as AttributeMap),
    ...(r.dynamodb?.NewImage ? { newImage: unmarshall(r.dynamodb.NewImage as AttributeMap) } : {}),
    ...(r.dynamodb?.OldImage ? { oldImage: unmarshall(r.dynamodb.OldImage as AttributeMap) } : {}),
  }));
