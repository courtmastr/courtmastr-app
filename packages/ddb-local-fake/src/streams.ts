// DynamoDB Streams emulation (NEW_AND_OLD_IMAGES) for the in-process fake: every write that changes an item appends
// one change record to the table's feed, in commit order, like a shard. The local stream pump
// (services/api/dev/stream-pump.ts) reads the feed after a checkpoint and replays it to the stream consumers
// (broadcaster, projector) exactly as Lambda's event source mapping would.
//
// Mirrors the documented semantics that matter to consumers: INSERT / MODIFY / REMOVE, both images, a write that
// changes nothing emits no record, a transaction emits one record per item it changed, and records are retained for a
// bounded window (24 h on DynamoDB; here the newest `maxRecords`). Images are plain documents (what the
// DocumentClient returns), not AttributeValue maps; the AWS adapter unmarshalls real stream images to the same shape.

export type ChangeEventName = 'INSERT' | 'MODIFY' | 'REMOVE';

export interface ChangeRecord {
  readonly eventID: string;
  readonly eventName: ChangeEventName;
  /** Monotonic within the table, zero-padded so string order is commit order. */
  readonly sequenceNumber: string;
  /** Epoch seconds (DynamoDB's ApproximateCreationDateTime). */
  readonly approximateCreationDateTime: number;
  readonly tableName: string;
  readonly keys: Record<string, unknown>;
  readonly newImage?: Record<string, unknown>;
  readonly oldImage?: Record<string, unknown>;
}

const SEQUENCE_DIGITS = 21;

const canonical = (value: unknown): unknown => {
  if (value instanceof Set) return { $set: [...value].map(canonical).sort() };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
};

export const sameImage = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean =>
  JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));

export class ChangeFeed {
  private readonly records: ChangeRecord[] = [];
  private next = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly tableName: string,
    private readonly maxRecords = 100_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Appends the change of one item. A write that leaves the item unchanged emits nothing (DynamoDB Streams). */
  append(keys: Record<string, unknown>, oldImage: Record<string, unknown> | undefined, newImage: Record<string, unknown> | undefined): ChangeRecord | null {
    if (!oldImage && !newImage) return null;
    if (oldImage && newImage && sameImage(oldImage, newImage)) return null;
    this.next += 1;
    const sequenceNumber = String(this.next).padStart(SEQUENCE_DIGITS, '0');
    const record: ChangeRecord = {
      eventID: `${this.tableName}-${sequenceNumber}`,
      eventName: !oldImage ? 'INSERT' : !newImage ? 'REMOVE' : 'MODIFY',
      sequenceNumber,
      approximateCreationDateTime: Math.floor(this.now() / 1000),
      tableName: this.tableName,
      keys: structuredClone(keys),
      ...(newImage ? { newImage: structuredClone(newImage) } : {}),
      ...(oldImage ? { oldImage: structuredClone(oldImage) } : {}),
    };
    this.records.push(record);
    if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
    for (const listener of this.listeners) listener();
    return record;
  }

  /** Records after `afterSequence` (exclusive; omitted: from the oldest retained), at most `limit`. */
  read(afterSequence?: string, limit = 1000): ChangeRecord[] {
    const start = afterSequence === undefined ? 0 : this.records.findIndex((r) => r.sequenceNumber > afterSequence);
    if (start === -1) return [];
    return this.records.slice(start, start + limit).map((r) => structuredClone(r));
  }

  /** The newest sequence number, or undefined while the feed is empty (a TRIM_HORIZON-style starting point). */
  get latestSequence(): string | undefined {
    return this.records.at(-1)?.sequenceNumber;
  }

  /** Called synchronously after each appended record (the pump uses it to wake up instead of busy polling). */
  onAppend(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
