// DynamoDB JSON for ImportTable (DDB 10.2 step 7, the bulk path into a new, empty table): one `{"Item": {...}}` per
// line, gzip-compressed parts. Migrated items come from JSON, so only S, N, BOOL, NULL, L and M occur; undefined
// attributes are dropped like the DocumentClient's removeUndefinedValues.
import { gzipSync } from 'node:zlib';
import type { Item } from '@courtmastr/services-api';

export type AttributeValue =
  | { S: string }
  | { N: string }
  | { BOOL: boolean }
  | { NULL: true }
  | { L: AttributeValue[] }
  | { M: Record<string, AttributeValue> };

export const marshallValue = (value: unknown): AttributeValue => {
  if (value === null) return { NULL: true };
  if (typeof value === 'string') return { S: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`cannot marshall non-finite number ${value}`);
    return { N: String(value) };
  }
  if (typeof value === 'boolean') return { BOOL: value };
  if (Array.isArray(value)) return { L: value.filter((v) => v !== undefined).map(marshallValue) };
  if (typeof value === 'object') return { M: marshallItem(value as Record<string, unknown>) };
  throw new Error(`cannot marshall ${typeof value}`);
};

export const marshallItem = (item: Record<string, unknown>): Record<string, AttributeValue> =>
  Object.fromEntries(
    Object.entries(item)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, marshallValue(v)]),
  );

/** Splits items into gzip NDJSON parts of at most `perPart` items (ImportTable reads every object under a prefix). */
export const importParts = (items: readonly Item[], perPart = 50_000): Buffer[] => {
  const parts: Buffer[] = [];
  for (let i = 0; i < items.length; i += perPart) {
    const body = items
      .slice(i, i + perPart)
      .map((item) => JSON.stringify({ Item: marshallItem(item) }))
      .join('\n');
    parts.push(gzipSync(`${body}\n`));
  }
  return parts;
};
