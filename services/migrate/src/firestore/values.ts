// Firestore REST `Value` <-> plain JSON (https://firebase.google.com/docs/firestore/reference/rest/v1/Value).
// Timestamps become ISO-8601 UTC strings with milliseconds (DDB 10.1: the sortable form used in sort keys); integers
// become numbers (strings past 2^53, which Firestore allows but JS numbers cannot hold exactly).
import type { SourceData, SourceValue } from '../snapshot';

export interface RestValue {
  nullValue?: null;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number | string;
  timestampValue?: string;
  stringValue?: string;
  bytesValue?: string;
  referenceValue?: string;
  geoPointValue?: { latitude?: number; longitude?: number };
  arrayValue?: { values?: RestValue[] };
  mapValue?: { fields?: Record<string, RestValue> };
}

const REFERENCE_PREFIX = /^projects\/[^/]+\/databases\/[^/]+\/documents\//;

/** RFC 3339 with up to nanoseconds -> ISO with milliseconds. */
export const isoFromTimestamp = (value: string): string => {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Invalid Firestore timestamp ${JSON.stringify(value)}`);
  return new Date(ms).toISOString();
};

export const decodeValue = (value: RestValue): SourceValue => {
  if ('nullValue' in value) return null;
  if (value.booleanValue !== undefined) return value.booleanValue;
  if (value.integerValue !== undefined) {
    const n = Number(value.integerValue);
    return Number.isSafeInteger(n) ? n : value.integerValue;
  }
  if (value.doubleValue !== undefined) return typeof value.doubleValue === 'number' ? value.doubleValue : Number(value.doubleValue);
  if (value.timestampValue !== undefined) return isoFromTimestamp(value.timestampValue);
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.bytesValue !== undefined) return { $bytes: value.bytesValue };
  if (value.referenceValue !== undefined) return { $ref: value.referenceValue.replace(REFERENCE_PREFIX, '') };
  if (value.geoPointValue !== undefined) return { latitude: value.geoPointValue.latitude ?? 0, longitude: value.geoPointValue.longitude ?? 0 };
  if (value.arrayValue !== undefined) return (value.arrayValue.values ?? []).map(decodeValue);
  if (value.mapValue !== undefined) return decodeFields(value.mapValue.fields ?? {});
  return null;
};

export const decodeFields = (fields: Record<string, RestValue>): SourceData => {
  const out: SourceData = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
};

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Plain JSON -> Firestore REST value, for the reverse delta. ISO strings with milliseconds (the only timestamp form
 * the API writes) become timestamps again, so the legacy SPA keeps reading Timestamps where it always did.
 */
export const encodeValue = (value: unknown): RestValue => {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return ISO_MS.test(value) ? { timestampValue: value } : { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeFields(value as Record<string, unknown>) } };
  return { stringValue: String(value) };
};

export const encodeFields = (data: Record<string, unknown>): Record<string, RestValue> => {
  const out: Record<string, RestValue> = {};
  for (const [key, value] of Object.entries(data)) if (value !== undefined) out[key] = encodeValue(value);
  return out;
};
