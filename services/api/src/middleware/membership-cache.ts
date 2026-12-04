// Warm-container cache for authz lookups (ADR-001 4.4 step 5: membership GetItem cached for ~30 s).
// Writes made through this container invalidate their entries immediately; other containers converge within the TTL.
import type { Clock } from '../ids';

interface Entry {
  readonly value: unknown;
  readonly expiresAt: number;
}

export class MembershipCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs = 30_000,
    private readonly maxEntries = 5_000,
  ) {}

  /** `cacheNull: false` keeps a missing value uncached (a profile created in another container must show up at once). */
  async get<T>(key: string, load: () => Promise<T>, options: { cacheNull?: boolean } = {}): Promise<T> {
    const now = this.clock.now().getTime();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > now) return hit.value as T;
    const value = await load();
    if (this.ttlMs > 0 && (value !== null || options.cacheNull !== false)) {
      if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
      this.entries.set(key, { value, expiresAt: now + this.ttlMs });
    }
    return value;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const cacheKeys = {
  tournamentMember: (t: string, u: string): string => `tm:${t}:${u}`,
  orgMember: (o: string, u: string): string => `om:${o}:${u}`,
  tournamentOrg: (t: string): string => `to:${t}`,
  orgSuspended: (o: string): string => `os:${o}`,
  userIdForSub: (sub: string): string => `sub:${sub}`,
};
